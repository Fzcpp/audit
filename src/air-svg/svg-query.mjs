/**
 * Shared SVG style/query helpers (pure JS, browser/wx safe, zero node: imports).
 *
 * Extracted verbatim from the former `serialize.mjs` helper block: the
 * serializer traversal in `serialize.mjs` is now the test-only JS oracle,
 * while production SVG serialization routes through the unified core
 * (`svg-core-adapter.mjs` / `svg-serialize.mjs`). Production modules
 * (`registry.mjs`, `raster-cache.mjs`, `index.mjs`) import only helpers
 * from this module: intrinsic sizing, root color/fill queries, variant
 * style signatures, var() scope resolution and the SVG data-url encoder.
 * Production binds the ABI 5 unified core via `configureSvgCore` (or
 * `configureSvgQueryKernel`), which requires the `air_svg_query_*` kernel
 * surface; once bound, every query helper routes through the kernel and
 * kernel faults propagate as errors. The JS oracle branches below run only
 * for explicit unbound unit-test calls when neither `configureSvgCore` nor
 * `configureSvgQueryKernel` has installed a kernel.
 */
/**
 * Standalone SVG serialization for air-vnode <svg> subtrees.
 *
 * serializeSvgNode turns an <svg> VNode subtree into a standalone SVG string:
 * xmlns is always present, viewBox is preserved, width/height come from the
 * options, then the root attributes, then the viewBox size. Root inline
 * width/height declarations are dropped when an option or an authored
 * attribute already determines that dimension (inline CSS would otherwise
 * override the baked standalone size); they survive only when neither
 * exists. A fill/stroke paint-server reference whose url(...) is non-local
 * (stripped by the URL sanitizer) degrades to its authored `<fallback>` color
 * or `none` (`fill="url(ext) #f80"` -> `fill="#f80"`) in the same carrier
 * (presentation attribute, inline style with its `!important` flag, a
 * fill/stroke declaration in a `<style>` rule, or resolveStyle value, keeping
 * `!important` where authored); local fragment/data-image url() values and
 * bare external url() values without a fallback are unchanged, and a
 * `<style>` element with any remaining unsafe url() is still dropped.
 * Presentation
 * attributes and sanitized inline style declarations are kept, and
 * `currentColor` paint values are baked to the element's effective color so
 * the string renders the same outside the host tree. An optional
 * `resolveStyle` source may supply computed presentation values per element:
 *
 *   - function(node) returning null, a plain object
 *     ({fill, stroke, color, opacity, fillOpacity, strokeOpacity, strokeWidth,
 *     stopColor, floodColor, stopOpacity, floodOpacity, fontSize, fontFamily,
 *     fontWeight, fontStyle, letterSpacing, wordSpacing, textAnchor — the M690
 *     text/paint-shade set — plus strokeDasharray, strokeDashoffset,
 *     strokeLinecap, strokeLinejoin, strokeMiterlimit, fillRule, clipRule and
 *     visibility, the M703 stroke-detail/rule/visibility set, plus the M720
 *     keyword/URL set (textDecoration, paintOrder, vectorEffect,
 *     shapeRendering, textRendering, imageRendering, colorInterpolation,
 *     colorRendering, pointerEvents, dominantBaseline, alignmentBaseline,
 *     baselineShift, mixBlendMode, display, overflow, clipPath, mask,
 *     filter, markerStart, markerMid, markerEnd, cursor); kebab-case keys
 *     also accepted)
 *     or a StyleRecord (a v2 StyleRecord contributes its computed color,
 *     opacity, display, visibility, pointer-events, font-size,
 *     letter-spacing, font-weight, text-decoration and mix-blend-mode; the
 *     remaining font/shade/stroke-detail fields only arrive via plain
 *     objects, Maps or resolver cascades);
 *   - a Map / WeakMap from node to such a value;
 *   - a resolver object exposing resolveNode(node) (e.g. air-style
 *     StyleResolver). StyleRecord values contribute computed `color`,
 *     `opacity`, `display`, `visibility`, `pointer-events`, `font-size`,
 *     `letter-spacing`, `font-weight`, `text-decoration` and
 *     `mix-blend-mode` (plus the textExtras side-record font-family /
 *     font-style / font-variant-numeric fields when the resolver exposes
 *     kernel side tables); for real StyleResolver instances the cascaded
 *     `effective` presentation declarations (fill/stroke/fill-opacity/
 *     stroke-opacity/stroke-width plus the M690/M703 extra set) are also
 *     read from the resolver cache after resolveNode() so stylesheet class
 *     rules reach the standalone output.
 *
 * When resolveStyle supplies fill/stroke/color/opacity for an element, those
 * declarations are removed from the emitted inline style and emitted as
 * presentation attributes instead, so the baked value always wins. An
 * element whose computed `display` is `none` or whose computed opacity is 0
 * — from the resolver cascade (a host stylesheet rule such as
 * `.hud-icon .sound-off { opacity: 0 }`), a winning inline declaration, or
 * the presentation attribute — is omitted entirely (M1007, svgcsscascade);
 * `visibility: hidden` rides the M703 presentation-attribute bake so a
 * descendant's own `visibility: visible` still shows. The same
 * bake now covers the M690 set (stop-opacity/flood-opacity as clamped
 * opacity numbers, and font-size/font-family/font-weight/font-style/
 * letter-spacing/word-spacing/text-anchor as sanitized presentation values —
 * font-family keeps balanced quoted family names such as `"Segoe UI"`) and
 * the M703 set (stroke-dasharray/stroke-dashoffset/stroke-linecap/
 * stroke-linejoin/stroke-miterlimit/fill-rule/clip-rule/visibility) and the
 * M720 keyword/URL set (text-decoration/paint-order/vector-effect/
 * shape-rendering/text-rendering/image-rendering/color-interpolation/
 * color-rendering/pointer-events/dominant-baseline/alignment-baseline/
 * baseline-shift/mix-blend-mode/display/overflow/clip-path/mask/filter/
 * marker-start/marker-mid/marker-end/cursor) from plain-object/Map values and
 * real StyleResolver cascades; authored
 * text/gradient attributes and percent lengths (root style width/height
 * aside) pass through unchanged. For real StyleResolver instances, winning
 * `initial`/`unset`/`inherit` (or unresolved var()) declarations that reset
 * SVG presentation properties — the paint/opacity set plus every M690/M703
 * resolved extra prop — are baked to the CSS initial value (`inherit` and
 * `unset` on inherited properties copy the ancestor value; per SVG2 the
 * opacity family — `fill-opacity`/`stroke-opacity`/`stop-opacity`/
 * `flood-opacity` — is inherited, so `unset` there copies the ancestor
 * too, and only the genuinely non-inherited props (`opacity`, `overflow`,
 * `clip-path`, …) reset to their initial value), and explicit `!important` rules
 * override stale inline/attribute opacity. A bare StyleRecord carries no
 * cascade provenance, so its default opacity of 1 does not overwrite an
 * authored opacity; pass the resolver object (or a plain object with an
 * explicit opacity entry) when an explicit `opacity: 1` must override
 * authored opacity.
 *
 * Sanitization is fail-closed: invalid tag/attribute names are dropped;
 * script, SMIL animation, foreignObject and embedding elements are dropped
 * with their subtrees; on* event attributes, xml:base and xlink:* attributes
 * other than validated xlink:href are removed; href/src/xlink:href attributes
 * only survive as #fragment or data:image/* references; CSS url(...) tokens
 * (including unclosed or CSS-escaped forms) must be well-formed local
 * fragments or safe data:image/* references (the same data:image/* forms
 * href/src attributes may carry); a <style> element may additionally carry
 * safe data:font/* or data:application/font-* references (embedded
 * @font-face sources, M634), and
 * image-set()/-webkit-image-set()/image()/src() arguments may
 * only carry local fragments or safe data:image strings; CSS comments are
 * recognized only on unescaped `/*` outside strings and unquoted `url(...)`
 * tokens (whose `/*` text is literal URL content per CSS Syntax 3) before
 * escapes are decoded and @import/expression/URL checks run; presentation
 * attributes outside the paint set (e.g. cursor, marker-*) still pass the
 * URL and resource-function checks; a <style> element whose CSS carries
 * imports, external references or script schemes is dropped entirely.
 * Text and attribute serialization strips XML 1.0-invalid control characters
 * and rejects unpaired UTF-16 surrogates.
 *
 * Pure JS: no host builtin imports, no host globals. Duck-typed nodes
 * ({nodeType, tagName/_tagLower, childNodes, _attrs Map, attributes Map,
 * getAttributeNames/getAttribute, style}) work as well as real VNodes.
 *
 * M841 exports svgIntrinsicSizeOf / svgAspectRatioOf (authored
 * width/height attributes, else the viewBox size/aspect with a single
 * authored axis rescaled through the viewBox ratio) and svgCssWidthPxOf
 * (definite CSS width from a StyleRecord / resolver / inline style,
 * convertible px/rem/em only) so layout and raster sizing can treat a
 * viewBox-only inline <svg> as a replaced box with a real intrinsic size.
 */

import { UNIT, VISIBILITY, POINTER_EVENTS } from '../air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_ENUM,
  STYLE_V2_KIND,
  STYLE_V2_REV2_BLEND,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_WORD,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
} from '../air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../air-contracts/style-side-tables-core.mjs';
import {
  SIDE_TABLE_REF_WORD,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_FONT_VARIANT_NUMERIC_BITS,
} from '../air-contracts/style-side-tables-core.mjs';
import { matchSelector } from '../air-style/selector.mjs';
import { matchesMedia } from '../air-style/media-query.mjs';
import {
  SVG_NS,
  canonicalAttrName,
  canonicalSvgTagName,
  kebabToCamel,
} from '../air-vnode/helpers.mjs';

export const XLINK_NS = 'http' + '://www.w3.org/1999/xlink';
export const MAX_DEPTH = 512;
export const DEFAULT_COLOR = '#000000';

// M393 SVG-1 Rust query kernel (`air_svg_query_*`, Cargo feature `svg-query`).
// Production configures it via `configureSvgCore` (ABI 5 requires it) or
// `configureSvgQueryKernel(adapter)`; once installed, the pure-compute helpers
// route through the kernel and kernel exceptions propagate (never swallowed
// into the JS oracle). Only an explicitly unbound unit-test state
// (`activeSvgQueryKernel === null`, e.g. `clearSvgQueryKernel()`) runs the JS
// oracle bodies below.
let activeSvgQueryKernel = null;

export const DROP_TAGS = new Set([
  'script', 'foreignobject', 'iframe', 'object', 'embed', 'portal',
  'link', 'meta', 'base', 'form', 'input', 'textarea', 'select', 'button',
  'noscript', 'frame', 'frameset', 'applet', 'audio', 'video', 'source',
  'track', 'animate', 'set', 'animatetransform', 'animatemotion',
  'animatecolor', 'discard', 'handler', 'listener', 'annotation-xml',
]);

export const SVG_ELEMENT_ALLOWLIST = new Set([
  'a', 'altglyph', 'altglyphdef', 'altglyphitem', 'circle', 'clippath',
  'color-profile', 'cursor', 'defs', 'desc', 'ellipse', 'feblend',
  'fecolormatrix', 'fecomponenttransfer', 'fecomposite', 'feconvolvematrix',
  'fediffuselighting', 'fedisplacementmap', 'fedistantlight', 'fedropshadow',
  'feflood', 'fefunca', 'fefuncb', 'fefuncg', 'fefuncr', 'fegaussianblur',
  'feimage', 'femerge', 'femergenode', 'femorphology', 'feoffset',
  'fepointlight', 'fespecularlighting', 'fespotlight', 'fetile',
  'feturbulence', 'filter', 'font', 'font-face', 'font-face-format',
  'font-face-name', 'font-face-src', 'font-face-uri', 'g', 'glyph',
  'glyphref', 'hatch', 'hatchpath', 'hkern', 'image', 'line',
  'lineargradient', 'marker', 'mask', 'mesh', 'meshgradient', 'meshpatch',
  'meshrow', 'metadata', 'missing-glyph', 'mpath', 'path', 'pattern',
  'polygon', 'polyline', 'radialgradient', 'rect', 'solidcolor', 'stop',
  'style', 'svg', 'switch', 'symbol', 'text', 'textpath', 'title', 'tref',
  'tspan', 'use', 'view', 'vkern',
]);

export const SVG_TAG_CANONICAL_EXTRA = Object.freeze({
  meshgradient: 'meshGradient',
  meshgradienttransform: 'meshGradientTransform',
  meshpatch: 'meshPatch',
  meshrow: 'meshRow',
  solidcolor: 'solidColor',
  hatchpath: 'hatchPath',
});

export const SVG_LOCAL_NAME_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;
export const XML_ATTR_NAME_RE = /^[A-Za-z_][A-Za-z0-9._-]*(?::[A-Za-z_][A-Za-z0-9._-]*)?$/;
export const ALLOWED_XML_ATTRS = new Set(['xml:lang', 'xml:space', 'xml:id']);
export const CSS_PROP_NAME_RE = /^(?:--[A-Za-z0-9_-]+|-?[A-Za-z][A-Za-z0-9-]*)$/;
// M22 hot-path: shared regexes for the per-element/per-attribute sanitizer
// scans (no /g flag, so .test() carries no lastIndex state between calls).
export const VAR_TOKEN_RE = /var\(/i;
export const UNSAFE_ATTR_TOKEN_RE = /(?:javascript|vbscript|livescript)\s*:|@import|expression\s*\(|(?:url|image(?:-set)?|src)\s*\(/i;
export const TEXT_ESCAPE_MAP = Object.freeze({ '&': '&amp;', '<': '&lt;', '>': '&gt;' });
export const ATTR_ESCAPE_MAP = Object.freeze({ '&': '&amp;', '"': '&quot;', '<': '&lt;' });
// M54 round-2: reject fast paths for sanitizeCssPaintValue /
// sanitizeCssDeclarationValue. Neither shortcut may skip a check that
// `analyzeCssTokens` or the declaration scan performs for the same input:
//  - typeof number (finite) -> String(n) has no quotes/backslash/semicolon/
//    braces/equals/angle brackets or `/*` anywhere and passes every
//    control-char regex, so the full scan is a no-op for paint values.
//  - A string with no `/ \ ; { } = < > " '` and no control chars is
//    url-free (a url( token needs `(`; a `\`-escaped `url(`, a `/*` comment,
//    or a quote all carry one of those chars), so every token scan below is
//    a no-op too — except the `expression(`/script-scheme word scans and
//    the `@import` boundary scan, which UNSAFE_ATTR_TOKEN_RE (defined
//    above) covers verbatim. Both classes also exclude `"`/`'` so an
//    unterminated string can never take the shortcut (decl path).
// All inputs outside these shapes run the unchanged full scans.
export const CSS_PAINT_SAFE_NOSCAN_RE = /^[^/\\;{}="\r\n<>\u0000-\b\u000b\f\u000e-\u001f\u007f']+$/;
export const CSS_DECL_SAFE_NOSCAN_RE = /^[^/\\;{}"'\u0000-\b\u000b\f\u000e-\u001f\u007f]+$/;

export const URL_ATTRS = new Set([
  'href', 'xlink:href', 'src', 'action', 'formaction', 'poster',
  'background', 'cite', 'longdesc', 'ping', 'dynsrc', 'lowsrc', 'usemap',
]);

export const PRESENTATION_PROPS = Object.freeze([
  'fill', 'stroke', 'color', 'opacity',
  'fill-opacity', 'stroke-opacity', 'stroke-width',
  'stop-color', 'flood-color', 'lighting-color',
]);
// M690: resolved text/paint-shade properties also baked as attributes so
// <text>/<stop>/<feFlood> standalone output keeps the computed value when the
// host stylesheet is gone. stop-opacity/flood-opacity follow the opacity
// numeric path; the font/text set is sanitized as a presentation value and
// emitted verbatim (font-size percent lengths stay percent: the standalone
// root carries explicit width/height, so the markup rasterizer resolves them).
// M703: the bake also covers the resolved stroke-detail and fill/clip-rule
// set plus `visibility`, and `font-family` accepts balanced quoted family
// names (e.g. `"Segoe UI", Arial, sans-serif`) the paint sanitizer rejects.
export const OPACITY_PROPS = new Set([
  'opacity', 'fill-opacity', 'stroke-opacity', 'stop-opacity', 'flood-opacity',
]);
// M720: keyword-only SVG presentation props the resolver carries in
// `effective` but the bake dropped (M703 follow-up list). Values go through
// the paint sanitizer, so `url(...)`/`;`-injection payloads fail closed and
// keep the authored attribute.
export const RESOLVED_KEYWORD_PROPS = Object.freeze([
  'text-decoration', 'paint-order', 'vector-effect',
  'shape-rendering', 'text-rendering', 'image-rendering',
  'color-interpolation', 'color-rendering', 'pointer-events',
  'dominant-baseline', 'alignment-baseline', 'baseline-shift',
  'mix-blend-mode', 'display', 'overflow',
]);
// M830: non-paint numeric/length presentation props whose standalone
// presentation-attribute / emitted-override form cannot carry a `var()`
// token (browsers drop it), so a resolvable token — defined name or
// literal fallback — substitutes strictly, like the opacity family
// (M742-r2). Paint props (`fill`/`stroke`/`stop-color`/… in BAKE_PROPS)
// keep the P2-2 authored-token contract instead.
export const STRICT_VAR_PROPS = new Set([
  'stroke-width', 'stroke-dasharray', 'stroke-dashoffset',
  'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit',
  'font-size', 'letter-spacing', 'word-spacing',
  // M982: `vector-effect` joins the strict set so a resolvable
  // `var(--ve, non-scaling-stroke)` in an inline style, an authored
  // attribute, or a resolved value bakes concretely instead of leaving a
  // dangling token the standalone rasterizer would drop (which silently
  // re-enables stroke scaling for non-scaling-stroke line icons).
  'vector-effect',
]);

// M720: URL-valued reference props. Only local fragment / safe data:image
// url(...) targets survive the paint sanitizer (external targets fail
// closed, keeping the authored attribute); unlike fill/stroke there is no
// trailing-color fallback to recover for these carriers.
export const RESOLVED_URL_PROPS = Object.freeze([
  'clip-path', 'mask', 'filter',
  'marker-start', 'marker-mid', 'marker-end', 'cursor',
  // `font-variant-numeric` is a keyword list (tabular-nums etc.); it is not
  // an SVG presentation attribute, but the bakes go through the same
  // attribute path so a resolved value survives standalone (M720).
  'font-variant-numeric',
]);
export const KEYWORD_ONLY_PROPS = new Set([
  ...RESOLVED_KEYWORD_PROPS, 'font-variant-numeric',
]);
// Presentation props whose resolver-`effective` values may originate purely
// from inheritance (air-style INHERITED_PROPS): an authored presentation
// attribute on the element outranks an inherited value in the true cascade,
// so the bake must not clobber it (authored attr wins), the same way the
// inline-supplies check keeps an identical inline declaration.
export const INHERITABLE_BAKE_PROPS = new Set([
  'visibility', 'pointer-events', 'font-size', 'font-family', 'font-weight',
  'font-style', 'letter-spacing', 'word-spacing', 'text-anchor',
  'color', 'font-variant-numeric',
  // M910: the full SVG paint property set inherits per SVG2/CSS Fill & Stroke
  // (fill, stroke, stroke-width, stroke-dasharray/offset, stroke-linecap/
  // linejoin/miterlimit, fill-opacity, stroke-opacity, fill-rule, clip-rule
  // — plus stop-color/stop-opacity, which inherit into gradient stops).
  // An inherited-only cascade value for these must not clobber an authored
  // presentation attribute either (attr beats inheritance), closing the
  // clash-royale gap where a parent `.icon{fill:…}` rule repainted a child
  // path that carried its own `fill=` attribute.
  'fill', 'stroke', 'fill-opacity', 'stroke-opacity', 'stroke-width',
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap',
  'stroke-linejoin', 'stroke-miterlimit', 'fill-rule', 'clip-rule',
  'stop-color', 'flood-color', 'lighting-color',
  'stop-opacity', 'flood-opacity',
]);
export const RESOLVED_EXTRA_PROPS = Object.freeze([
  'stop-opacity', 'flood-opacity',
  'font-size', 'font-family', 'font-weight', 'font-style',
  'letter-spacing', 'word-spacing', 'text-anchor',
  // M703: stroke-detail / fill-rule presentation props already carried by
  // CSS_PRESENTATION_ATTRS for authored values; resolved values follow the
  // same bake path. `visibility` is a presentation attribute in SVG2 and
  // gates whole subtrees (icon show/hide layers) in standalone output.
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap',
  'stroke-linejoin', 'stroke-miterlimit', 'fill-rule', 'clip-rule',
  'visibility',
  ...RESOLVED_KEYWORD_PROPS,
  ...RESOLVED_URL_PROPS,
]);

// CSS initial values for the props M703 added to RESET_CAPABLE_PROPS: a
// winning `initial`/`unset`/`revert`/unresolved-var() declaration resets them
// (and `inherit`/`unset` on the inherited ones copy the ancestor value) so a
// stylesheet reset cannot leave a stale authored presentation value standing.
export const RESET_EXTRA_INITIAL_VALUES = Object.freeze({
  'stop-opacity': '1',
  'flood-opacity': '1',
  'font-size': 'medium',
  'font-family': 'serif',
  'font-weight': '400',
  'font-style': 'normal',
  'letter-spacing': 'normal',
  'word-spacing': 'normal',
  'text-anchor': 'start',
  'stroke-dasharray': 'none',
  'stroke-dashoffset': '0',
  'stroke-linecap': 'butt',
  'stroke-linejoin': 'miter',
  'stroke-miterlimit': '4',
  'fill-rule': 'nonzero',
  'clip-rule': 'nonzero',
  visibility: 'visible',
  // M720: initials for the keyword/URL resolved set.
  'text-decoration': 'none',
  'paint-order': 'normal',
  'vector-effect': 'none',
  'shape-rendering': 'auto',
  'text-rendering': 'auto',
  'image-rendering': 'auto',
  'color-interpolation': 'sRGB',
  'color-rendering': 'auto',
  'pointer-events': 'visiblePainted',
  'dominant-baseline': 'auto',
  'alignment-baseline': 'baseline',
  'baseline-shift': 'baseline',
  'mix-blend-mode': 'normal',
  display: 'inline',
  overflow: 'visible',
  'clip-path': 'none',
  mask: 'none',
  filter: 'none',
  'marker-start': 'none',
  'marker-mid': 'none',
  'marker-end': 'none',
  cursor: 'auto',
  'font-variant-numeric': 'normal',
});

export const CSS_PRESENTATION_ATTRS = new Set([
  'fill', 'stroke', 'color', 'opacity', 'stop-color', 'flood-color',
  'lighting-color', 'fill-opacity', 'stroke-opacity', 'stroke-width',
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap',
  'stroke-linejoin', 'stroke-miterlimit', 'fill-rule', 'clip-rule',
]);

export const BAKE_PROPS = new Set([
  'fill', 'stroke', 'color', 'stop-color', 'flood-color', 'lighting-color',
]);

// M54 round-2: precomputed prop lists/camel names. The per-element loops
// over PRESENTATION_PROPS + RESOLVED_EXTRA_PROPS (normalizeResolved,
// readResolverCascaded, resolvedStyleSignature, the serializeElement bake)
// previously allocated a fresh spread array and re-derived kebabToCamel
// spellings on every element.
export const PRESENTATION_PLUS_EXTRA_PROPS = Object.freeze([
  ...PRESENTATION_PROPS, ...RESOLVED_EXTRA_PROPS,
]);
export const PRESENTATION_CAMEL_NAMES = Object.freeze(
  PRESENTATION_PLUS_EXTRA_PROPS.map((prop) => kebabToCamel(prop)),
);
export const BAKE_PROPS_LIST = Object.freeze([...BAKE_PROPS]);
// M54 round-2: the inline->attribute fold prop set was rebuilt (spread of
// CSS_PRESENTATION_ATTRS plus three literals) on every serializeElement
// call; hoisted to module scope with identical membership/iteration order.
export const INLINE_ATTR_FOLD_PROPS = Object.freeze([
  ...CSS_PRESENTATION_ATTRS,
  'vector-effect', 'paint-order', 'visibility',
]);

export const RECORD_NORMALIZED = Symbol('airSvgRecordNormalized');
export const RECORD_OPACITY_CASCADE = Symbol('airSvgRecordOpacityCascade');
export const RESOLVED_RESETS = Symbol('airSvgResolvedResets');
// M720: resolver-cascade props pinned by a winning *direct* rule (or inline
// declaration) on the element itself. An inherited-only `effective` value
// must not clobber an authored presentation attribute (the attribute
// outranks inheritance in the true cascade); only a direct pin may.
export const RESOLVED_DIRECT_CASCADES = Symbol('airSvgResolvedDirectCascades');
export const DEFAULT_RESOLVER_VIEWPORT = Object.freeze({ width: 0, height: 0 });
export const RESET_CAPABLE_PROPS = Object.freeze([
  'fill', 'stroke', 'opacity', 'fill-opacity', 'stroke-opacity', 'stroke-width',
  ...RESOLVED_EXTRA_PROPS,
]);
// `unset` is `inherit` for inherited properties and `initial` for the
// non-inherited properties; the paint/stroke-detail/rule/visibility/font
// properties are all inherited per SVG/CSS Fill & Stroke (fill, stroke,
// stroke-width, the dash/linecap/linejoin/miterlimit set, fill-rule,
// clip-rule, stop-color/stop-opacity, flood-color/flood-opacity).
// M910 correction: `fill-opacity`/`stroke-opacity`/`stop-opacity`/
// `flood-opacity` were previously listed here as non-inherited, but
// SVG2/css-fill-stroke-3 defines them as inherited — an `unset` /
// `inherit` reset now copies the ancestor value for them instead of
// forcing the initial 1. Only `opacity` itself (per-element group
// alpha), `overflow` (for <svg> roots), `clip-path`/`mask`/`filter`/
// `marker-*`, `mix-blend-mode` and `display` stay non-inherited.
export const RESET_NON_INHERITED_PROPS = new Set([
  'opacity',
  'overflow',
  'clip-path', 'mask', 'filter',
  'marker-start', 'marker-mid', 'marker-end',
  'mix-blend-mode', 'display',
]);
export const CSS_INITIAL_VALUES = Object.freeze({
  fill: '#000000',
  stroke: 'none',
  opacity: '1',
  'fill-opacity': '1',
  'stroke-opacity': '1',
  'stroke-width': '1px',
  ...RESET_EXTRA_INITIAL_VALUES,
});

export function hasUnpairedSurrogate(s) {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

export function isXmlNoncharacter(cp) {
  return (cp >= 0xfdd0 && cp <= 0xfdef)
    || (cp <= 0x10ffff && (cp & 0xffff) >= 0xfffe);
}

export function isXmlSafeBmpCode(code) {
  return code === 0x9 || code === 0xa || code === 0xd
    || (code >= 0x20 && code <= 0x7e)
    || (code >= 0x80 && code <= 0xd7ff)
    || (code >= 0xe000 && code <= 0xfffd
      && !(code >= 0xfdd0 && code <= 0xfdef));
}

export function hasXmlInvalidChar(value) {
  const raw = String(value ?? '');
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        if (isXmlNoncharacter(cp)) return true;
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
    if (!isXmlSafeBmpCode(code)) return true;
  }
  return false;
}

export function xmlSafeText(value) {
  const raw = String(value ?? '');
  // M86 round-3: one fused scan. Surrogate pairing (including the throw)
  // and the invalid-char drops are decided per code unit in the same pass
  // the output is built from, so a fully safe string costs a single walk
  // and no intermediate concatenation when nothing is dropped. Verdicts
  // are identical to the former hasUnpairedSurrogate pre-pass + rebuild:
  // an unpaired surrogate throws wherever it appears (even after a
  // droppable char), noncharacters (BMP FDD0-FDEF / FFFE-FFFF and the
  // astral planes' FFFE/FFFF low halves) are dropped, and every other
  // unsafe BMP code is dropped.
  let out = null;
  let last = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new TypeError('serializeSvgNode: text or attribute contains an unpaired UTF-16 surrogate');
      }
      const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
      if (isXmlNoncharacter(cp)) {
        if (out === null) out = '';
        out += raw.slice(last, i);
        i += 1;
        last = i + 1;
      } else {
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      throw new TypeError('serializeSvgNode: text or attribute contains an unpaired UTF-16 surrogate');
    }
    if (!isXmlSafeBmpCode(code)) {
      if (out === null) out = '';
      out += raw.slice(last, i);
      last = i + 1;
    }
  }
  if (out === null) return raw;
  out += raw.slice(last);
  return out;
}

// M1317-r2 (resolves M1317 P2-1): the escape pass is value-preserving
// (identity), mirroring the air-vnode serializer contract
// (audit/src/air-vnode/serialize.mjs: value `&amp;` serializes to
// `&amp;amp;` and parses back to `&amp;`). A stored value is always the
// unescaped string — the parser decodes references on ingest and
// setAttribute stores verbatim — so every bare `&`, `<`, `>` and `"` is
// escaped exactly once and a stored literal `&amp;` sequence keeps its
// characters through a serialize/parse round trip. There is no
// value-only way to distinguish "literal `&amp;` meant as text" from
// "already-escaped `&` left over from an earlier serialization"; the
// fixed-point pass-through considered in r1 was therefore replaced by
// plain single-escaping: the mission fixture path (parsed bare `&`)
// still emits exactly one `&amp;`, standalone output stays well-formed
// XML, and re-serializing previously serialized markup as *stored
// text* now yields the double-escaped form — callers must
// parse/standard-decode first if they want the fixed point.
export function escapeText(s) {
  const safe = xmlSafeText(s);
  // M22 hot-path: one pass over the already-cleaned string. Every other
  // character passes through unchanged, so this reproduces the chained
  // &/</> replacements byte-for-byte (including re-escaping a stored
  // literal `&amp;` sequence exactly once via the `&` branch).
  return safe.replace(/[&<>]/g, (ch) => TEXT_ESCAPE_MAP[ch]);
}

export function escapeAttr(s) {
  const safe = xmlSafeText(s);
  return safe.replace(/[&"<]/g, (ch) => ATTR_ESCAPE_MAP[ch]);
}

export function clamp01(n) {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

export function fmtNum(n) {
  return String(Math.round(n * 10000) / 10000);
}

export function fmtDim(n) {
  return Number.isInteger(n) ? String(n) : fmtNum(n);
}

export function isCurrentColorValue(v) {
  return typeof v === 'string' && v.trim().toLowerCase() === 'currentcolor';
}

export function isCssIdentChar(ch) {
  if (!ch) return false;
  return /[A-Za-z0-9_-]/.test(ch) || ch.charCodeAt(0) >= 0x80;
}

export function findMatchingParen(s, openIndex) {
  const len = s.length;
  let depth = 0;
  for (let i = openIndex; i < len; i += 1) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < len) {
        const c = s[i];
        if (c === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        i += 1;
        if (c === q) break;
      }
      i -= 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function indexOfTopLevelComma(s) {
  const len = s.length;
  let depth = 0;
  for (let i = 0; i < len; i += 1) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < len) {
        const c = s[i];
        if (c === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        i += 1;
        if (c === q) break;
      }
      i -= 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) return i;
  }
  return -1;
}

/**
 * Replace standalone CSS `currentColor` tokens without touching url(...)
 * fragment ids, var(...) custom property names or quoted strings. A
 * currentColor fallback after the comma in var(--name, fallback) is baked.
 */
export function bakeCurrentColor(value, color) {
  const s = String(value ?? '');
  if (!/currentcolor/i.test(s)) return s;
  const len = s.length;
  let out = '';
  let i = 0;
  while (i < len) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = s[i];
        out += c;
        if (c === '\\' && i + 1 < len) {
          out += s[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === q) break;
      }
      continue;
    }
    const prev = i > 0 ? s[i - 1] : '';
    if (!isCssIdentChar(prev) && /[A-Za-z_-]/.test(ch)) {
      let j = i;
      while (j < len && isCssIdentChar(s[j])) j += 1;
      const word = s.slice(i, j).toLowerCase();
      if (word === 'url' || word === 'var') {
        let k = j;
        while (k < len && /\s/.test(s[k])) k += 1;
        if (s[k] === '(') {
          const close = findMatchingParen(s, k);
          if (close < 0) {
            out += s.slice(i);
            break;
          }
          if (word === 'url') {
            out += s.slice(i, close + 1);
            i = close + 1;
            continue;
          }
          const inner = s.slice(k + 1, close);
          const comma = indexOfTopLevelComma(inner);
          if (comma < 0) {
            out += s.slice(i, close + 1);
          } else {
            const namePart = inner.slice(0, comma);
            const fallback = inner.slice(comma + 1);
            out += s.slice(i, k + 1) + namePart + ',' + bakeCurrentColor(fallback, color) + ')';
          }
          i = close + 1;
          continue;
        }
      }
      const token = s.slice(i, j);
      out += token.toLowerCase() === 'currentcolor' ? color : token;
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

// M1393: paint channels whose CSS color alpha rides a paired *-opacity
// property. `currentColor` (or a resolved external paint) with alpha < 1 is
// split into an opaque rgb() carrier plus that alpha, so the standalone paint
// attribute stays a three-channel color every SVG paint parser accepts and
// the alpha is applied exactly once when the raster is composited: the
// renderer's SVG quad tint is `[1, 1, 1, opacity]` (render-plan) and the
// fragment shader premultiplies the sampled straight-alpha texel once.
export const PAINT_ALPHA_PROPS = Object.freeze({
  fill: 'fill-opacity',
  stroke: 'stroke-opacity',
  'stop-color': 'stop-opacity',
  'flood-color': 'flood-opacity',
});

// M54 round-2: the four (paint, opacity) pairs in declaration order —
// serializeElement iterated Object.keys(PAINT_ALPHA_PROPS) per element.
export const PAINT_ALPHA_PAIRS = Object.freeze([
  'fill', 'stroke', 'stop-color', 'flood-color',
]);

export function splitTopLevelSlash(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      if (depth === 0) return -1;
      depth -= 1;
    } else if (ch === '/' && depth === 0) {
      return i;
    }
  }
  return -1;
}

export function parsePaintAlphaToken(raw) {
  if (raw === null || raw === undefined) return 1;
  const text = String(raw).trim();
  if (!text) return 1;
  if (text.endsWith('%')) {
    const n = Number(text.slice(0, -1));
    return Number.isFinite(n) ? clamp01(n / 100) : null;
  }
  const n = Number(text);
  return Number.isFinite(n) ? clamp01(n) : null;
}

export function hslChannelsToOpaqueRgb(parts) {
  const parseDeg = (raw) => Number(String(raw).toLowerCase().replace(/deg$/, ''));
  const parsePct = (raw) => Number(String(raw).endsWith('%') ? String(raw).slice(0, -1) : raw);
  const h = parseDeg(parts[0]);
  const s = parsePct(parts[1]) / 100;
  const l = parsePct(parts[2]) / 100;
  if (![h, s, l].every(Number.isFinite)) return null;
  const hue = ((h % 360) + 360) % 360 / 360;
  const sat = clamp01(s);
  const lig = clamp01(l);
  const q = lig <= 0.5 ? lig * (1 + sat) : lig + sat - lig * sat;
  const p = 2 * lig - q;
  const chan = (t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const toByte = (v) => Math.round(clamp01(v) * 255);
  if (sat === 0) {
    const gray = toByte(lig);
    return `rgb(${gray}, ${gray}, ${gray})`;
  }
  return `rgb(${toByte(chan(hue + 1 / 3))}, ${toByte(chan(hue))}, ${toByte(chan(hue - 1 / 3))})`;
}

/**
 * Split a CSS paint color carrying alpha < 1 into an opaque rgb()/hex
 * spelling plus the numeric alpha. Returns null for opaque or unsupported
 * spellings (the caller then keeps the baked value verbatim).
 */
export function splitOpaquePaintColor(color) {
  if (typeof color !== 'string') return null;
  const s = color.trim();
  const fn = /^(rgba?|hsla?)\((.*)\)$/i.exec(s);
  if (fn) {
    const kind = fn[1].toLowerCase();
    const inner = fn[2];
    const slashAt = splitTopLevelSlash(inner);
    let channelsRaw = inner;
    let alphaRaw = null;
    if (slashAt >= 0) {
      channelsRaw = inner.slice(0, slashAt);
      alphaRaw = inner.slice(slashAt + 1);
    }
    const parts = channelsRaw.trim().split(/\s*,\s*|\s+/).filter(Boolean);
    if (slashAt < 0 && parts.length === 4) alphaRaw = parts.pop();
    if (parts.length !== 3) return null;
    const alpha = parsePaintAlphaToken(alphaRaw);
    if (alpha === null || alpha >= 0.9995) return null;
    const opaque = kind.startsWith('rgb')
      ? `rgb(${parts[0]}, ${parts[1]}, ${parts[2]})`
      : hslChannelsToOpaqueRgb(parts);
    return opaque === null ? null : { opaque, alpha };
  }
  const hex = /^#([0-9a-f]{4}|[0-9a-f]{8})$/i.exec(s);
  if (hex) {
    const h = hex[1];
    const alpha = h.length === 8
      ? parseInt(h.slice(6, 8), 16) / 255
      : parseInt(`${h[3]}${h[3]}`, 16) / 255;
    if (alpha >= 0.9995) return null;
    const opaque = h.length === 8
      ? `#${h.slice(0, 6)}`
      : `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`;
    return { opaque, alpha };
  }
  return null;
}

class SvgQueryError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'SvgQueryError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function svgQueryFailClosed(code, message, err) {
  if (err instanceof SvgQueryError || err instanceof TypeError || err instanceof RangeError) return err;
  return new SvgQueryError(code, message, err);
}

export function tagLowerOf(node) {
  try {
    const lower = node ? node._tagLower : undefined;
    if (typeof lower === 'string' && lower) return lower.toLowerCase();
    let t = node ? node.tagName : undefined;
    if (typeof t !== 'string' || !t) {
      t = node ? node.nodeName : undefined;
    }
    return typeof t === 'string' ? t.toLowerCase() : '';
  } catch (err) {
    throw svgQueryFailClosed('SVG_QUERY_TAG_READ_FAILED', 'tagLowerOf: tag property read failed', err);
  }
}

export function resolveElementTag(node) {
  try {
    const lower = tagLowerOf(node);
    if (!SVG_LOCAL_NAME_RE.test(lower)) return null;
    if (!SVG_ELEMENT_ALLOWLIST.has(lower)) return null;
    let tag = SVG_TAG_CANONICAL_EXTRA[lower] || canonicalSvgTagName(lower);
    const candidate = node ? node._tagCanonical : undefined;
    if (typeof candidate === 'string' && candidate
      && candidate.toLowerCase() === lower
      && /^[A-Za-z][A-Za-z0-9._-]*$/.test(candidate)) {
      tag = candidate;
    }
    if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(tag)) return null;
    if (!SVG_ELEMENT_ALLOWLIST.has(tag.toLowerCase())) return null;
    return { lower, tag };
  } catch (err) {
    throw svgQueryFailClosed('SVG_QUERY_TAG_READ_FAILED', 'resolveElementTag: tag read failed', err);
  }
}

export function childrenOf(node) {
  try {
    const kids = node ? node.childNodes : null;
    return Array.isArray(kids) ? kids.slice() : [];
  } catch (err) {
    throw svgQueryFailClosed('SVG_QUERY_CHILDREN_READ_FAILED', 'childrenOf: childNodes read failed', err);
  }
}

export function textDataOf(node) {
  if (typeof node.data === 'string') return node.data;
  if (typeof node.textContent === 'string') return node.textContent;
  if (typeof node.nodeValue === 'string') return node.nodeValue;
  return '';
}

export function attrEntries(node) {
  // Channel order: _attrs Map, attributes Map, getAttributeNames/getAttribute,
  // then plain-object attributes. An exception on a present channel fails
  // closed with a typed error; it never falls through to another channel.
  try {
    const mapOf = (key) => {
      const v = node ? node[key] : undefined;
      return v instanceof Map ? v : null;
    };
    const attrsMap = mapOf('_attrs');
    if (attrsMap) return [...attrsMap.entries()];
    const named = mapOf('attributes');
    if (named) return [...named.entries()];
    const getNames = node ? node.getAttributeNames : null;
    if (typeof getNames === 'function') {
      const out = [];
      const names = getNames.call(node);
      if (Array.isArray(names)) {
        const rawGetAttr = node.getAttribute;
        const getAttr = typeof rawGetAttr === 'function' ? rawGetAttr : null;
        for (const name of names) {
          const v = getAttr ? getAttr.call(node, name) : '';
          out.push([name, v ?? '']);
        }
        return out;
      }
      return out;
    }
    const attrsObj = node ? node.attributes : null;
    if (attrsObj && typeof attrsObj === 'object') return Object.entries(attrsObj);
    return [];
  } catch (err) {
    throw svgQueryFailClosed('SVG_QUERY_ATTR_READ_FAILED', 'attrEntries: attribute read failed', err);
  }
}

export function nodeAttrValue(node, lowerName) {
  // M22 hot-path: single-attribute lookup reads the map directly instead of
  // materializing every attrEntries pair (the paint-fallback recovery and
  // inherited-reset walks call this per property). Friendly names
  // (lowerName is always lowercase at call sites) match case-insensitively
  // over _attrs first, then attributes, exactly like attrEntries.
  try {
    const keyed = (key) => {
      const v = node ? node[key] : undefined;
      if (!(v instanceof Map)) return null;
      if (v.has(lowerName)) return v.get(lowerName);
      for (const [k, value] of v) {
        if (String(k).toLowerCase() === lowerName) return value;
      }
      return null;
    };
    let found = keyed('_attrs');
    if (found === null) found = keyed('attributes');
    if (found !== null) return xmlSafeText(found == null ? '' : found);
    const getNames = node ? node.getAttributeNames : null;
    if (typeof getNames === 'function') {
      const names = getNames.call(node);
      if (Array.isArray(names)) {
        const rawGetAttr = node.getAttribute;
        const getAttr = typeof rawGetAttr === 'function' ? rawGetAttr : null;
        for (const name of names) {
          if (String(name).toLowerCase() !== lowerName) continue;
          const v = getAttr ? getAttr.call(node, name) : '';
          return xmlSafeText(v == null ? '' : v);
        }
      }
      return null;
    }
    const attrsObj = node ? node.attributes : null;
    if (attrsObj && typeof attrsObj === 'object' && !(attrsObj instanceof Map)) {
      for (const k of Object.keys(attrsObj)) {
        if (String(k).toLowerCase() === lowerName) {
          return xmlSafeText(attrsObj[k] == null ? '' : attrsObj[k]);
        }
      }
    }
    return null;
  } catch (err) {
    throw svgQueryFailClosed('SVG_QUERY_ATTR_READ_FAILED', 'nodeAttrValue: attribute read failed', err);
  }
}

export function cssNewlineLengthAt(s, i) {
  const ch = s[i];
  if (ch === '\r') return s[i + 1] === '\n' ? 2 : 1;
  if (ch === '\n' || ch === '\f') return 1;
  return 0;
}

export function isCssValidEscapeAt(s, i) {
  if (s[i] !== '\\' || i + 1 >= s.length) return false;
  return cssNewlineLengthAt(s, i + 1) === 0;
}

export function consumeCssEscapeEnd(s, i) {
  const next = s[i + 1];
  if (next === undefined) return i + 1;
  if (next === '\r') return s[i + 2] === '\n' ? i + 3 : i + 2;
  if (next === '\n' || next === '\f') return i + 2;
  if (/[0-9a-fA-F]/.test(next)) {
    let j = i + 1;
    let count = 0;
    while (j < s.length && count < 6 && /[0-9a-fA-F]/.test(s[j])) {
      j += 1;
      count += 1;
    }
    if (j < s.length) {
      if (s[j] === '\r' && s[j + 1] === '\n') j += 2;
      else if (' \t\n\r\f'.includes(s[j])) j += 1;
    }
    return j;
  }
  return i + 2;
}

export function isCssIdentStartAt(s, i) {
  const ch = s[i];
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)
    || ch === '_' || code >= 0x80) {
    return true;
  }
  if (ch === '-') {
    const next = s[i + 1];
    if (!next) return false;
    if (next === '-' || next === '_' || /[A-Za-z]/.test(next)
      || next.charCodeAt(0) >= 0x80) {
      return true;
    }
    return isCssValidEscapeAt(s, i + 1);
  }
  return isCssValidEscapeAt(s, i);
}

export function consumeCssIdentEnd(s, i) {
  let j = i;
  while (j < s.length) {
    if (isCssValidEscapeAt(s, j)) {
      j = consumeCssEscapeEnd(s, j);
      continue;
    }
    const ch = s[j];
    if (/[A-Za-z0-9_-]/.test(ch) || ch.charCodeAt(0) >= 0x80) {
      j += 1;
      continue;
    }
    break;
  }
  return j;
}

export function stripCssComments(text) {
  const s = String(text ?? '');
  const len = s.length;
  let out = '';
  let i = 0;
  while (i < len) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = s[i];
        if (c === '\\') {
          const end = consumeCssEscapeEnd(s, i);
          out += s.slice(i, end);
          i = end;
          continue;
        }
        if (c === q) {
          out += c;
          i += 1;
          break;
        }
        if (cssNewlineLengthAt(s, i) > 0) break;
        out += c;
        i += 1;
      }
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    if (isCssIdentStartAt(s, i)) {
      const identEnd = consumeCssIdentEnd(s, i);
      if (identEnd < len && s[identEnd] === '('
        && decodeCssEscapes(s.slice(i, identEnd)).toLowerCase() === 'url') {
        let look = identEnd + 1;
        while (look < len) {
          const nl = cssNewlineLengthAt(s, look);
          if (nl > 0) look += nl;
          else if (s[look] === ' ' || s[look] === '\t') look += 1;
          else break;
        }
        const quoted = look < len && (s[look] === '"' || s[look] === "'");
        if (!quoted) {
          // Unquoted url( token: CSS Syntax 3 §4.3.6 consumes everything up to
          // the terminating ')' as literal URL text, so `/*` / `*/` inside it
          // are never comments. Copy the token verbatim so the URL scanner
          // inspects the same characters a browser would.
          let j = identEnd + 1;
          while (j < len) {
            const c = s[j];
            if (c === '\\') {
              j = consumeCssEscapeEnd(s, j);
              continue;
            }
            if (c === ')') {
              j += 1;
              break;
            }
            j += 1;
          }
          out += s.slice(i, j);
          i = j;
          continue;
        }
      }
      out += s.slice(i, identEnd);
      i = identEnd;
      continue;
    }
    if (ch === '\\') {
      // A CSS escape keeps the backslash and escaped code point together:
      // `\/` is an escaped slash, not the start of a comment, so `\/*` must
      // survive comment stripping and be decoded for the safety checks.
      const end = consumeCssEscapeEnd(s, i);
      out += s.slice(i, end);
      i = end;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function decodeCssEscapes(text) {
  const s = String(text ?? '');
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    if (i + 1 >= s.length) continue;
    const next = s[i + 1];
    if (next === '\n' || next === '\f') {
      i += 1;
      continue;
    }
    if (next === '\r') {
      i += s[i + 2] === '\n' ? 2 : 1;
      continue;
    }
    if (/[0-9a-fA-F]/.test(next)) {
      let hex = '';
      let j = i + 1;
      while (j < s.length && hex.length < 6 && /[0-9a-fA-F]/.test(s[j])) {
        hex += s[j];
        j += 1;
      }
      if (j < s.length) {
        if (s[j] === '\r' && s[j + 1] === '\n') j += 2;
        else if (' \t\n\r\f'.includes(s[j])) j += 1;
      }
      let cp = parseInt(hex, 16);
      if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        cp = 0xfffd;
      }
      out += String.fromCodePoint(cp);
      i = j - 1;
      continue;
    }
    out += next;
    i += 1;
  }
  return out;
}

export function decodeCssForScan(text) {
  return decodeCssEscapes(stripCssComments(text));
}

export function scanCssUrls(decoded) {
  const s = String(decoded ?? '');
  const lower = s.toLowerCase();
  const urls = [];
  let malformed = false;
  let i = 0;
  while (i < s.length) {
    const idx = lower.indexOf('url', i);
    if (idx < 0) break;
    const prev = idx > 0 ? s[idx - 1] : '';
    if (isCssIdentChar(prev)) {
      i = idx + 3;
      continue;
    }
    let j = idx + 3;
    while (j < s.length && /\s/.test(s[j])) j += 1;
    if (s[j] !== '(') {
      i = idx + 3;
      continue;
    }
    const start = idx;
    j += 1;
    while (j < s.length && /\s/.test(s[j])) j += 1;
    let target = '';
    let tokenBad = false;
    if (j < s.length && (s[j] === '"' || s[j] === "'")) {
      const q = s[j];
      j += 1;
      let closed = false;
      while (j < s.length) {
        const c = s[j];
        if (c === '\\') {
          target += c;
          if (j + 1 < s.length) {
            target += s[j + 1];
            j += 2;
          } else {
            j += 1;
          }
          continue;
        }
        if (c === q) {
          closed = true;
          j += 1;
          break;
        }
        if (c === '\n' || c === '\r' || c === '\f') break;
        target += c;
        j += 1;
      }
      if (!closed) {
        tokenBad = true;
      } else {
        while (j < s.length && /\s/.test(s[j])) j += 1;
        if (s[j] === ')') j += 1;
        else tokenBad = true;
      }
    } else {
      let closed = false;
      while (j < s.length) {
        const c = s[j];
        if (c === ')') {
          closed = true;
          j += 1;
          break;
        }
        if (c === '"' || c === "'" || c === '(' || c === '\\'
          || c === '{' || c === '}' || c === '<' || c === '>'
          || c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f'
          || c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f) {
          break;
        }
        target += c;
        j += 1;
      }
      if (!closed) tokenBad = true;
    }
    const end = j;
    urls.push({ target, malformed: tokenBad, start, end });
    if (tokenBad) malformed = true;
    i = Math.max(j, idx + 3);
  }
  return { urls, malformed };
}

export function maskCssUrlTokens(s, urls) {
  const str = String(s ?? '');
  if (!urls || urls.length === 0) return str;
  let out = '';
  let last = 0;
  for (const u of urls) {
    if (u.start < last) continue;
    out += str.slice(last, u.start);
    out += 'url()';
    last = u.end;
  }
  out += str.slice(last);
  return out;
}

export const RESOURCE_FN_NAMES = new Set(['image-set', 'image', 'src']);

export function normalizeResourceFunctionName(ident) {
  let name = String(ident ?? '').toLowerCase();
  if (/^-(?:webkit|moz|ms|o)-/.test(name)) {
    name = name.replace(/^-(?:webkit|moz|ms|o)-/, '');
  }
  return RESOURCE_FN_NAMES.has(name) ? name : null;
}

export function resourceArgIsUnsafe(value, allowDataImage) {
  const probe = normalizeUrlProbe(value);
  if (isSafeFragmentUrl(probe)) return false;
  if (allowDataImage && isSafeDataImageUrl(probe)) return false;
  return true;
}

export function isAllowedResourceBareToken(token) {
  const t = String(token ?? '');
  if (!t) return false;
  if (t.startsWith('#')) return isSafeFragmentUrl(t);
  if (/^\d+(?:\.\d+)?(?:x|dppx|dpi|dpcm)?$/i.test(t)) return true;
  return /^[A-Za-z][A-Za-z0-9-]*$/.test(t);
}

export function validateResourceFunctionArgs(inner, allowDataImage, depth = 0) {
  if (depth > 16) return false;
  const s = String(inner ?? '');
  const len = s.length;
  let i = 0;
  while (i < len) {
    const ch = s[i];
    if (/\s/.test(ch) || ch === ',') {
      i += 1;
      continue;
    }
    if (ch === ')') return false;
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      let val = '';
      let closed = false;
      while (j < len) {
        const c = s[j];
        if (c === '\\' && j + 1 < len) {
          val += c + s[j + 1];
          j += 2;
          continue;
        }
        if (c === q) {
          closed = true;
          j += 1;
          break;
        }
        val += c;
        j += 1;
      }
      if (!closed) return false;
      if (resourceArgIsUnsafe(val, allowDataImage)) return false;
      i = j;
      continue;
    }
    if (ch === '(') {
      const close = findMatchingParen(s, i);
      if (close < 0) return false;
      if (!validateResourceFunctionArgs(s.slice(i + 1, close), allowDataImage, depth + 1)) {
        return false;
      }
      i = close + 1;
      continue;
    }
    let j = i;
    while (j < len && !/[\s(),"']/.test(s[j])) j += 1;
    const token = s.slice(i, j);
    if (j < len && s[j] === '(') {
      const close = findMatchingParen(s, j);
      if (close < 0) return false;
      const nestedName = token.toLowerCase().replace(/^-(?:webkit|moz|ms|o)-/, '');
      const nested = s.slice(j + 1, close);
      if (nestedName === 'type') {
        // image-set() type() hints carry a MIME type string, never a URL.
      } else if (nestedName === 'url') {
        let target = nested.trim();
        if (target && (target[0] === '"' || target[0] === "'")
          && target[target.length - 1] === target[0]) {
          target = target.slice(1, -1);
        }
        if (resourceArgIsUnsafe(target, allowDataImage)) return false;
      } else if (!validateResourceFunctionArgs(nested, allowDataImage, depth + 1)) {
        return false;
      }
      i = close + 1;
      continue;
    }
    if (!isAllowedResourceBareToken(token)) return false;
    i = j;
  }
  return true;
}

export function cssResourceFunctionsAreSafe(decoded) {
  const s = String(decoded ?? '');
  const len = s.length;
  let i = 0;
  while (i < len) {
    if (!isCssIdentChar(s[i])) {
      i += 1;
      continue;
    }
    if (i > 0 && isCssIdentChar(s[i - 1])) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < len && isCssIdentChar(s[j])) j += 1;
    const name = normalizeResourceFunctionName(s.slice(i, j));
    i = j;
    if (!name) continue;
    let k = j;
    while (k < len && /\s/.test(s[k])) k += 1;
    if (s[k] !== '(') continue;
    const close = findMatchingParen(s, k);
    if (close < 0) return false;
    if (!validateResourceFunctionArgs(s.slice(k + 1, close), true, 0)) return false;
  }
  return true;
}

export function hasOddTrailingBackslash(value) {
  const s = String(value ?? '');
  let count = 0;
  for (let i = s.length - 1; i >= 0 && s[i] === '\\'; i -= 1) count += 1;
  return (count % 2) === 1;
}

export function isStructuralCssEscapeCode(code) {
  return code === 0x28 || code === 0x29 || code === 0x22 || code === 0x27
    || code === 0x3b || code === 0x7b || code === 0x7d || code === 0x5c
    || code === 0x0a || code === 0x0d || code === 0x0c;
}

export function hasStructuralCssEscape(value) {
  const s = String(value ?? '');
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] !== '\\') continue;
    if (i + 1 >= s.length) return true;
    const next = s[i + 1];
    if (next === '\n' || next === '\f') {
      i += 1;
      continue;
    }
    if (next === '\r') {
      i += s[i + 2] === '\n' ? 2 : 1;
      continue;
    }
    if (/[0-9a-fA-F]/.test(next)) {
      let j = i + 1;
      let hex = '';
      while (j < s.length && hex.length < 6 && /[0-9a-fA-F]/.test(s[j])) {
        hex += s[j];
        j += 1;
      }
      if (j < s.length) {
        if (s[j] === '\r' && s[j + 1] === '\n') j += 2;
        else if (' \t\n\r\f'.includes(s[j])) j += 1;
      }
      let cp = parseInt(hex, 16);
      if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        cp = 0xfffd;
      }
      if (isStructuralCssEscapeCode(cp)) return true;
      i = j - 1;
      continue;
    }
    if (next === '\\') {
      i += 1;
      continue;
    }
    if (isStructuralCssEscapeCode(next.charCodeAt(0))) return true;
    i += 1;
  }
  return false;
}

export function hasUnclosedCssString(raw) {
  const s = String(raw ?? '');
  let quote = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      else if (ch === '\n' || ch === '\r' || ch === '\f') return true;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '\\') i += 1;
  }
  return quote !== null;
}

export function quotesOnlyInsideUrls(text, urls) {
  const s = String(text ?? '');
  if (!/["']/.test(s)) return true;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch !== '"' && ch !== "'") continue;
    if (!urls.some((u) => i >= u.start && i < u.end)) return false;
  }
  return true;
}

export function normalizeUrlProbe(value) {
  return String(value ?? '')
    .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '');
}

export function isSafeFragmentUrl(value) {
  const t = String(value ?? '').trim();
  return /^#[^\s"'()\\<>;{}]*$/.test(t);
}

export function isSafeDataImageUrl(value) {
  const t = normalizeUrlProbe(value);
  if (!/^data:image\//i.test(t)) return false;
  return !/[\s"'()<>\\]/.test(t);
}

export function isSafeDataFontUrl(value) {
  const t = normalizeUrlProbe(value);
  if (!/^data:(?:font\/|application\/(?:font-|x-font-))[^;,]+(?:;[^;,]*)*;/i.test(t)
    && !/^data:(?:font\/|application\/(?:font-|x-font-))[^;,]+(?:;[^;,]*)*$/i.test(t)
    && !/^data:(?:font\/|application\/(?:font-|x-font-))[^;,]+(?:;[^;,]*)*,/i.test(t)) {
    return false;
  }
  return !/[\s"'()<>\\]/.test(t);
}

export function isSafeStyleUrlTarget(value) {
  return isSafeFragmentUrl(value) || isSafeDataImageUrl(value) || isSafeDataFontUrl(value);
}

export function isSafeUrlAttrValue(value) {
  const probe = normalizeUrlProbe(value);
  if (/^(?:javascript|vbscript|livescript)\s*:/i.test(probe)) return false;
  if (isSafeFragmentUrl(probe)) return true;
  if (isSafeDataImageUrl(probe)) return true;
  return false;
}

export function analyzeCssTokens(value, { allowDataImage = false, rejectStrayQuotes = false } = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) return { ok: false, value: null };
  if (/[;{}=]/.test(maskCssUrlTokens(raw, scanCssUrls(raw).urls))) return { ok: false, value: null };
  const decoded = decodeCssForScan(raw);
  if (/[;{}=]/.test(maskCssUrlTokens(decoded, scanCssUrls(decoded).urls))) return { ok: false, value: null };
  if (/expression\s*\(/i.test(decoded)) return { ok: false, value: null };
  if (/(?:javascript|vbscript|livescript)\s*:/i.test(decoded)) return { ok: false, value: null };
  if (/@import\b/i.test(decoded)) return { ok: false, value: null };
  const scan = scanCssUrls(decoded);
  if (scan.malformed) return { ok: false, value: null };
  if (rejectStrayQuotes && !quotesOnlyInsideUrls(decoded, scan.urls)) {
    return { ok: false, value: null };
  }
  for (const u of scan.urls) {
    if (isSafeFragmentUrl(u.target)) continue;
    if (allowDataImage && isSafeDataImageUrl(u.target)) continue;
    return { ok: false, value: null };
  }
  if (!cssResourceFunctionsAreSafe(decoded)) return { ok: false, value: null };
  return { ok: true, value: raw };
}

/**
 * Strict CSS value check for paint/color/presentation-attribute values.
 * Returns the trimmed original string when safe, otherwise null.
 */
export function sanitizeCssPaintValue(raw) {
  if (raw === null || raw === undefined) return null;
  let s;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    // M54 round-2 fast path: a finite number's spelling carries none of
    // the token classes the scan below rejects (see the
    // CSS_PAINT_SAFE_NOSCAN_RE note) and passes analyzeCssTokens trivially,
    // so the full scan is a no-op for numeric paint values.
    return String(raw);
  } else if (typeof raw === 'string') {
    if (hasXmlInvalidChar(raw)) return null;
    s = raw.trim();
  } else {
    return null;
  }
  if (!s) return null;
  // M54 round-2 fast path (same equivalence classes as the M22
  // isSafeAttrValue shortcut): a token-free value runs no scan at all.
  // The `;{}=` check inside analyzeCssTokens is covered by the class,
  // which excludes `;` `{` `}` `=` as well as `/`, `\`, quotes, `<>` and
  // control chars; the remaining checks are the word scans mirrored in
  // UNSAFE_ATTR_TOKEN_RE.
  if (CSS_PAINT_SAFE_NOSCAN_RE.test(s) && !UNSAFE_ATTR_TOKEN_RE.test(s)) return s;
  const masked = maskCssUrlTokens(s, scanCssUrls(s).urls);
  if (/[;{}\\\r\n<>]/.test(masked)) return null;
  if (masked.includes('/*') || masked.includes('*/')) return null;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s)) return null;
  const check = analyzeCssTokens(s, { allowDataImage: true, rejectStrayQuotes: true });
  return check.ok ? s : null;
}

export function sanitizeCssDeclarationValue(raw) {
  const s = xmlSafeText(raw).trim();
  if (!s) return null;
  // M54 round-2 fast path: with no `/`, `\`, `;`, braces, quotes or
  // control chars the value cannot carry a url(...) (comment-stripped or
  // decoded), a resource function (`(` after url/image-set/image/src
  // needs the token chars above to hide; UNSAFE_ATTR_TOKEN_RE covers the
  // plain spelling), comments, escapes or an unterminated string — every
  // scan below is a no-op except the word scans mirrored in
  // UNSAFE_ATTR_TOKEN_RE. The `expression(`/script-scheme checks run on
  // the comment-stripped and decoded forms below, which equal `s` here
  // (no comments, no escapes).
  if (CSS_DECL_SAFE_NOSCAN_RE.test(s) && !UNSAFE_ATTR_TOKEN_RE.test(s)) return s;
  // A CSS comment is legal between a function name and its `(` (comments
  // are stripped before tokenization), so comment text must never hide a
  // following url(...) that carries an unsafe target. Strip comments for
  // the safety scan (the emitted value keeps the comments verbatim).
  const commentScanned = stripCssComments(s);
  if (scanCssUrls(commentScanned).urls.some(
    (u) => !isSafeFragmentUrl(u.target) && !isSafeDataImageUrl(u.target),
  )) return null;
  // Same comment-joined-function hiding applies to resource functions:
  // `image-set/*c*/(ext)` is an external resource reference.
  if (!cssResourceFunctionsAreSafe(commentScanned)) return null;
  if (/expression\s*\(/i.test(commentScanned)) return null;
  if (/@import\b/i.test(commentScanned)) return null;
  const masked = maskCssUrlTokens(s, scanCssUrls(s).urls);
  if (/[;{}]/.test(masked)) return null;
  if (masked.includes('/*') || masked.includes('*/')) return null;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s)) return null;
  if (hasOddTrailingBackslash(s)) return null;
  if (hasStructuralCssEscape(s)) return null;
  if (hasUnclosedCssString(s)) return null;
  const decoded = decodeCssForScan(s);
  if (/[;{}]/.test(maskCssUrlTokens(decoded, scanCssUrls(decoded).urls))) return null;
  if (/expression\s*\(/i.test(decoded)) return null;
  if (/(?:javascript|vbscript|livescript)\s*:/i.test(decoded)) return null;
  if (/@import\b/i.test(decoded)) return null;
  const scan = scanCssUrls(decoded);
  if (scan.malformed) return null;
  for (const u of scan.urls) {
    if (!isSafeFragmentUrl(u.target) && !isSafeDataImageUrl(u.target)) return null;
  }
  if (!cssResourceFunctionsAreSafe(decoded)) return null;
  return s;
}

export const PAINT_FALLBACK_FN_NAMES = new Set([
  'rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch',
  'color', 'color-mix', 'var',
]);

export const PAINT_FALLBACK_WIDE_KEYWORDS = new Set([
  'initial', 'inherit', 'unset', 'revert', 'revert-layer',
]);

// M982 r2: value-domain check for STRICT_VAR_PROPS winners before the
// inline->attribute fold. The paint sanitizer accepts any balanced ident
// token, so a bogus ident (`stroke-width: bogus-value-xyz`) would otherwise
// fold into both carriers agreeing on an invalid value; the fold must
// instead keep the valid authored carrier.
export function isValidStrictFoldValue(prop, raw) {
  const t = String(raw ?? '').trim();
  if (!t) return false;
  const low = t.toLowerCase();
  const isLengthToken = (tok) => /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[a-z%]+)?$/i.test(tok)
    || /^calc\(.+\)$/is.test(tok);
  switch (prop) {
    case 'stroke-linecap':
      return low === 'butt' || low === 'round' || low === 'square';
    case 'stroke-linejoin':
      return low === 'miter' || low === 'round' || low === 'bevel' || low === 'arcs';
    case 'stroke-miterlimit':
      return /^\+?(?:\d+\.?\d*|\.\d+)$/.test(t);
    case 'vector-effect':
      return low === 'none' || low === 'non-scaling-stroke'
        || low === 'non-scaling-size' || low === 'non-rotation'
        || low === 'fixed-position';
    case 'stroke-dasharray': {
      if (low === 'none') return true;
      const toks = t.split(/[\s,]+/).filter(Boolean);
      return toks.length > 0 && toks.every(isLengthToken);
    }
    case 'font-size':
      return isLengthToken(t)
        || ['xx-small', 'x-small', 'small', 'medium', 'large', 'x-large',
          'xx-large', 'xxx-large', 'larger', 'smaller', 'math'].includes(low);
    case 'letter-spacing':
    case 'word-spacing':
      return low === 'normal' || isLengthToken(t);
    default: // stroke-width, stroke-dashoffset: a single length/percentage
      return isLengthToken(t);
  }
}

export function isPaintServerProp(propLower) {
  return propLower === 'fill' || propLower === 'stroke';
}

export function isValidPaintFallbackToken(token) {
  const t = String(token ?? '').trim();
  if (!t || /[\\;{}]/.test(t) || /["']/.test(t) || t.includes('/*') || t.includes('*/')) {
    return false;
  }
  if (PAINT_FALLBACK_WIDE_KEYWORDS.has(t.toLowerCase())) return false;
  if (!analyzeCssTokens(t, { allowDataImage: false, rejectStrayQuotes: true }).ok) return false;
  const low = t.toLowerCase();
  if (low === 'none' || low === 'currentcolor') return true;
  if (/^#[0-9a-fA-F]{3,4}$/.test(t) || /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(t)) return true;
  if (/^[A-Za-z][A-Za-z0-9-]*$/.test(t)) return true;
  const m = /^([A-Za-z][A-Za-z0-9-]*)\(/.exec(t);
  if (!m || !PAINT_FALLBACK_FN_NAMES.has(m[1].toLowerCase())) return false;
  const open = m[1].length;
  return findMatchingParen(t, open) === t.length - 1;
}

export function recoverPaintServerFallback(raw) {
  if (raw === null || raw === undefined) return null;
  const decoded = decodeCssForScan(String(raw));
  if (!decoded || /[;{}]/.test(maskCssUrlTokens(decoded, scanCssUrls(decoded).urls))) return null;
  if (/expression\s*\(/i.test(decoded)
    || /(?:javascript|vbscript|livescript)\s*:/i.test(decoded)
    || /@import\b/i.test(decoded)) {
    return null;
  }
  const scan = scanCssUrls(decoded);
  if (scan.malformed || scan.urls.length !== 1) return null;
  const u = scan.urls[0];
  if (decoded.slice(0, u.start).trim() !== '') return null;
  if (isSafeFragmentUrl(u.target) || isSafeDataImageUrl(u.target)) return null;
  const fallback = decoded.slice(u.end).trim();
  if (!isValidPaintFallbackToken(fallback)) return null;
  return fallback;
}

export function sanitizePaintServerValue(raw, sanitizeBase) {
  const direct = sanitizeBase(raw);
  if (direct !== null || !raw) return direct;
  const recovered = recoverPaintServerFallback(raw);
  if (recovered === null) return null;
  return sanitizeBase(recovered);
}

export function sanitizeFontFamilyValue(raw) {
  if (raw === null || raw === undefined) return null;
  let s;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    s = String(raw);
  } else if (typeof raw === 'string') {
    if (hasXmlInvalidChar(raw)) return null;
    s = raw.trim();
  } else {
    return null;
  }
  if (!s) return null;
  return sanitizeCssDeclarationValue(s);
}

export function sanitizeResolvedPresentationValue(prop, raw) {
  if (isPaintServerProp(prop)) return sanitizePaintServerValue(raw, sanitizeCssPaintValue);
  if (prop === 'font-family') return sanitizeFontFamilyValue(raw);
  return sanitizeCssPaintValue(raw);
}

// M830: substitute concretely-resolvable `var()` tokens inside
// `<style>` rule declarations. The pass is deliberately narrow: only
// tokens that resolve to var-free text (defined name, or a nested-var
// fallback that itself resolves — the non-strict `resolveVarTokens`
// contract) are rewritten, and only in declarations for paint/text
// presentation props plus the opacity/numeric sets. Literal fallbacks
// (`var(--x, #f00)`) keep their authored token: standalone CSS resolves
// those itself. This covers scopes that exist only via
// `options.customProps` (never emitted into the standalone markup),
// which previously left `<style>` rules dangling `var(--x)` with no
// definition anywhere in the output. Rewritten values must still pass
// the paint sanitizer, so a scope value carrying a URL can never smuggle
// one into a paint declaration; the `<style>` safety gates run after.
export const STYLE_VAR_PROPS = new Set([
  'fill', 'stroke', 'color', 'stop-color', 'flood-color', 'lighting-color',
  'opacity', 'fill-opacity', 'stroke-opacity', 'stop-opacity', 'flood-opacity',
  ...STRICT_VAR_PROPS,
  'font-family', 'font-weight', 'font-style', 'text-anchor', 'visibility',
]);

export function rewriteStyleVarTokens(text, scope) {
  const s = String(text ?? '');
  if (!scope || typeof scope.get !== 'function' || scope.size === 0) return s;
  if (!/var\(/i.test(s)) return s;
  // Reuse the paint-fallback declaration walk: it already finds
  // `prop: value` spans inside rule bodies (strings/comments aware).
  // Here we only need the span list; collect it with the same scan.
  const len = s.length;
  const spans = [];
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let atDeclStart = false;
  while (i < len) {
    const ch = s[i];
    if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < len) {
        const c = s[i];
        if (c === '\\' && i + 1 < len) { i += 2; continue; }
        i += 1;
        if (c === q) break;
      }
      i += 1;
      atDeclStart = false;
      continue;
    }
    if (ch === '{') { braceDepth += 1; parenDepth = 0; atDeclStart = true; i += 1; continue; }
    if (ch === '}') { braceDepth = Math.max(0, braceDepth - 1); atDeclStart = false; i += 1; continue; }
    if (ch === ';' && parenDepth === 0) { atDeclStart = true; i += 1; continue; }
    if (ch === '(') { parenDepth += 1; i += 1; continue; }
    if (ch === ')') { parenDepth = Math.max(0, parenDepth - 1); i += 1; continue; }
    if (/\s/.test(ch)) { i += 1; continue; }
    if (atDeclStart && braceDepth > 0 && parenDepth === 0) {
      atDeclStart = false;
      const nameStart = i;
      while (i < len && /[A-Za-z-]/.test(s[i])) i += 1;
      const propLower = s.slice(nameStart, i).toLowerCase();
      let colonPos = i;
      while (colonPos < len && /\s/.test(s[colonPos])) colonPos += 1;
      if (STYLE_VAR_PROPS.has(propLower) && s[colonPos] === ':') {
        const valStart = colonPos + 1;
        let j = valStart;
        let depth = 0;
        let valueEnd = -1;
        while (j < len) {
          const cj = s[j];
          if (cj === '/' && s[j + 1] === '*') {
            const end = s.indexOf('*/', j + 2);
            j = end < 0 ? len : end + 2;
            continue;
          }
          if (cj === '"' || cj === "'") {
            const q = cj;
            j += 1;
            while (j < len) {
              const c = s[j];
              if (c === '\\' && j + 1 < len) { j += 2; continue; }
              j += 1;
              if (c === q) break;
            }
            j += 1;
            continue;
          }
          if (cj === '(') { depth += 1; j += 1; continue; }
          if (cj === ')') {
            if (depth === 0) { valueEnd = j; break; }
            depth -= 1;
            j += 1;
            continue;
          }
          if (depth === 0 && (cj === ';' || cj === '}')) { valueEnd = j; break; }
          j += 1;
        }
        if (valueEnd < 0) valueEnd = len;
        spans.push({ start: valStart, end: valueEnd, prop: propLower });
        i = valueEnd;
        atDeclStart = s[valueEnd] === ';';
        continue;
      }
      i = nameStart + 1;
      continue;
    }
    atDeclStart = false;
    i += 1;
  }
  if (spans.length === 0) return s;
  let out = '';
  let last = 0;
  let changed = false;
  for (const span of spans) {
    const rawVal = s.slice(span.start, span.end);
    if (!/var\(/i.test(rawVal)) continue;
    let impSuffix = '';
    let core = rawVal;
    const impMatch = /\s*!\s*important\s*$/i.exec(rawVal);
    if (impMatch) {
      impSuffix = ' !important';
      core = rawVal.slice(0, impMatch.index);
    }
    const sub = resolveVarTokens(core.trim(), scope);
    if (sub === core.trim() || /var\(/i.test(sub)) continue;
    const check = span.prop === 'font-family'
      ? sanitizeFontFamilyValue(sub)
      : sanitizeCssPaintValue(sub);
    if (check === null) continue;
    const before = span.start > 0 ? s[span.start - 1] : '';
    const after = span.end < len ? s[span.end] : '';
    const lead = /\s/.test(before) ? '' : ' ';
    const tail = !after || after === ';' || /\s/.test(after) ? '' : ' ';
    out += s.slice(last, span.start);
    out += `${lead}${check}${impSuffix}${tail}`;
    last = span.end;
    changed = true;
  }
  if (!changed) return s;
  out += s.slice(last);
  return out;
}

export function rewriteStylePaintFallbacks(text) {
  const s = String(text ?? '');
  const len = s.length;
  if (len === 0 || (!s.includes('(') && !s.includes('\\'))) return s;
  const edits = [];
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let atDeclStart = false;
  while (i < len) {
    const ch = s[i];
    if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < len) {
        const c = s[i];
        if (c === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        i += 1;
        if (c === q) break;
      }
      i += 1;
      atDeclStart = false;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      parenDepth = 0;
      atDeclStart = true;
      i += 1;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      atDeclStart = false;
      i += 1;
      continue;
    }
    if (ch === ';' && parenDepth === 0) {
      atDeclStart = true;
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (atDeclStart && braceDepth > 0 && parenDepth === 0) {
      atDeclStart = false;
      const nameStart = i;
      while (i < len && /[A-Za-z-]/.test(s[i])) i += 1;
      const propLower = s.slice(nameStart, i).toLowerCase();
      let colonPos = i;
      while (colonPos < len && /\s/.test(s[colonPos])) colonPos += 1;
      if (isPaintServerProp(propLower) && s[colonPos] === ':') {
        const valStart = colonPos + 1;
        let j = valStart;
        let depth = 0;
        let valueEnd = -1;
        while (j < len) {
          const cj = s[j];
          if (cj === '/' && s[j + 1] === '*') {
            const end = s.indexOf('*/', j + 2);
            j = end < 0 ? len : end + 2;
            continue;
          }
          if (cj === '"' || cj === "'") {
            const q = cj;
            j += 1;
            while (j < len) {
              const c = s[j];
              if (c === '\\' && j + 1 < len) {
                j += 2;
                continue;
              }
              j += 1;
              if (c === q) break;
            }
            j += 1;
            continue;
          }
          if (cj === '(') {
            depth += 1;
            j += 1;
            continue;
          }
          if (cj === ')') {
            if (depth === 0) {
              valueEnd = j;
              break;
            }
            depth -= 1;
            j += 1;
            continue;
          }
          if (depth === 0 && (cj === ';' || cj === '}')) {
            valueEnd = j;
            break;
          }
          j += 1;
        }
        if (valueEnd < 0) valueEnd = len;
        let rawVal = s.slice(valStart, valueEnd);
        let impSuffix = '';
        const impMatch = /\s*!\s*important\s*$/i.exec(rawVal);
        if (impMatch) {
          impSuffix = ' !important';
          rawVal = rawVal.slice(0, impMatch.index);
        }
        const fallback = recoverPaintServerFallback(rawVal);
        if (fallback !== null && sanitizeCssPaintValue(fallback) !== null) {
          const before = valStart > 0 ? s[valStart - 1] : '';
          const after = valueEnd < len ? s[valueEnd] : '';
          const lead = /\s/.test(before) ? '' : ' ';
          const tail = !after || after === ';' || /\s/.test(after) ? '' : ' ';
          edits.push({
            start: valStart,
            end: valueEnd,
            text: `${lead}${fallback}${impSuffix}${tail}`,
          });
        }
        i = valueEnd;
        atDeclStart = s[valueEnd] === ';';
        continue;
      }
      i = nameStart + 1;
      continue;
    }
    atDeclStart = false;
    i += 1;
  }

  if (edits.length === 0) return s;
  let out = '';
  let last = 0;
  for (const e of edits) {
    out += s.slice(last, e.start) + e.text;
    last = e.end;
  }
  out += s.slice(last);
  return out;
}

export function isSafeAttrValue(nameLower, rawValue) {
  return isSafeAttrValueClean(nameLower, xmlSafeText(rawValue == null ? '' : rawValue));
}

// M86 round-3: `value` is already xmlSafeText-cleaned (buildAttrMap cleans
// every attribute value once before the paint-fallback recovery). The
// verdicts below read the same cleaned string the wrapper used to derive
// internally, so sharing the cleaned value is byte-identical — it only
// drops the second full walk of every attribute value.
export function isSafeAttrValueClean(nameLower, value) {
  if (nameLower === 'xml:base') return false;
  if (URL_ATTRS.has(nameLower)) return isSafeUrlAttrValue(value);
  if (CSS_PRESENTATION_ATTRS.has(nameLower)) {
    if (isPaintServerProp(nameLower)) {
      return sanitizePaintServerValue(value, sanitizeCssPaintValue) !== null;
    }
    return sanitizeCssPaintValue(value) !== null;
  }
  const probe = normalizeUrlProbe(value);
  if (/^(?:javascript|vbscript|livescript)\s*:/i.test(probe)) return false;
  // M22 hot-path: an ordinary attribute value (id, class, d, width, … — the
  // bulk of every svg) needs no CSS tokenization when its probe carries none
  // of the token classes the scan below guards against AND the value equals
  // the probe, so no control characters were stripped. decodeCssForScan only
  // matters when the value embeds `/*`/`*/` or a backslash escape (an escaped
  // or comment-joined token must still decode for comparison), and a value
  // that is unchanged by decoding cannot hide a token the probe scan missed.
  // The shortcut result is identical: no url( -> no urls -> not malformed,
  // and no image-set/image/src( -> cssResourceFunctionsAreSafe stays true.
  if (value === probe && !UNSAFE_ATTR_TOKEN_RE.test(probe)
    && !probe.includes('/*') && !probe.includes('\\')) {
    return true;
  }
  const decoded = decodeCssForScan(value);
  if (/@import\b/i.test(decoded)) return false;
  if (/(?:javascript|vbscript|livescript)\s*:/i.test(decoded)) return false;
  if (/expression\s*\(/i.test(decoded)) return false;
  const scan = scanCssUrls(decoded);
  if (scan.malformed) return false;
  for (const u of scan.urls) {
    if (!isSafeFragmentUrl(u.target) && !isSafeDataImageUrl(u.target)) return false;
  }
  if (!cssResourceFunctionsAreSafe(decoded)) return false;
  return true;
}

export function buildAttrMap(node, ctx) {
  const map = new Map();
  for (const [rawName, rawValue] of attrEntries(node)) {
    const raw = String(rawName);
    if (!XML_ATTR_NAME_RE.test(raw)) continue;
    const name = canonicalAttrName(raw, true);
    if (!XML_ATTR_NAME_RE.test(name)) continue;
    const lower = name.toLowerCase();
    if (lower === 'style') continue;
    if (lower === 'xmlns' || lower.startsWith('xmlns:')) continue;
    if (lower === 'xml:base') continue;
    const local = lower.includes(':') ? lower.slice(lower.lastIndexOf(':') + 1) : lower;
    if (local.startsWith('on')) continue;
    if (lower.includes(':')) {
      const prefix = lower.slice(0, lower.indexOf(':'));
      if (prefix === 'xlink') {
        if (lower !== 'xlink:href') continue;
      } else if (prefix === 'xml') {
        if (!ALLOWED_XML_ATTRS.has(lower)) continue;
      } else {
        continue;
      }
    }
    let value = xmlSafeText(rawValue == null ? '' : rawValue);
    if (isPaintServerProp(lower) && sanitizeCssPaintValue(value) === null) {
      const recovered = recoverPaintServerFallback(value);
      if (recovered !== null) value = recovered;
    }
    if (!isSafeAttrValueClean(lower, value)) continue;
    if (map.has(lower)) continue;
    if (lower === 'xlink:href') ctx.usesXlink = true;
    map.set(lower, { name, value });
  }
  return map;
}

export function normalizeStyleProp(prop) {
  const p = String(prop).trim();
  if (p.startsWith('--')) return p;
  return p.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`).toLowerCase();
}

export function indexOfTopColon(s) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ':' && depth === 0) return i;
  }
  return -1;
}

export function parseStyleDecls(text) {
  const out = [];
  if (typeof text !== 'string' || !text) return out;
  const clean = stripCssComments(xmlSafeText(text));
  let depth = 0;
  let quote = null;
  let cur = '';
  const flush = () => {
    const chunk = cur;
    cur = '';
    const idx = indexOfTopColon(chunk);
    if (idx <= 0) return;
    const prop = chunk.slice(0, idx).trim();
    let value = chunk.slice(idx + 1).trim();
    if (!prop || !value) return;
    let important = false;
    const m = /\s*!\s*important\s*$/i.exec(value);
    if (m) {
      important = true;
      value = value.slice(0, m.index).trim();
      if (!value) return;
    }
    out.push({ prop: normalizeStyleProp(prop), value, important });
  };
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < clean.length) {
        cur += clean[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ';' && depth === 0) { flush(); continue; }
    cur += ch;
  }
  flush();
  return out;
}

// M86 round-3: direct `_entries` read for air-vnode's VStyleDeclaration.
// Its cssText getter serializes exactly the stored longhand triples
// `[camelName, value, priority]`, and collectInlineDecls used to pay that
// serialization plus a full parseStyleDecls re-parse (xmlSafeText +
// comment strip + chunk scan) for every element. The triples are only
// trusted when the object corroborates the VStyleDeclaration shape
// (length/item/getPropertyValue/cssText presence) AND every entry is a
// clean triple whose value survives the cssText round trip byte-for-byte
// (trimmed, no `;`, comment, quote, escape or trailing `!important` that
// parseStyleDecls would split or strip, prop name in the sanitizer's
// domain, priority only '' or 'important', no cssFloat/lowercase-vendor
// prop names the cssText channel normalizes differently, and no
// background longhand set that serializeEntries would fold into the
// `background` shorthand). Any deviation returns null and the caller keeps
// the pre-existing cssText/plain-object channels verbatim.
export const BACKGROUND_SYNTH_NAMES = Object.freeze([
  'backgroundImage', 'backgroundPositionX', 'backgroundPositionY', 'backgroundSize',
  'backgroundRepeat', 'backgroundAttachment', 'backgroundOrigin', 'backgroundClip',
  'backgroundColor',
]);
// A lowercase vendor-prefixed camel name is normalized to a leading `-` by
// air-vnode's styleNameToKebab but not by normalizeStyleProp, so the cssText
// round trip would produce a different prop name.
export const LOWER_VENDOR_STYLE_RE = /^(?:webkit|moz|ms|o)[A-Z]/;

// air-vnode's VStyleDeclaration.cssText (serializeEntries) synthesizes one
// `background: …` declaration when all nine background longhands are
// present at the same priority, instead of the nine longhands the entries
// list holds. When that synthesis fires, reading `_entries` directly would
// emit longhands where the cssText channel emits the shorthand, so the
// fast path is rejected and the caller pays the cssText/parse round trip.
export function backgroundShorthandWouldSynth(entries) {
  let prio = null;
  for (let ni = 0; ni < BACKGROUND_SYNTH_NAMES.length; ni += 1) {
    const name = BACKGROUND_SYNTH_NAMES[ni];
    let hit = null;
    for (let ei = 0; ei < entries.length; ei += 1) {
      if (entries[ei][0] === name) { hit = entries[ei]; break; }
    }
    if (!hit) return false;
    const p = hit[2] || '';
    if (prio === null) prio = p;
    else if (p !== prio) return false;
  }
  return true;
}

export function entriesStyleDecls(style) {
  try {
    const entries = style ? style._entries : null;
    if (!Array.isArray(entries)) return null;
    if (style.length !== entries.length) return null;
    if (typeof style.getPropertyValue !== 'function') return null;
    if (typeof style.item !== 'function') return null;
    if (!('cssText' in style)) return null;
    const out = [];
    for (let ei = 0; ei < entries.length; ei += 1) {
      const e = entries[ei];
      if (!Array.isArray(e) || e.length < 3
        || typeof e[0] !== 'string' || typeof e[1] !== 'string' || typeof e[2] !== 'string') {
        return null;
      }
      if (e[0] === 'cssText' || e[0] === 'length') return null;
      // cssText maps cssFloat and lowercase vendor camels differently from
      // normalizeStyleProp; keep those shapes on the cssText channel.
      if (e[0] === 'cssFloat' || LOWER_VENDOR_STYLE_RE.test(e[0])) return null;
      // cssText only ever suffixes a truthy priority as ` !important`.
      if (e[2] !== '' && e[2] !== 'important') return null;
      const value = e[1];
      if (!value || value !== value.trim() || value.includes(';')) return null;
      // parseStyleDecls strips CSS comments, parses quotes/escapes while
      // splitting and splits a trailing `!important` into the priority
      // flag; any of those would change the declaration vs. the raw entry.
      if (value.includes('/*') || value.includes('*/')) return null;
      if (value.includes('"') || value.includes("'") || value.includes('\\')) return null;
      if (/\s*!\s*important\s*$/i.test(value)) return null;
      const prop = normalizeStyleProp(e[0]);
      if (!CSS_PROP_NAME_RE.test(prop.toLowerCase())) return null;
      out.push({ prop, value, important: e[2] === 'important' });
    }
    if (backgroundShorthandWouldSynth(entries)) return null;
    return out;
  } catch (err) {
    throw svgQueryFailClosed('SVG_QUERY_STYLE_READ_FAILED', 'entriesStyleDecls: style read failed', err);
  }
}

export function plainStyleObjectDecls(style) {
  try {
    const fast = entriesStyleDecls(style);
    if (fast !== null) return fast;
    const out = [];
    const keys = Object.keys(style);
    for (const key of keys) {
      if (key === 'cssText' || key === 'length') continue;
      const val = style[key];
      if (val === null || val === undefined || typeof val === 'function') continue;
      if (typeof val === 'object') {
        if (typeof val.value === 'string' && val.value) {
          out.push({ prop: normalizeStyleProp(key), value: val.value, important: val.important === true });
        }
        continue;
      }
      const value = String(val).trim();
      if (value) {
        out.push({ prop: normalizeStyleProp(key), value, important: false });
      }
    }
    return out;
  } catch (err) {
    throw svgQueryFailClosed('SVG_QUERY_STYLE_READ_FAILED', 'plainStyleObjectDecls: style read failed', err);
  }
}

export function collectInlineDecls(node) {
  try {
    const style = node ? node.style : undefined;
    if (typeof style === 'string' && style) return parseStyleDecls(style);
    if (style && typeof style === 'object') {
      // M86 round-3: a corroborated VStyleDeclaration `_entries` list is read
      // directly (see entriesStyleDecls); only shapes it rejects pay the
      // cssText serialize + re-parse. An empty fast-path result is final —
      // it must not fall through to the style-attribute channel, exactly
      // like a non-empty cssText result.
      const fast = entriesStyleDecls(style);
      if (fast !== null) return fast;
      const cssText = style.cssText;
      if (typeof cssText === 'string' && cssText) return parseStyleDecls(cssText);
      return plainStyleObjectDecls(style);
    }
    const getAttr = node ? node.getAttribute : null;
    if (typeof getAttr === 'function') {
      const v = getAttr.call(node, 'style');
      if (typeof v === 'string' && v) return parseStyleDecls(v);
    }
    const m = node && node._attrs instanceof Map
      ? node._attrs
      : (node && node.attributes instanceof Map ? node.attributes : null);
    const fromMap = m ? m.get('style') : undefined;
    if (typeof fromMap === 'string' && fromMap) return parseStyleDecls(fromMap);
    return [];
  } catch (err) {
    throw svgQueryFailClosed('SVG_QUERY_STYLE_READ_FAILED', 'collectInlineDecls: inline style read failed', err);
  }
}

export function sanitizeStyleDecls(decls) {
  const out = [];
  for (const d of decls) {
    if (!d || typeof d.prop !== 'string') continue;
    const prop = d.prop.toLowerCase();
    if (!CSS_PROP_NAME_RE.test(prop)) continue;
    if (prop === 'behavior' || prop === '-moz-binding' || prop === 'binding') continue;
    // M86 round-3 r1: the verbatim fast path is limited to non-paint props
    // and to values with no XML-invalid code unit (hasXmlInvalidChar covers
    // noncharacters and unpaired surrogates, which CSS_DECL_SAFE_NOSCAN_RE
    // does not exclude). Under those conditions sanitizeCssDeclarationValue
    // would apply xmlSafeText (a no-op), trim (a no-op) and then the same
    // token-free shortcut, returning the value verbatim.
    // Paint-server props always go through sanitizePaintServerValue: base
    // xmlSafeText-cleans the value (dropping noncharacters) before the
    // paint validation/recovery runs, so a detect-and-drop guard would
    // diverge from the clean-then-validate verdict. Values outside the fast
    // path (surrogate, control char, comment, escape, quote, url()/resource
    // token, `;{}`) still run the full fail-closed scans.
    const raw = d.value;
    let value = null;
    if (!isPaintServerProp(prop)
      && typeof raw === 'string' && raw && raw === raw.trim()
      && CSS_DECL_SAFE_NOSCAN_RE.test(raw) && !UNSAFE_ATTR_TOKEN_RE.test(raw)
      && !hasXmlInvalidChar(raw)) {
      value = raw;
    } else {
      value = isPaintServerProp(prop)
        ? sanitizePaintServerValue(d.value, sanitizeCssDeclarationValue)
        : sanitizeCssDeclarationValue(d.value);
    }
    if (value === null) continue;
    out.push({ prop: d.prop, value, important: d.important === true });
  }
  return out;
}

export function formatDecls(decls) {
  return decls
    .map((d) => `${d.prop}: ${d.value}${d.important ? ' !important' : ''}`)
    .join('; ');
}

// M22 hot-path: index the sanitized inline declarations once per element.
// serializeElement probes the same props (opacity, display, fold set,
// paint/alpha state) up to a dozen times, and each probe used to rescan the
// array with a fresh toLowerCase per entry. The index keeps the exact
// winners (last wins at equal importance, !important wins overall) and the
// last value per prop, keyed by already-lowercased prop.
export function buildDeclIndex(decls) {
  const winners = new Map();
  const lastValue = new Map();
  for (const d of decls || []) {
    if (!d || typeof d.prop !== 'string') continue;
    const lower = d.prop.toLowerCase();
    lastValue.set(lower, d.value);
    const best = winners.get(lower);
    if (!best) {
      winners.set(lower, d);
    } else if (d.important && !best.important) {
      winners.set(lower, d);
    } else if (d.important === best.important) {
      winners.set(lower, d);
    }
  }
  return { winners, lastValue, hasCustom: [...lastValue.keys()].some((k) => k.startsWith('--')) };
}

export function winnerOf(index, propLower) {
  return index && index.winners ? (index.winners.get(propLower) || null) : null;
}

export function lastValueOf(index, propLower) {
  return index && index.lastValue && index.lastValue.has(propLower)
    ? index.lastValue.get(propLower)
    : null;
}

export function winningInlineDecl(decls, propLower) {
  let best = null;
  for (const d of decls) {
    if (!d || typeof d.prop !== 'string') continue;
    if (d.prop.toLowerCase() !== propLower) continue;
    if (!best) {
      best = d;
    } else if (d.important && !best.important) {
      best = d;
    } else if (d.important === best.important) {
      best = d;
    }
  }
  return best;
}

export function parseOpacityValue(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? clamp01(v) : null;
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (s.endsWith('%')) {
    const n = parseFloat(s.slice(0, -1));
    return Number.isFinite(n) ? clamp01(n / 100) : null;
  }
  const n = Number(s);
  return Number.isFinite(n) ? clamp01(n) : null;
}

// M492 (S6-5d): StyleRecord v2 (128-word rows from the kernel-style resolver
// `resolveNode` / `resolvePseudo` / `getStyleRecordV2`) is the only record
// shape read here. The v1 80-word slot readers were deleted: a v1 record has
// no v2 row, so every record reader below yields its documented non-v1
// default (null / black) instead of reading v1 slots. Accept every v2 row
// shape the contract emits (Uint32Array, ArrayBuffer, non-f32 views and
// `{ buffer, f32, u32 }` wrappers whose u32 holds >= 128 words).
// Cross-realm-safe ArrayBuffer / SharedArrayBuffer check: `instanceof` fails
// for buffers created in another realm (node:vm, wx mini-game realm), so the
// tag plus the intrinsic `byteLength` brand getter are used instead. Typed
// array views and toStringTag-spoofed objects are rejected.
function isArrayBufferLike(value, requireNonEmpty = false) {
  if (!value || typeof value !== 'object' || ArrayBuffer.isView(value)) return false;
  if (Object.prototype.hasOwnProperty.call(value, Symbol.toStringTag)) return false;
  const tag = Object.prototype.toString.call(value);
  let proto = null;
  if (tag === '[object ArrayBuffer]') proto = ArrayBuffer.prototype;
  else if (tag === '[object SharedArrayBuffer]') {
    if (typeof SharedArrayBuffer === 'undefined') return false;
    proto = SharedArrayBuffer.prototype;
  } else return false;
  const desc = Object.getOwnPropertyDescriptor(proto, 'byteLength');
  if (!desc || typeof desc.get !== 'function') return false;
  let length;
  try {
    length = desc.get.call(value);
  } catch (err) {
    throw svgQueryFailClosed('SVG_QUERY_BUFFER_BRAND_INVALID', 'isArrayBufferLike: buffer brand check failed', err);
  }
  if (typeof length !== 'number' || !Number.isFinite(length)) return false;
  return requireNonEmpty ? length > 0 : length >= 0;
}

const TYPED_ARRAY_TAG_GETTER = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint32Array.prototype),
  Symbol.toStringTag,
).get;

function isUint32ArrayLike(value) {
  return ArrayBuffer.isView(value) && TYPED_ARRAY_TAG_GETTER.call(value) === 'Uint32Array';
}

function isFloat32ArrayLike(value) {
  return ArrayBuffer.isView(value) && TYPED_ARRAY_TAG_GETTER.call(value) === 'Float32Array';
}

function styleRecordV2WordsOf(value) {
  if (!value || typeof value !== 'object') return null;
  try {
    if (isUint32ArrayLike(value)) {
      return value.length >= STYLE_RECORD_V2_STRIDE_WORDS
        ? value.subarray(0, STYLE_RECORD_V2_STRIDE_WORDS)
        : null;
    }
    const u32 = value.u32;
    if (u32 && typeof u32.length === 'number') {
      return u32.length >= STYLE_RECORD_V2_STRIDE_WORDS ? u32 : null;
    }
    if (isArrayBufferLike(value)) {
      return value.byteLength >= STYLE_RECORD_V2_STRIDE_WORDS * 4
        ? new Uint32Array(value, 0, STYLE_RECORD_V2_STRIDE_WORDS)
        : null;
    }
    if (ArrayBuffer.isView(value) && !isFloat32ArrayLike(value)) {
      return value.byteLength >= STYLE_RECORD_V2_STRIDE_WORDS * 4
        ? new Uint32Array(value.buffer, value.byteOffset, STYLE_RECORD_V2_STRIDE_WORDS)
        : null;
    }
  } catch (err) {
    throw svgQueryFailClosed('SVG_QUERY_RECORD_READ_FAILED', 'styleRecordV2WordsOf: record read failed', err);
  }
  return null;
}

const V2_F32_SCRATCH = new Float32Array(1);
const V2_U32_SCRATCH = new Uint32Array(V2_F32_SCRATCH.buffer);
function readV2F32Word(words, index) {
  V2_U32_SCRATCH[0] = words[index] >>> 0;
  const value = V2_F32_SCRATCH[0];
  return Number.isFinite(value) ? (value === 0 ? 0 : value) : NaN;
}

export function isStyleRecordV2(v) {
  return styleRecordV2WordsOf(v) !== null;
}

export function isStyleRecord(v) {
  if (!v || typeof v !== 'object') return false;
  if (styleRecordV2WordsOf(v) !== null) return false;
  return isArrayBufferLike(v.buffer)
    && Boolean(v.f32) && Boolean(v.u32);
}

// M492 (S6-5d): true only for a StyleRecord value — a 128-word v2 row or a
// legacy 80-word v1 record (wrapper `{buffer,f32,u32}`, ArrayBuffer or typed
// array). Plain objects, Maps and arrays are resolved-style values and must
// pass straight to normalizeResolved / normalizeResolvedPlain like before.
function isStyleRecordValue(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (raw instanceof Map || Array.isArray(raw)) return false;
  if (styleRecordV2WordsOf(raw) !== null) return true;
  if (isArrayBufferLike(raw) || ArrayBuffer.isView(raw)) return true;
  return isArrayBufferLike(raw.buffer) && Boolean(raw.f32) && Boolean(raw.u32);
}

// M492: resolve the StyleRecord v2 row for a node from any resolver shape.
// `raw` is a StyleRecord value returned by resolveNode() (a v2 row or a
// legacy v1 80-word record). A v1 record is never read: the row comes from
// `resolver.getStyleRecordV2(node)` or the resolver cache entry's
// `styleRecordV2` when present; otherwise null (documented non-v1 default).
function styleRecordV2RowFromResolver(resolver, node, raw) {
  if (styleRecordV2WordsOf(raw) !== null) return raw;
  if (resolver && typeof resolver === 'object' && typeof resolver.getStyleRecordV2 === 'function') {
    try {
      const row = resolver.getStyleRecordV2(node);
      if (styleRecordV2WordsOf(row) !== null) return row;
    } catch (err) {
      throw svgQueryFailClosed('SVG_QUERY_RESOLVER_FAILED', 'getStyleRecordV2 failed', err);
    }
  }
  const entry = readResolverEntry(resolver, node);
  if (entry && styleRecordV2WordsOf(entry.styleRecordV2) !== null) return entry.styleRecordV2;
  return null;
}

// M492: v2-only record color formatter. A non-v2 input (including a legacy
// 80-word v1 record) yields the documented CSS initial black `rgb(0, 0, 0)`.
export function formatRecordColor(rec) {
  const words = styleRecordV2WordsOf(rec);
  if (!words) return 'rgb(0, 0, 0)';
  const chan = (word) => {
    const v = readV2F32Word(words, word);
    return Number.isFinite(v) ? Math.round(clamp01(v) * 255) : 0;
  };
  const r = chan(STYLE_V2_PAINT_WORD.COLOR_R);
  const g = chan(STYLE_V2_PAINT_WORD.COLOR_G);
  const b = chan(STYLE_V2_PAINT_WORD.COLOR_B);
  let a = readV2F32Word(words, STYLE_V2_PAINT_WORD.COLOR_A);
  a = Number.isFinite(a) ? clamp01(a) : 1;
  if (a >= 0.9995) return `rgb(${r}, ${g}, ${b})`;
  return `rgba(${r}, ${g}, ${b}, ${fmtNum(a)})`;
}

// M241: StyleRecord v2 word decoders lifted into resolved presentation
// values. Only kernel-emitted fields are decoded: display word 1
// (STYLE_V2_ENUM.display), visibility paint word 87 (style-contract
// VISIBILITY codes), pointer-events word 88 (POINTER_EVENTS codes),
// font-size words 75/76 (px scalar), letter-spacing paint word 105 (px),
// font-weight paint word 106, plus the rev2 word-126 packed flags
// (mix-blend-mode bits 0..4, text-decoration bits 7..8). Default/initial
// values yield no presentation value so the standalone viewer's own
// initial value already matches.
// Keyword tables are derived from the style-contract / style-record-v2 enums
// so the decoder can never drift from the kernel's wire codes.
function maxEnumCode(table) {
  let max = 0;
  for (const key of Object.keys(table)) {
    const value = table[key];
    if (Number.isInteger(value) && value > max) max = value;
  }
  return max;
}
function keywordByCodeTable(table, max) {
  const out = new Array(max + 1).fill('');
  for (const key of Object.keys(table)) {
    const code = table[key];
    if (Number.isInteger(code) && code >= 0 && code <= max) out[code] = key.toLowerCase();
  }
  return Object.freeze(out);
}
const V2_DISPLAY_KEYWORD_BY_CODE = keywordByCodeTable(
  STYLE_V2_ENUM.display, maxEnumCode(STYLE_V2_ENUM.display),
);
const V2_VISIBILITY_KEYWORD_BY_CODE = keywordByCodeTable(
  VISIBILITY, maxEnumCode(VISIBILITY),
);
const V2_POINTER_EVENTS_KEYWORD_BY_CODE = keywordByCodeTable(
  POINTER_EVENTS, maxEnumCode(POINTER_EVENTS),
);
const V2_BLEND_KEYWORD_BY_CODE = keywordByCodeTable(
  STYLE_V2_REV2_BLEND, maxEnumCode(STYLE_V2_REV2_BLEND),
);
const V2_FONT_STYLE_KEYWORD_BY_CODE = Object.freeze({
  [SIDE_V2_FONT_STYLE.normal]: 'normal',
  [SIDE_V2_FONT_STYLE.italic]: 'italic',
  [SIDE_V2_FONT_STYLE.oblique]: 'oblique',
});
const V2_FONT_VARIANT_NUMERIC_BITS = Object.freeze([
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.liningNums, 'lining-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.oldstyleNums, 'oldstyle-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.proportionalNums, 'proportional-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.tabularNums, 'tabular-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.diagonalFractions, 'diagonal-fractions'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.stackedFractions, 'stacked-fractions'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.ordinal, 'ordinal'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.slashedZero, 'slashed-zero'],
]);
const V2_FONT_SIZE_DEFAULT_PX = 16;
const V2_FONT_WEIGHT_DEFAULT = 400;

// Shared with serialize.mjs through the global symbol registry: svg-query's
// export surface is pinned by the M583 leaf-import contract, so the carrier
// flag travels on the resolved object without adding an export.
const RECORD_VISIBILITY = Symbol.for('airSvgRecordVisibility');

function v2DisplayKeywordOf(words) {
  const code = words[STYLE_V2_WORD.DISPLAY] >>> 0;
  return code < V2_DISPLAY_KEYWORD_BY_CODE.length ? V2_DISPLAY_KEYWORD_BY_CODE[code] : '';
}

function v2VisibilityKeywordOf(words) {
  const code = words[STYLE_V2_PAINT_WORD.VISIBILITY] >>> 0;
  return code < V2_VISIBILITY_KEYWORD_BY_CODE.length ? V2_VISIBILITY_KEYWORD_BY_CODE[code] : '';
}

function v2PointerEventsKeywordOf(words) {
  const code = words[STYLE_V2_PAINT_WORD.POINTER_EVENTS] >>> 0;
  return code < V2_POINTER_EVENTS_KEYWORD_BY_CODE.length ? V2_POINTER_EVENTS_KEYWORD_BY_CODE[code] : '';
}

function v2FontSizePxOf(words) {
  if ((words[STYLE_V2_WORD.FONT_SIZE_KIND] >>> 0) !== STYLE_V2_KIND.scalar.value) return null;
  const value = readV2F32Word(words, STYLE_V2_WORD.FONT_SIZE_VALUE);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function v2TextDecorationOf(words) {
  const flags = words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] >>> 0;
  const bits = (flags >>> STYLE_V2_REV2_FLAG.TEXT_DECORATION_SHIFT) & STYLE_V2_REV2_FLAG.TEXT_DECORATION_MASK;
  if (bits === 0) return '';
  const out = [];
  if ((bits & 1) !== 0) out.push('underline');
  if ((bits & 2) !== 0) out.push('line-through');
  return out.join(' ');
}

function v2MixBlendModeOf(words) {
  const flags = words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] >>> 0;
  const code = (flags >>> STYLE_V2_REV2_FLAG.MIX_BLEND_SHIFT) & STYLE_V2_REV2_FLAG.MIX_BLEND_MASK;
  if (code === 0 || code >= V2_BLEND_KEYWORD_BY_CODE.length) return '';
  return V2_BLEND_KEYWORD_BY_CODE[code];
}

// M241: the kernel row carries the element's *computed* (possibly inherited)
// values. The lifted inheritable set must never clobber an authored
// presentation attribute, which outranks an inherited value in the true
// cascade; resolveStyleFor classifies these against the parent's resolved
// row (equal value -> inherited) and records the inherited-only props so the
// serializer skips them over authored attributes.
const V2_LIFTED_INHERITED_PROPS = Object.freeze([
  'visibility', 'pointer-events', 'font-size', 'letter-spacing', 'font-weight',
  'font-family', 'font-style', 'font-variant-numeric',
]);

// Shared with serialize.mjs through the global symbol registry: svg-query's
// export surface is pinned by the M583 leaf-import contract.
const RECORD_INHERITED_ONLY = Symbol.for('airSvgRecordInheritedOnly');
const RECORD_VISIBILITY_DIRECT = Symbol.for('airSvgRecordVisibilityDirect');

function liftV2RecordWords(words, out) {
  if (v2DisplayKeywordOf(words) === 'none') out.display = 'none';
  const visibility = v2VisibilityKeywordOf(words);
  if (visibility === 'hidden' || visibility === 'collapse') out.visibility = visibility;
  out[RECORD_VISIBILITY] = visibility;
  const pointerEvents = v2PointerEventsKeywordOf(words);
  if (pointerEvents === 'none') out['pointer-events'] = 'none';
  const fontSize = v2FontSizePxOf(words);
  if (fontSize !== null && Math.abs(fontSize - V2_FONT_SIZE_DEFAULT_PX) > 1e-6) {
    out['font-size'] = `${fmtNum(fontSize)}px`;
  }
  const letterSpacing = readV2F32Word(words, STYLE_V2_PAINT_WORD.LETTER_SPACING);
  if (Number.isFinite(letterSpacing) && letterSpacing !== 0) {
    out['letter-spacing'] = `${fmtNum(letterSpacing)}px`;
  }
  const fontWeight = readV2F32Word(words, STYLE_V2_PAINT_WORD.FONT_WEIGHT);
  if (Number.isFinite(fontWeight) && fontWeight !== V2_FONT_WEIGHT_DEFAULT) {
    out['font-weight'] = fmtNum(fontWeight);
  }
  const textDecoration = v2TextDecorationOf(words);
  if (textDecoration !== '') out['text-decoration'] = textDecoration;
  const mixBlendMode = v2MixBlendModeOf(words);
  if (mixBlendMode !== '') out['mix-blend-mode'] = mixBlendMode;
}

// M241: side-record fields the v2 row addresses through its textExtras ref
// word (117). Only values actually interned by the kernel are read: the
// font-family string pool entry, the font-style enum code and the
// font-variant-numeric bit mask. Returns null when the row has no textExtras
// entry or the tables container lacks the referenced row.
function v2SideRecordFieldsOf(words, tables) {
  if (!words || !tables || typeof tables !== 'object') return null;
  const extrasId = words[SIDE_TABLE_REF_WORD.textExtras] >>> 0;
  if (extrasId === 0) return null;
  const extrasRows = tables.textExtras;
  if (!Array.isArray(extrasRows)) return null;
  const extras = extrasRows[extrasId - 1];
  if (!extras || typeof extras !== 'object') return null;
  const out = {};
  const familyId = extras.fontFamilyId;
  if (Number.isInteger(familyId) && familyId > 0) {
    const pool = tables.fontFamilies;
    if (Array.isArray(pool)) {
      const family = pool[familyId - 1];
      if (typeof family === 'string' && family !== '') out['font-family'] = family;
    }
  }
  const fontStyle = V2_FONT_STYLE_KEYWORD_BY_CODE[extras.fontStyle >>> 0];
  if (fontStyle === 'italic' || fontStyle === 'oblique') out['font-style'] = fontStyle;
  const numericMask = extras.fontVariantNumericMask >>> 0;
  if ((numericMask & ~SIDE_V2_FONT_VARIANT_NUMERIC_BITS.normal) !== 0) {
    const keywords = [];
    for (const [bit, keyword] of V2_FONT_VARIANT_NUMERIC_BITS) {
      if ((numericMask & bit) !== 0) keywords.push(keyword);
    }
    if (keywords.length > 0) out['font-variant-numeric'] = keywords.join(' ');
  }
  return Object.keys(out).length > 0 ? out : null;
}

// M241: lift a v2 row's inheritable + non-inheritable presentation fields
// (words plus the textExtras side record) into a plain object. Used for both
// the element row and its parent's row so inherited-only values can be told
// apart from direct declarations (the kernel never reads SVG presentation
// attributes, so a child's computed value equals its parent's whenever no
// rule targets the child itself).
function v2LiftedFieldsOf(row, sideTables) {
  const words = styleRecordV2WordsOf(row);
  if (words === null) return null;
  const fields = {};
  liftV2RecordWords(words, fields);
  if (sideTables !== null && sideTables !== undefined) {
    const side = v2SideRecordFieldsOf(words, sideTables);
    if (side !== null) Object.assign(fields, side);
  }
  return fields;
}

// ES2018-safe Map -> plain object copy (M466).
function mapToPlainObject(map) {
  const out = {};
  map.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

export const CUSTOM_PROP_NAME_RE = /^--[A-Za-z0-9_-]+$/;

// M742: substitute `var(--name[, fallback])` tokens whose name is defined
// in a custom-property scope collected from inline styles (ancestors and
// the element itself) and, when a StyleResolver entry is present, its
// `rawCustom` map. Undefined names, cycles, malformed tokens and over-deep
// chains keep the authored `var(...)` slice verbatim (the pre-existing
// P2-2 contract), with one refinement (M742-r2 P2-2): a nested-var
// fallback that itself resolves (`var(--missing, var(--paper))` with
// `--paper` in scope) substitutes, because a standalone rasterizer
// drops the whole token; literal fallbacks keep the authored token
// (bakeCurrentColor still bakes a `currentColor` fallback). This turns
// fruit-ninja HUD icons (`color: var(--paper)` + `stroke="currentColor"`)
// and clash-royale gradient stops carrying `var()`/currentColor into
// concrete paints whenever a resolver or inline scope defines the name,
// instead of baking `currentColor` to an unresolvable `var(--paper)`.
export function resolveVarTokens(value, scope, depth = 0, active = new Set(), useFallback = false) {
  if (activeSvgQueryKernel !== null && depth === 0 && active.size === 0) {
    return activeSvgQueryKernel.resolveVarTokens(String(value ?? ''), scope, useFallback);
  }
  const s = String(value ?? '');
  if (!/var\(/i.test(s)) return s;
  if (depth > 16) return s;
  let out = '';
  let i = 0;
  while (i < s.length) {
    const idx = s.toLowerCase().indexOf('var(', i);
    if (idx < 0) {
      out += s.slice(i);
      break;
    }
    const prev = idx > 0 ? s[idx - 1] : '';
    if (isCssIdentChar(prev)) {
      out += s.slice(i, idx + 4);
      i = idx + 4;
      continue;
    }
    const open = idx + 3;
    const close = findMatchingParen(s, open);
    if (close < 0) {
      out += s.slice(i);
      break;
    }
    const inner = s.slice(open + 1, close);
    const comma = indexOfTopLevelComma(inner);
    const name = (comma < 0 ? inner : inner.slice(0, comma)).trim();
    if (!CUSTOM_PROP_NAME_RE.test(name)) {
      out += s.slice(i, close + 1);
      i = close + 1;
      continue;
    }
    let raw = scope && typeof scope.get === 'function' ? scope.get(name) : undefined;
    if (raw === undefined && scope && typeof scope === 'object' && !(scope instanceof Map)) {
      raw = scope[name];
    }
    out += s.slice(i, idx);
    if (raw === undefined || raw === null || active.has(name)) {
      // Undefined or cyclic: preserve the authored token (fallback and
      // all) so downstream sanitizers/bakes see the pre-M742 value,
      // unless the strict option-color path (`useFallback`) applies plain
      // CSS fallback semantics, or — M742-r2 P2-2 — the fallback is a
      // nested var() chain that itself resolves, which a standalone
      // rasterizer would otherwise drop with the whole token.
      if (comma >= 0 && !active.has(name)
        && (useFallback || fallbackResolvesConcretely(inner.slice(comma + 1), scope, depth, active))) {
        out += resolveVarTokens(
          inner.slice(comma + 1).trim(), scope, depth + 1, active, useFallback,
        );
      } else {
        out += s.slice(idx, close + 1);
      }
    } else {
      active.add(name);
      const sub = resolveVarTokens(
        String(raw).trim(), scope, depth + 1, active, useFallback,
      );
      active.delete(name);
      out += sub;
    }
    i = close + 1;
  }
  return out;
}

// M742-r2 P2-2: true when `fallback` is itself a var() chain that
// resolves (within the same depth budget as resolveVarTokens) to
// var-free text, so the non-strict path may substitute it — e.g.
// `var(--missing, var(--paper))` with `--paper` in scope. Literal
// fallbacks (`var(--x, #123456)`, `var(--x, currentColor)`,
// `var(--x, url(#g))`) deliberately keep the authored token: that is
// the pre-existing P2-2 preservation contract (bakeCurrentColor still
// bakes a currentColor fallback in place), and the round-1 review
// pinned it. Only a nested var() gives the downstream bakes nothing
// to work with, so only that shape is rescued here.
export function fallbackResolvesConcretely(fallback, scope, depth, active) {
  if (depth > 15) return false;
  const raw = String(fallback ?? '').trim();
  if (!/var\(/i.test(raw)) return false;
  const resolved = resolveVarTokens(raw, scope, depth + 1, active);
  return typeof resolved === 'string' && resolved.trim() !== ''
    && !/var\(/i.test(resolved);
}

export function customScopeFor(node, resolverEntry) {
  const entries = [];
  const collectFrom = (el) => {
    const decls = collectInlineDecls(el);
    for (const d of decls) {
      if (d && typeof d.prop === 'string' && d.prop.startsWith('--')) {
        entries.push([d.prop, d.value]);
      }
    }
  };
  // Resolution order mirrors the cascade for inherited custom properties:
  // ancestors first, the element itself last (its own declarations win).
  // The resolver entry's rawCustom already reflects the fully cascaded
  // value for this element when a StyleResolver is in play; inline-style
  // declarations above override it for plain-object/no-resolver paths.
  const ancestors = [];
  const seen = new Set();
  const parentOf = (n) => {
    try {
      return n && typeof n === 'object' ? n.parentNode : null;
    } catch (err) {
      throw svgQueryFailClosed('SVG_QUERY_PARENT_READ_FAILED', 'customScopeFor: parentNode read failed', err);
    }
  };
  let cur = parentOf(node);
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    ancestors.push(cur);
    cur = parentOf(cur);
  }
  for (let i = ancestors.length - 1; i >= 0; i -= 1) collectFrom(ancestors[i]);
  if (resolverEntry && resolverEntry.rawCustom instanceof Map) {
    for (const [k, v] of resolverEntry.rawCustom) entries.push([String(k), String(v ?? '')]);
  }
  collectFrom(node);
  if (activeSvgQueryKernel !== null) {
    return activeSvgQueryKernel.customScope(entries, null, false);
  }
  const scope = new Map();
  for (const [k, v] of entries) scope.set(k, v);
  return scope;
}

export function resolvedCustomScopeFor(node, resolveStyle) {
  if (resolveStyle === null || resolveStyle === undefined) return null;
  if (typeof resolveStyle === 'object' && typeof resolveStyle.resolveNode === 'function') {
    const entry = readResolverEntry(resolveStyle, node);
    if (entry && entry.rawCustom instanceof Map) {
      return { entry, scope: customScopeFor(node, entry) };
    }
    // No cascaded entry (detached node / live bridge without an assembly
    // entry): fall through to the inline/ancestor scope so plain inline
    // `color: var(--x)` still resolves when --x is declared inline.
    return { entry: null, scope: customScopeFor(node, null) };
  }
  return { entry: null, scope: customScopeFor(node, null) };
}

export function normalizeResolved(raw) {
  if (raw === null || raw === undefined) return null;
  const v2Words = styleRecordV2WordsOf(raw);
  if (v2Words) {
    // M492 (S6-5d): v2 rows are the sole record source; a legacy 80-word v1
    // record falls through to the plain-object path below (no presentation
    // props -> null), never a v1 slot read.
    const out = { color: formatRecordColor(raw) };
    let op = 1;
    if ((v2Words[STYLE_V2_WORD.OPACITY_KIND] >>> 0) === STYLE_V2_KIND.scalar.value) {
      op = readV2F32Word(v2Words, STYLE_V2_WORD.OPACITY_VALUE);
    }
    out.opacity = fmtNum(clamp01(Number.isFinite(op) ? op : 1));
    liftV2RecordWords(v2Words, out);
    out[RECORD_NORMALIZED] = true;
    return out;
  }
  const source = raw instanceof Map ? mapToPlainObject(raw) : raw;
  if (!source || typeof source !== 'object') return null;
  const out = {};
  for (let pi = 0; pi < PRESENTATION_PLUS_EXTRA_PROPS.length; pi += 1) {
    const prop = PRESENTATION_PLUS_EXTRA_PROPS[pi];
    let v = source[prop];
    if (v === null || v === undefined) v = source[PRESENTATION_CAMEL_NAMES[pi]];
    if (v === null || v === undefined) continue;
    if (typeof v === 'number') {
      if (Number.isFinite(v)) out[prop] = String(v);
    } else if (typeof v === 'string') {
      const t = v.trim();
      if (t) out[prop] = t;
    }
  }
  // M742: custom properties carried on a plain-object resolveStyle value
  // (e.g. `{ '--paper': '#f3ead8', color: 'var(--paper)' }`) join the node's
  // var() scope so the bake below resolves instead of emitting var().
  const custom = {};
  for (const key of Object.keys(source)) {
    if (key.startsWith('--') && typeof source[key] === 'string') {
      custom[key] = source[key];
    }
  }
  if (Object.keys(custom).length > 0) out[CUSTOM_PROPS] = custom;
  return Object.keys(out).length > 0 ? out : null;
}

export const CUSTOM_PROPS = Symbol('airSvgCustomProps');

export function readResolverEntry(resolver, node) {
  if (!resolver || typeof resolver !== 'object') return null;
  try {
    const cache = resolver._cache;
    if (!(cache instanceof Map)) return null;
    const entry = cache.get(node);
    return entry && typeof entry === 'object' ? entry : null;
  } catch (err) {
    throw svgQueryFailClosed('SVG_QUERY_RESOLVER_FAILED', 'readResolverEntry: resolver cache read failed', err);
  }
}

export function normalizeCascadePropName(prop) {
  let p = String(prop ?? '').trim();
  if (!p) return '';
  if (p.startsWith('--')) return p;
  p = p.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`).toLowerCase();
  if (/^-(?:webkit|moz|ms)-/.test(p)) p = p.replace(/^-(webkit|moz|ms)-/, '');
  return p;
}

export function compareCascadeDecl(a, b) {
  if (a.important !== b.important) return a.important ? 1 : -1;
  if (a.inline !== b.inline) return a.inline ? 1 : -1;
  for (let i = 0; i < 3; i += 1) {
    const av = a.specificity[i] || 0;
    const bv = b.specificity[i] || 0;
    if (av !== bv) return av - bv;
  }
  if (a.order !== b.order) return a.order - b.order;
  return a.index - b.index;
}

export function collectResolverCandidates(resolver, node, knownInlineDecls) {
  const candidates = [];
  let rules;
  try {
    rules = resolver._rules;
  } catch (err) {
    throw svgQueryFailClosed('SVG_QUERY_RESOLVER_FAILED', 'collectResolverCandidates: _rules read failed', err);
  }
  if (Array.isArray(rules)) {
    for (const rule of rules) {
      if (!rule || typeof rule !== 'object' || !rule.ast) continue;
      const mediaOk = matchesMedia(rule.media, DEFAULT_RESOLVER_VIEWPORT);
      if (!mediaOk) continue;
      const match = matchSelector(rule.ast, node, null);
      if (!match || !match.matched) continue;
      const specificity = Array.isArray(match.specificity) ? match.specificity : [0, 0, 0];
      const decls = Array.isArray(rule.declarations) ? rule.declarations : [];
      for (let j = 0; j < decls.length; j += 1) {
        const d = decls[j];
        if (!d || typeof d.prop !== 'string') continue;
        const prop = normalizeCascadePropName(d.prop);
        if (!prop) continue;
        candidates.push({
          prop,
          value: d.value,
          important: d.important === true,
          inline: false,
          specificity,
          order: typeof rule.order === 'number' ? rule.order : 0,
          index: j,
        });
      }
    }
  }
  // M54 round-2: when the caller supplies the element's inline decls
  // (serializeElement does — it already collected them for its index),
  // reuse them instead of re-collecting/re-parsing the style here.
  const inlineDecls = Array.isArray(knownInlineDecls) ? knownInlineDecls : collectInlineDecls(node);
  for (let i = 0; i < inlineDecls.length; i += 1) {
    const d = inlineDecls[i];
    if (!d || typeof d.prop !== 'string') continue;
    const prop = normalizeCascadePropName(d.prop);
    if (!prop) continue;
    candidates.push({
      prop,
      value: d.value,
      important: d.important === true,
      inline: true,
      specificity: [0, 0, 0],
      order: 0,
      index: i,
    });
  }
  return candidates;
}

export function formatInheritedResetValue(prop, raw) {
  if (raw === null || raw === undefined || !String(raw).trim()) return null;
  if (OPACITY_PROPS.has(prop)) {
    const n = parseOpacityValue(raw);
    return n === null ? null : fmtNum(n);
  }
  return sanitizeResolvedPresentationValue(prop, raw);
}

export function resolveInheritedResetValue(resolver, node, prop) {
  const seen = new Set();
  const parentOf = (n) => {
    try {
      return n && typeof n === 'object' ? n.parentNode : null;
    } catch (err) {
      throw svgQueryFailClosed('SVG_QUERY_PARENT_READ_FAILED', 'resolveInheritedResetValue: parentNode read failed', err);
    }
  };
  let cur = parentOf(node);
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    if (cur.nodeType === 1) {
      const entry = readResolverEntry(resolver, cur);
      if (entry && entry.effective instanceof Map && entry.effective.has(prop)) {
        const v = formatInheritedResetValue(prop, entry.effective.get(prop));
        if (v !== null) return v;
      }
      const inlineWinner = winningInlineDecl(sanitizeStyleDecls(collectInlineDecls(cur)), prop);
      if (inlineWinner) {
        const v = formatInheritedResetValue(prop, inlineWinner.value);
        if (v !== null) return v;
      }
      const attrValue = nodeAttrValue(cur, prop);
      if (attrValue !== null) {
        const v = formatInheritedResetValue(prop, attrValue);
        if (v !== null) return v;
      }
    }
    if (RESET_NON_INHERITED_PROPS.has(prop)) break;
    cur = parentOf(cur);
  }
  return CSS_INITIAL_VALUES[prop];
}

export function computeResolverResets(resolver, node, entry, candidates) {
  if (!entry || !(entry.effective instanceof Map)) return null;
  if (candidates === null) return null;
  const effective = entry.effective;
  const pending = RESET_CAPABLE_PROPS.filter((prop) => !effective.has(prop));
  if (pending.length === 0) return null;
  const wanted = new Set(pending);
  const winners = new Map();
  for (const candidate of candidates) {
    if (!wanted.has(candidate.prop)) continue;
    const current = winners.get(candidate.prop);
    if (!current || compareCascadeDecl(candidate, current) >= 0) {
      winners.set(candidate.prop, candidate);
    }
  }
  const resets = {};
  for (const [prop, winner] of winners) {
    const raw = String(winner.value ?? '').trim().toLowerCase();
    const wideReset = raw === 'unset' || raw === 'revert' || raw === 'revert-layer';
    if (raw === 'inherit' || (wideReset && !RESET_NON_INHERITED_PROPS.has(prop))) {
      resets[prop] = resolveInheritedResetValue(resolver, node, prop);
    } else if (raw === 'initial' || wideReset || raw.startsWith('var(')) {
      resets[prop] = CSS_INITIAL_VALUES[prop];
    }
  }
  return Object.keys(resets).length > 0 ? resets : null;
}

// M720: which bake props have a winning *direct* declaration (rule or
// inline) on this element, reusing the reset candidate walk. Returns null
// when the walk cannot run; callers then keep the pre-M720 behavior.
export function computeResolverDirectCascades(entry, candidates) {
  if (!entry || !(entry.effective instanceof Map)) return null;
  const direct = new Set();
  for (const candidate of candidates || []) {
    // M54 round-2: PRESENTATION_PLUS_EXTRA_PROPS membership was previously
    // a fresh `new Set([...])` per element; the frozen list is the set.
    if (PRESENTATION_PLUS_EXTRA_PROPS.includes(candidate.prop)) direct.add(candidate.prop);
  }
  return direct;
}

export function readResolverCascaded(entry) {
  if (!entry || !(entry.effective instanceof Map)) return null;
  const out = {};
  for (const prop of PRESENTATION_PLUS_EXTRA_PROPS) {
    if (prop === 'color' || prop === 'opacity') continue;
    if (!entry.effective.has(prop)) continue;
    const v = entry.effective.get(prop);
    if (v === null || v === undefined) continue;
    if (typeof v === 'number') {
      if (Number.isFinite(v)) out[prop] = String(v);
    } else if (typeof v === 'string') {
      const t = v.trim();
      if (t) out[prop] = t;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function resolveStyleFor(node, resolveStyle, knownInlineDecls) {
  if (resolveStyle === null || resolveStyle === undefined) return null;
  if (typeof resolveStyle === 'function') {
    try {
      return normalizeResolved(resolveStyle(node));
    } catch (err) {
      throw svgQueryFailClosed('SVG_QUERY_RESOLVER_FAILED', 'resolveStyle callback failed', err);
    }
  }
  if (typeof resolveStyle.resolveNode === 'function') {
    let raw;
    try {
      raw = resolveStyle.resolveNode(node);
    } catch (err) {
      throw svgQueryFailClosed('SVG_QUERY_RESOLVER_FAILED', 'resolveNode failed', err);
    }
    // M492 (S6-5d): a StyleRecord return reads the resolver's v2 row
    // (returned v2 row, else getStyleRecordV2 / cache entry styleRecordV2).
    // A legacy v1 80-word record is never slot-read: no v2 row -> null base
    // and the entry's effective map wins. Plain-object and Map returns are
    // resolved-style values and normalize directly, exactly as before.
    const baseInput = isStyleRecordValue(raw)
      ? styleRecordV2RowFromResolver(resolveStyle, node, raw)
      : raw;
    const base = normalizeResolved(baseInput);
    // M241: the v2 row's textExtras side record (word 117) carries the
    // interned font-family string, font-style code and font-variant-numeric
    // bit mask. Read them only when the resolver exposes the kernel side
    // tables; a resolver without them (plain Map/function) contributes none.
    if (base && base[RECORD_NORMALIZED]) {
      let sideTables = null;
      if (typeof resolveStyle.getStyleRecordV2SideTables === 'function') {
        try {
          sideTables = resolveStyle.getStyleRecordV2SideTables();
        } catch (err) {
          throw svgQueryFailClosed('SVG_QUERY_RESOLVER_FAILED', 'getStyleRecordV2SideTables failed', err);
        }
      }
      if (sideTables !== null) {
        const sideFields = v2SideRecordFieldsOf(styleRecordV2WordsOf(baseInput), sideTables);
        if (sideFields !== null) Object.assign(base, sideFields);
      }
      // M241: the kernel row is the element's computed style (inherited
      // values included) and the kernel never reads SVG presentation
      // attributes. A lifted inheritable value equal to the parent's row
      // came from inheritance, so it must not outrank an authored
      // presentation attribute (CSS: attribute beats inheritance); a value
      // differing from the parent is a direct declaration on this element.
      // The same comparison tells a direct `visibility: visible` (which
      // must be emitted under an emitted hidden ancestor) apart from the
      // kernel's initial `visible` value.
      const ownFields = v2LiftedFieldsOf(baseInput, sideTables);
      let parentFields = null;
      if (typeof resolveStyle.getStyleRecordV2 === 'function') {
        try {
          const parent = node != null ? node.parentNode : null;
          if (parent && typeof parent === 'object') {
            parentFields = v2LiftedFieldsOf(resolveStyle.getStyleRecordV2(parent), sideTables);
          }
        } catch (err) {
          throw svgQueryFailClosed('SVG_QUERY_RESOLVER_FAILED', 'parent StyleRecordV2 read failed', err);
        }
      }
      if (ownFields !== null && parentFields !== null) {
        const inheritedOnly = [];
        for (const prop of V2_LIFTED_INHERITED_PROPS) {
          if (ownFields[prop] === undefined) continue;
          if (parentFields[prop] === ownFields[prop]) inheritedOnly.push(prop);
        }
        if (inheritedOnly.length > 0) base[RECORD_INHERITED_ONLY] = inheritedOnly;
        base[RECORD_VISIBILITY_DIRECT] = ownFields[RECORD_VISIBILITY] !== ''
          && parentFields[RECORD_VISIBILITY] !== ownFields[RECORD_VISIBILITY];
      }
    }
    const entry = readResolverEntry(resolveStyle, node);
    // M22 hot-path: one resolver-candidate walk serves both the resets
    // and direct-cascade passes (previously collectResolverCandidates ran
    // twice per element — once per helper — and each call re-matched
    // every rule and re-collected the inline declarations). The walk is
    // skipped entirely when the entry has no effective map (both helpers
    // returned null then).
    let candidates = null;
    if (entry && entry.effective instanceof Map) {
      // The walk always runs when an effective entry exists: resets need
      // it whenever any RESET_CAPABLE prop is still pending, and the M720
      // direct-cascade set needs it unconditionally (a fully-populated
      // effective map still carries direct declarations the bake must
      // honor over inherited values).
      candidates = collectResolverCandidates(resolveStyle, node, knownInlineDecls);
    }
    const resets = computeResolverResets(resolveStyle, node, entry, candidates);
    if (base && base[RECORD_NORMALIZED]) {
      base[RECORD_OPACITY_CASCADE] = Boolean(
        (entry && entry.effective instanceof Map && entry.effective.has('opacity'))
        || (resets !== null && Object.prototype.hasOwnProperty.call(resets, 'opacity')),
      );
    }
    const cascaded = readResolverCascaded(entry);
    const direct = computeResolverDirectCascades(entry, candidates);
    let merged = null;
    if (cascaded && base) merged = Object.assign({}, cascaded, base);
    else if (cascaded) merged = { ...cascaded };
    else if (base) merged = base;
    if (entry && entry.rawCustom instanceof Map && entry.rawCustom.size > 0) {
      if (!merged) merged = {};
      // M742: expose the cascaded custom-property scope so serializeElement
      // can resolve var() tokens the resolver left unresolved (live bridge
      // entries map to assembly nodes whose rawCustom holds tokens).
      const scope = new Map();
      for (const [k, v] of entry.rawCustom) scope.set(String(k), String(v ?? ''));
      merged[CUSTOM_PROPS] = mapToPlainObject(scope);
    }
    if (direct !== null) {
      if (!merged) merged = {};
      merged[RESOLVED_DIRECT_CASCADES] = direct;
    }
    if (resets) {
      if (!merged) merged = {};
      merged[RESOLVED_RESETS] = resets;
    }
    let sgp1Paint = null;
    try {
      if (typeof resolveStyle.getSvgPaintEntry === 'function') sgp1Paint = resolveStyle.getSvgPaintEntry(node);
    } catch (err) {
      throw svgQueryFailClosed('SVG_QUERY_RESOLVER_FAILED', 'getSvgPaintEntry failed', err);
    }
    if (sgp1Paint && sgp1Paint.resets && typeof sgp1Paint.resets === 'object') {
      const sgp1ResetKeys = Object.keys(sgp1Paint.resets);
      if (sgp1ResetKeys.length > 0) {
        if (!merged) merged = {};
        const prevResets = merged[RESOLVED_RESETS] && typeof merged[RESOLVED_RESETS] === 'object'
          ? merged[RESOLVED_RESETS] : {};
        merged[RESOLVED_RESETS] = Object.assign({}, prevResets, sgp1Paint.resets);
      }
    }
    return merged;
  }
  if (typeof resolveStyle.get === 'function') {
    let v;
    try {
      v = resolveStyle.get(node);
    } catch (err) {
      throw svgQueryFailClosed('SVG_QUERY_RESOLVER_FAILED', 'resolveStyle.get failed', err);
    }
    return normalizeResolved(v ?? null);
  }
  return null;
}

/**
 * Merge caller-supplied `customProps` (plain object or Map of string
 * values, M742 `options.customProps` semantics) into `scope`. Only
 * `--name` entries with non-empty string values are kept, matching the
 * scope serializeSvgNode builds from `options.customProps`. Returns the
 * scope for chaining.
 */
/**
 * Direct property read helper. A throwing getter fails closed: the error
 * propagates instead of returning a fallback value.
 */
export function safeGet(obj, key) {
  try {
    return obj != null ? obj[key] : undefined;
  } catch (err) {
    throw svgQueryFailClosed('SVG_QUERY_PROPERTY_READ_FAILED', 'safeGet: property read failed', err);
  }
}

const SVG_PARSE_KERNEL_CACHE_LIMIT = 128;
const parseViewBoxKernelCache = new Map();
const parseSvgLengthAttrKernelCache = new Map();
const parseCssLengthPxKernelCache = new Map();
let svgParseKernelCacheOwner = null;

function syncSvgParseKernelCaches() {
  if (svgParseKernelCacheOwner === activeSvgQueryKernel) return;
  parseViewBoxKernelCache.clear();
  parseSvgLengthAttrKernelCache.clear();
  parseCssLengthPxKernelCache.clear();
  svgParseKernelCacheOwner = activeSvgQueryKernel;
}

function readSvgParseKernelCache(cache, key) {
  if (!cache.has(key)) return undefined;
  const value = cache.get(key);
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function writeSvgParseKernelCache(cache, key, value) {
  if (cache.size >= SVG_PARSE_KERNEL_CACHE_LIMIT) {
    cache.delete(cache.keys().next().value);
  }
  cache.set(key, value);
}

function parseViewBoxJsOracle(raw) {
  if (typeof raw !== 'string') return null;
  const parts = raw.trim().split(/[\s,]+/).filter(Boolean).map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  if (!(parts[2] > 0) || !(parts[3] > 0)) return null;
  return { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] };
}

// The Rust query kernel's js_number_strict accumulates 0x/0o/0b literals one
// digit at a time in f64, which double-rounds values above 2^53. Long radix
// tokens (length > 11 incl. prefix) take the exact JS Number() oracle path;
// shorter radix tokens and ordinary decimals stay on the kernel path.
function hasLongRadixToken(raw) {
  if (!/0[xXoObB]/.test(raw)) return false;
  for (const token of raw.trim().split(/[\s,]+/)) {
    if (token.length > 11 && /^0[xXoObB]/.test(token)) return true;
  }
  return false;
}

/**
 * Parse a `viewBox` attribute string into `{minX, minY, width, height}`
 * or null. All four numbers must be finite and width/height positive;
 * malformed input (`NaN`, wrong arity, negative size) yields null so
 * callers fall back gracefully instead of emitting `NaN` dimensions.
 */
export function parseViewBox(raw) {
  if (activeSvgQueryKernel !== null) {
    if (typeof raw !== 'string') return null;
    if (hasLongRadixToken(raw)) return parseViewBoxJsOracle(raw);
    syncSvgParseKernelCaches();
    const cached = readSvgParseKernelCache(parseViewBoxKernelCache, raw);
    if (cached !== undefined) {
      return cached === null
        ? null
        : { minX: cached.minX, minY: cached.minY, width: cached.width, height: cached.height };
    }
    const out = activeSvgQueryKernel.parseViewBox(raw);
    const result = out === null || out === undefined
      ? null
      : { minX: out.minX, minY: out.minY, width: out.width, height: out.height };
    writeSvgParseKernelCache(
      parseViewBoxKernelCache,
      raw,
      result === null ? null : { ...result },
    );
    return result;
  }
  return parseViewBoxJsOracle(raw);
}

export const PAR_ALIGN_RE = /^(xMin|xMid|xMax)(YMin|YMid|YMax)$/;

/**
 * Parse a `preserveAspectRatio` attribute (M910; M1053 case-sensitivity).
 * Returns `{alignX, alignY, meetOrSlice}` with `meetOrSlice` in
 * `'meet'|'slice'`, or `{align: 'none'}` for `none`, or null for
 * missing/garbage input (callers apply the SVG default `xMidYMid meet`).
 * A bare alignment without a meet/slice token defaults to `meet`.
 *
 * The SVG grammar is case-sensitive and whitespace-trimmed: only the
 * exact tokens `none`, `xMin`/`xMid`/`xMax` + `YMin`/`YMid`/`YMax`, and
 * `meet`/`slice` are valid — `NONE`, `xmidymid`, `MEET` and `Slice` are
 * invalid values and fall back to the default. A leading `defer`
 * keyword (SVG2, for `<image>` references) is accepted and skipped.
 * Any token beyond the grammar (`xMinYMin meet extra`, `none extra`)
 * invalidates the whole value, which also falls back to the default.
 */
export function parsePreserveAspectRatio(raw) {
  if (typeof raw !== 'string') return null;
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  let i = 0;
  if (tokens[0] === 'defer') i += 1;
  if (i >= tokens.length) return null;
  if (tokens[i] === 'none') {
    return i === tokens.length - 1 ? { align: 'none' } : null;
  }
  const m = PAR_ALIGN_RE.exec(tokens[i]);
  if (!m) return null;
  let meetOrSlice = 'meet';
  if (tokens.length > i + 1) {
    // Exactly one optional meet/slice token may follow the alignment.
    if (tokens.length !== i + 2) return null;
    const t = tokens[i + 1];
    if (t === 'meet' || t === 'slice') meetOrSlice = t;
    else return null;
  }
  return { alignX: m[1], alignY: m[2], meetOrSlice };
}

export function parAlignOffset(align, viewportSize, viewBoxSize) {
  // Free space along one axis; negative under `slice` (content overflows
  // and is clipped), which centers/crops exactly like the spec formula.
  const free = viewportSize - viewBoxSize;
  if (align.endsWith('Min')) return 0;
  if (align.endsWith('Max')) return free;
  return free / 2;
}

/**
 * Viewport transform (affine `[a b c d e f]`, M910) mapping viewBox
 * coordinates into a `viewportW × viewportH` viewport under a parsed
 * preserveAspectRatio:
 *   x' = a*x + e, y' = d*y + f (b = c = 0; the transform is diagonal).
 * `none` stretches independently per axis; `meet` uses
 * `min(vw/vbw, vh/vbh)` and `slice` uses `max(...)`, with the leftover
 * (possibly negative under slice) distributed by xMin/xMid/xMax and
 * YMin/YMid/YMax. Returns null for non-positive/non-finite inputs.
 */
export function allFiniteMatrix(m) {
  return m.every((n) => Number.isFinite(n));
}

export function viewportTransform(viewportW, viewportH, viewBox, par) {
  if (!(viewportW > 0) || !(viewportH > 0)
    || !Number.isFinite(viewportW) || !Number.isFinite(viewportH)) return null;
  if (!viewBox || !(viewBox.width > 0) || !(viewBox.height > 0)
    || !Number.isFinite(viewBox.width) || !Number.isFinite(viewBox.height)
    || !Number.isFinite(viewBox.minX) || !Number.isFinite(viewBox.minY)) return null;
  if (par && par.align === 'none') {
    const sx = viewportW / viewBox.width;
    const sy = viewportH / viewBox.height;
    const m = [sx, 0, 0, sy, -viewBox.minX * sx, -viewBox.minY * sy];
    // M1053: a subnormal viewBox can overflow sx to Infinity (and
    // Infinity * 0 to NaN in the translation); never hand callers a
    // non-finite matrix — the degenerate-viewBox contract is null.
    return allFiniteMatrix(m) ? m : null;
  }
  const sx = viewportW / viewBox.width;
  const sy = viewportH / viewBox.height;
  const s = par && par.meetOrSlice === 'slice' ? Math.max(sx, sy) : Math.min(sx, sy);
  if (!(s > 0) || !Number.isFinite(s)) return null;
  const scaledW = viewBox.width * s;
  const scaledH = viewBox.height * s;
  const alignX = par ? par.alignX : 'xMid';
  const alignY = par ? par.alignY : 'YMid';
  const e = parAlignOffset(alignX, viewportW, scaledW) - viewBox.minX * s;
  const f = parAlignOffset(alignY, viewportH, scaledH) - viewBox.minY * s;
  const m = [s, 0, 0, s, e, f];
  // M1053: `minX * s` can overflow to Infinity for extreme (but finite)
  // inputs even when s itself is finite; fail closed to null instead.
  return allFiniteMatrix(m) ? m : null;
}

/**
 * `svgViewportTransform(node, viewportW, viewportH)` (M910): the
 * preserveAspectRatio viewport transform for an `<svg>`/`<symbol>`/
 * `<view>`/`<image>`-like node carrying `viewBox` +
 * `preserveAspectRatio` attributes, mapping its viewBox into the given
 * pixel viewport. Returns the affine `[a,b,c,d,e,f]` or null when the
 * viewBox or the viewport is unusable; node/attribute read failures throw typed errors. The serializer
 * uses this to bake nested viewport transforms (see serializeElement);
 * hosts may also call it directly for layout/debug.
 */
export function svgViewportTransform(node, viewportW, viewportH) {
  if (!node || typeof node !== 'object') return null;
  const vb = parseViewBox(attrValueFor(node, 'viewbox'));
  return viewportTransform(viewportW, viewportH, vb, parsePreserveAspectRatio(attrValueFor(node, 'preserveaspectratio')));
}

/**
 * Resolve a nested `<svg>`/`<symbol>` viewport size against its parent
 * viewport (M910): absolute lengths (unitless / `px`) pass through,
 * percentages resolve against the parent axis, anything else (missing,
 * `auto`, other units) is null. Both axes must resolve for a baked
 * transform; a single resolved axis falls back to the viewBox aspect.
 */
export function resolveNestedViewport(node, parentW, parentH) {
  const parseLen = (raw, parentSize) => {
    if (typeof raw !== 'string') return null;
    const t = raw.trim();
    const pct = /^(\d+\.?\d*|\.\d+)%$/.exec(t);
    if (pct) {
      const n = Number(pct[1]);
      // M1053: a percentage result must stay finite — an extreme
      // percentage of a huge parent overflows to Infinity, which the
      // caller's `> 0` gate would wrongly accept (Infinity > 0) and
      // bake. Non-finite resolutions stay unresolvable (null).
      if (!(parentSize > 0) || !Number.isFinite(n) || !Number.isFinite(parentSize)) return null;
      const v = (n / 100) * parentSize;
      return Number.isFinite(v) ? v : null;
    }
    const abs = /^(\d+\.?\d*|\.\d+)(?:px)?$/.exec(t);
    if (!abs) return null;
    const n = Number(abs[1]);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  // M1053: a `0%` length is a concrete 0 here (unlike the unresolvable
  // `0` absolute below, which stays null per the M615 root-size
  // contract): 0% of any parent — including an unknown one — is 0, so
  // the axis resolves to 0 and the caller's `> 0` viewport gate rejects
  // the bake instead of silently falling through to the viewBox size.
  const parseLenOrZeroPct = (raw, parentSize) => {
    if (typeof raw !== 'string' || raw.trim() !== '0%') return parseLen(raw, parentSize);
    return 0;
  };
  let w = parseLenOrZeroPct(attrValueFor(node, 'width'), parentW);
  let h = parseLenOrZeroPct(attrValueFor(node, 'height'), parentH);
  // One resolved attribute axis does NOT aspect-fill here yet: the
  // caller (serializeElement) first lets an inline-style declaration
  // supply the other axis, and only aspect-fills when both channels
  // leave it open. The public wrapper below does the fill itself.
  if (w === null || h === null) {
    return { width: w, height: h };
  }
  const vb = parseViewBox(attrValueFor(node, 'viewbox'));
  if (vb) {
    if (w !== null && h === null) h = (w * vb.height) / vb.width;
    else if (h !== null && w === null) w = (h * vb.width) / vb.height;
  }
  // M1053: aspect-filled axes must stay finite and non-negative; an
  // extreme fill (e.g. 0 * Infinity ratio) can yield NaN/Infinity that
  // leaks into the public size or slips past the bake's `> 0` gate.
  return {
    width: w !== null && Number.isFinite(w) && w >= 0 ? w : null,
    height: h !== null && Number.isFinite(h) && h >= 0 ? h : null,
  };
}

/**
 * `svgNestedViewportSize(node, parentW, parentH)` (M910): the resolved
 * viewport size of a nested `<svg>` element — its `width`/`height`
 * attributes with `%` resolved against the parent viewport and `px`/
 * unitless lengths taken literally; a single resolved axis scales
 * through the viewBox aspect. Returns `{width, height}` with null axes
 * when unresolvable; attribute read failures throw typed errors.
 */
export function svgNestedViewportSize(node, parentW, parentH) {
  if (!node || typeof node !== 'object') return { width: null, height: null };
  const { width, height } = resolveNestedViewport(node, parentW, parentH);
  // Public contract: a single resolved axis scales through the
  // viewBox aspect (the serializer resolves the other channels
  // before falling back to this fill).
  const vb = parseViewBox(attrValueFor(node, 'viewbox'));
  if (!vb) return { width, height };
  if (width !== null && height === null) {
    const filled = (width * vb.height) / vb.width;
    return { width, height: Number.isFinite(filled) && filled >= 0 ? filled : null };
  }
  if (height !== null && width === null) {
    const filled = (height * vb.width) / vb.height;
    return { width: Number.isFinite(filled) && filled >= 0 ? filled : null, height };
  }
  return { width, height };
}

export function fmtMatrixNum(n) {
  if (!Number.isFinite(n)) return '0';
  if (Math.abs(n) < 1e-12) return '0';
  const rounded = Math.round(n * 1e6) / 1e6;
  return String(rounded);
}

export function matrixTransformAttr(m) {
  return `matrix(${fmtMatrixNum(m[0])} ${fmtMatrixNum(m[1])} ${fmtMatrixNum(m[2])} ${fmtMatrixNum(m[3])} ${fmtMatrixNum(m[4])} ${fmtMatrixNum(m[5])})`;
}

export function attrValueFor(node, lowerName) {
  try {
    const getAttr = node ? node.getAttribute : null;
    if (typeof getAttr === 'function') {
      const v = getAttr.call(node, lowerName);
      if (typeof v === 'string') return v;
      if (v !== null && v !== undefined) return String(v);
    }
    const maps = [];
    const attrsMap = node ? node._attrs : null;
    if (attrsMap instanceof Map) maps.push(attrsMap);
    const namedMap = node ? node.attributes : null;
    if (namedMap instanceof Map) maps.push(namedMap);
    for (const map of maps) {
      for (const [k, v] of map) {
        if (String(k).toLowerCase() === lowerName) return v == null ? '' : String(v);
      }
    }
    if (namedMap && typeof namedMap === 'object' && !(namedMap instanceof Map)) {
      for (const k of Object.keys(namedMap)) {
        if (String(k).toLowerCase() === lowerName) {
          const v = namedMap[k];
          return v == null ? '' : String(v);
        }
      }
    }
    return null;
  } catch (err) {
    throw svgQueryFailClosed('SVG_QUERY_ATTR_READ_FAILED', 'attrValueFor: attribute read failed', err);
  }
}

export function parseSvgLengthAttr(value) {
  if (activeSvgQueryKernel !== null) {
    if (typeof value !== 'string') return null;
    syncSvgParseKernelCaches();
    const cached = readSvgParseKernelCache(parseSvgLengthAttrKernelCache, value);
    if (cached !== undefined) return cached;
    const out = activeSvgQueryKernel.parseSvgLengthAttr(value);
    const result = typeof out === 'number' ? out : null;
    writeSvgParseKernelCache(parseSvgLengthAttrKernelCache, value, result);
    return result;
  }
  if (typeof value !== 'string') return null;
  const m = /^(\d+\.?\d*|\.\d+)(?:px)?$/.exec(value.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Intrinsic (natural) size of an inline `<svg>` root (M841): the authored
 * `width`/`height` attributes when both are absolute lengths, otherwise the
 * `viewBox` width/height when both are positive. A single authored axis
 * plus a viewBox rescales the other axis through the viewBox aspect
 * (SVG2 §5.7: a definite width/height attribute with a viewBox derives the
 * complementary intrinsic dimension by the ratio), so `width='32'
 * viewBox='0 0 100 50'` is intrinsically 32x16; no usable pair yields null.
 * A lone aspect (one authored axis, no viewBox) is NOT returned as a size —
 * that shape still carries aspect information via `svgAspectRatioOf`.
 * Fractional viewBox dimensions are preserved (no rounding): CSS aspect
 * derivation uses the exact ratio, and callers that need integer raster
 * pixels round at their own boundary.
 */
export function svgIntrinsicSizeOf(node) {
  if (!node || typeof node !== 'object' || safeGet(node, 'nodeType') !== 1) return null;
  if (activeSvgQueryKernel !== null) {
    return activeSvgQueryKernel.intrinsicSizeOf({
      width: attrValueFor(node, 'width'),
      height: attrValueFor(node, 'height'),
      viewbox: attrValueFor(node, 'viewbox'),
    });
  }
  const vb = parseViewBox(attrValueFor(node, 'viewbox'));
  const vbW = vb ? vb.width : null;
  const vbH = vb ? vb.height : null;
  const attrW = parseSvgLengthAttr(attrValueFor(node, 'width'));
  const attrH = parseSvgLengthAttr(attrValueFor(node, 'height'));
  if (attrW !== null && attrH !== null) return { width: attrW, height: attrH };
  if (vbW !== null) {
    if (attrW !== null) return { width: attrW, height: (attrW * vbH) / vbW };
    if (attrH !== null) return { width: (attrH * vbW) / vbH, height: attrH };
    return { width: vbW, height: vbH };
  }
  return null;
}

/**
 * Aspect ratio (width/height) of an inline `<svg>` root (M841): the
 * viewBox aspect when the viewBox has positive dimensions, otherwise the
 * authored width/height pair aspect. Unlike `svgIntrinsicSizeOf` this
 * still yields a ratio for the one-authored-axis shape (no viewBox),
 * which is exactly the information CSS `height: auto` needs. Null when
 * neither source determines a positive finite ratio.
 */
export function svgAspectRatioOf(node) {
  if (!node || typeof node !== 'object' || safeGet(node, 'nodeType') !== 1) return null;
  if (activeSvgQueryKernel !== null) {
    return activeSvgQueryKernel.aspectRatioOf({
      width: attrValueFor(node, 'width'),
      height: attrValueFor(node, 'height'),
      viewbox: attrValueFor(node, 'viewbox'),
    });
  }
  const vb = parseViewBox(attrValueFor(node, 'viewbox'));
  if (vb) return { width: vb.width, height: vb.height };
  const attrW = parseSvgLengthAttr(attrValueFor(node, 'width'));
  const attrH = parseSvgLengthAttr(attrValueFor(node, 'height'));
  if (attrW !== null && attrH !== null) return { width: attrW, height: attrH };
  return null;
}

// M841: the resolved CSS width declaration of an <svg> root, read from the
// same channels the serializer already consumes (a StyleRecord's WIDTH
// slot via `resolveStyle`, a plain-object/resolver `effective` map, or an
// inline style declaration). Only a definite value converts to a CSS pixel
// length: PX lengths, and REM/EM against the supplied root font size
// (callers without a root font size only get PX). Percentages, `min(...)`,
// `var(...)`, `calc(...)`, AUTO/NONE and anything unparsable yield null so
// the raster size falls back to the intrinsic size — never a throw.
// `kind` classifies the outcome for callers that want to distinguish
// "no width declared" from "declared but not convertible here";
// `value` is the pixel length when `kind === 'px'`.
export function parseCssLengthPx(text, rootFontSize) {
  if (activeSvgQueryKernel !== null) {
    if (typeof text !== 'string') {
      // Baseline RegExp.exec coerces via ToString: a Symbol throws TypeError
      // and other primitives stringify. Template interpolation has the same
      // semantics (and the same TypeError message) before cache/kernel use.
      text = `${text}`;
    }
    syncSvgParseKernelCaches();
    const rfsKey = typeof rootFontSize === 'number' ? String(rootFontSize) : 'nonnum';
    const key = `${text}\u0000${rfsKey}`;
    const cached = readSvgParseKernelCache(parseCssLengthPxKernelCache, key);
    if (cached !== undefined) return cached;
    const out = activeSvgQueryKernel.parseCssLengthPx(text, rootFontSize);
    const result = typeof out === 'number' ? out : null;
    writeSvgParseKernelCache(parseCssLengthPxKernelCache, key, result);
    return result;
  }
  const m = /^(\d+\.?\d*|\.\d+)(px|rem|em)?$/i.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = (m[2] || 'px').toLowerCase();
  if (unit === 'px') return n;
  const base = typeof rootFontSize === 'number' && Number.isFinite(rootFontSize) && rootFontSize > 0
    ? rootFontSize
    : null;
  return base === null ? null : n * base;
}

function recordLengthPxFromUnit(unit, value, rootFontSize) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (unit === UNIT.PX) return n;
  if ((unit === UNIT.REM || unit === UNIT.EM)
    && typeof rootFontSize === 'number' && Number.isFinite(rootFontSize) && rootFontSize > 0) {
    return n * rootFontSize;
  }
  return null;
}

export function recordLengthPx(record, unitSlot, rootFontSize) {
  // M492 (S6-5d): v1 slot reads are gone. A v2 row addresses lengths by named
  // word pairs (widthUnitValueOf), and a legacy v1 slot index has no v2
  // meaning, so this helper fails soft (null) for every record shape.
  void record;
  void unitSlot;
  void rootFontSize;
  return null;
}

// M466: v2 length unit tags (STYLE_V2_UNIT) -> legacy v1 UNIT codes so the
// shared recordLengthPxFromUnit and kernel channel logic keep one unit space.
// autoNone (unset) and autoKeyword both behave like the v1 AUTO default for
// width (skip the channel); unknown tags stay out of range and report
// unconvertible like an unknown v1 unit.
function legacyUnitFromV2Unit(unit) {
  switch (unit >>> 0) {
    case STYLE_V2_UNIT.autoNone: return UNIT.AUTO;
    case STYLE_V2_UNIT.px: return UNIT.PX;
    case STYLE_V2_UNIT.percent: return UNIT.PCT;
    case STYLE_V2_UNIT.em: return UNIT.EM;
    case STYLE_V2_UNIT.rem: return UNIT.REM;
    case STYLE_V2_UNIT.vw: return UNIT.VW;
    case STYLE_V2_UNIT.vh: return UNIT.VH;
    case STYLE_V2_UNIT.autoKeyword: return UNIT.AUTO;
    default: return unit >>> 0;
  }
}

function widthUnitValueOf(record) {
  // M492 (S6-5d): only v2 rows carry readable length words; legacy v1 records
  // yield null (documented non-v1 default) instead of v1 slot reads.
  const words = styleRecordV2WordsOf(record);
  if (!words) return null;
  return {
    unit: legacyUnitFromV2Unit(words[STYLE_V2_WORD.WIDTH_UNIT]),
    value: readV2F32Word(words, STYLE_V2_WORD.WIDTH_VALUE),
  };
}

export function cssWidthFromRaw(raw, rootFontSize) {
  if (styleRecordV2WordsOf(raw) !== null) {
    const width = widthUnitValueOf(raw);
    if (!width) return null;
    if (width.unit === UNIT.AUTO || width.unit === UNIT.NONE) return null;
    const px = recordLengthPxFromUnit(width.unit, width.value, rootFontSize);
    return px !== null
      ? { kind: 'px', value: px }
      : { kind: 'unconvertible', value: null };
  }
  if (raw && typeof raw === 'object') {
    const v = raw.width !== undefined ? raw.width : raw['width'];
    if (typeof v === 'string' && v.trim()) {
      const px = parseCssLengthPx(v.trim(), rootFontSize);
      return px !== null
        ? { kind: 'px', value: px }
        : { kind: 'unconvertible', value: null };
    }
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      return { kind: 'px', value: v };
    }
  }
  return null;
}

// M393: one width candidate in JS precedence order, evaluated identically by
// the JS oracle (`evaluateCssWidthChannel`) and the opt-in Rust kernel
// (`svgCssWidthPxOf` channel op). `null` skips the channel.
function evaluateCssWidthChannel(channel, rootFontSize) {
  if (channel.kind === 'record') {
    if (channel.unit === UNIT.AUTO || channel.unit === UNIT.NONE) return null;
    const px = recordLengthPxFromUnit(channel.unit, channel.value, rootFontSize);
    return px !== null
      ? { kind: 'px', value: px }
      : { kind: 'unconvertible', value: null };
  }
  if (channel.kind === 'string' || channel.kind === 'inline') {
    const t = channel.value.trim();
    if (!t) return null;
    const px = parseCssLengthPx(t, rootFontSize);
    return px !== null
      ? { kind: 'px', value: px }
      : { kind: 'unconvertible', value: null };
  }
  if (channel.kind === 'number') {
    if (Number.isFinite(channel.value) && channel.value > 0) {
      return { kind: 'px', value: channel.value };
    }
    return null;
  }
  return null;
}

function cssWidthRecordChannel(record) {
  const width = widthUnitValueOf(record);
  if (!width) return null;
  return { kind: 'record', unit: width.unit, value: width.value };
}

function pushRawWidthChannels(channels, raw) {
  const v = raw.width !== undefined ? raw.width : raw['width'];
  if (typeof v === 'string' && v.trim()) {
    channels.push({ kind: 'string', value: v });
  } else if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    channels.push({ kind: 'number', value: v });
  }
}

export function svgCssWidthPxOf(node, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const resolveStyle = opts.resolveStyle === undefined ? null : opts.resolveStyle;
  const rootFontSize = opts.rootFontSize;
  if (!node || typeof node !== 'object' || safeGet(node, 'nodeType') !== 1) {
    return { kind: 'none', value: null };
  }
  const channels = [];
  // 1. StyleRecord / resolver channels (same sources rootEffectiveColor reads).
  if (resolveStyle !== null && resolveStyle !== undefined) {
    let raw = null;
    try {
      if (typeof resolveStyle === 'function') {
        raw = resolveStyle(node);
        if (isStyleRecordV2(raw)) {
          const ch = cssWidthRecordChannel(raw);
          if (ch) channels.push(ch);
        } else if (raw && typeof raw === 'object') {
          pushRawWidthChannels(channels, raw);
        }
      }
      else if (typeof resolveStyle.resolveNode === 'function') {
        raw = resolveStyle.resolveNode(node);
        if (isStyleRecordValue(raw)) {
          const v2Row = styleRecordV2RowFromResolver(resolveStyle, node, raw);
          if (v2Row !== null) {
            const ch = cssWidthRecordChannel(v2Row);
            if (ch) channels.push(ch);
          }
          // Legacy v1 record with no v2 row contributes no width channel
          // (no v1 slot reads).
        } else if (raw === null || raw === undefined) {
          // The live bridge returns the record from the assembly node; a
          // resolver without a paired entry may still expose the width
          // through its cascaded effective map.
          const entry = readResolverEntry(resolveStyle, node);
          if (entry && entry.effective instanceof Map && entry.effective.has('width')) {
            const v = entry.effective.get('width');
            if (typeof v === 'string' && v.trim()) {
              channels.push({ kind: 'string', value: v });
            }
          }
        } else if (raw && typeof raw === 'object') {
          pushRawWidthChannels(channels, raw);
        }
      } else if (typeof resolveStyle.get === 'function') {
        raw = resolveStyle.get(node);
        if (isStyleRecordV2(raw)) {
          const ch = cssWidthRecordChannel(raw);
          if (ch) channels.push(ch);
        }
        if (raw && typeof raw === 'object') {
          pushRawWidthChannels(channels, raw);
        }
      }
    } catch (err) {
      throw svgQueryFailClosed('SVG_QUERY_RESOLVER_FAILED', 'svgCssWidthPxOf: resolveStyle read failed', err);
    }
  }
  // 2. Inline style declaration (node.style string/object, then the style
  // attribute maps — the same precedence collectInlineDecls uses).
  const decls = collectInlineDecls(node);
  const win = winningInlineDecl(decls, 'width');
  if (win && typeof win.value === 'string' && win.value.trim()) {
    channels.push({ kind: 'inline', value: win.value });
  }
  if (activeSvgQueryKernel !== null) {
    return activeSvgQueryKernel.cssWidthPxOf(channels, rootFontSize);
  }
  for (const channel of channels) {
    const resolved = evaluateCssWidthChannel(channel, rootFontSize);
    if (resolved) return resolved;
  }
  return { kind: 'none', value: null };
}

export function mergeCustomPropsIntoScope(scope, customProps) {
  if (!scope || typeof scope.set !== 'function') return scope;
  if (customProps === null || customProps === undefined) return scope;
  if (activeSvgQueryKernel !== null && scope instanceof Map
    && typeof scope.clear === 'function') {
    const entries = [];
    for (const [k, v] of scope) entries.push([String(k), String(v)]);
    const custom = [];
    if (customProps instanceof Map) {
      for (const [k, v] of customProps) {
        if (typeof k === 'string' && typeof v === 'string') custom.push([k, v]);
      }
    } else if (typeof customProps === 'object') {
      for (const k of Object.keys(customProps)) {
        const v = customProps[k];
        if (typeof v === 'string') custom.push([k, v]);
      }
    }
    const merged = activeSvgQueryKernel.customScope(entries, custom, true);
    scope.clear();
    for (const [k, v] of merged) scope.set(k, v);
    return scope;
  }
  const add = (key, value) => {
    if (typeof key !== 'string' || !CUSTOM_PROP_NAME_RE.test(key)) return;
    if (typeof value !== 'string') return;
    const t = value.trim();
    if (t) scope.set(key, t);
  };
  if (customProps instanceof Map) {
    for (const [k, v] of customProps) add(k, v);
  } else if (typeof customProps === 'object') {
    for (const k of Object.keys(customProps)) add(k, customProps[k]);
  }
  return scope;
}

/**
 * Boot var() scope serializeSvgNode builds for an <svg> root: custom
 * properties declared on ancestors above the root, refined by caller
 * `customProps` (object or Map). Exported for the registry (M742-r2
 * P2-1) so variant identity can resolve a caller `var(--x)` color
 * exactly the way the serializer's option-color path does.
 */
export function buildCustomScopeFor(node, customProps) {
  let parent = null;
  try {
    parent = node && typeof node === 'object' ? node.parentNode : null;
  } catch (err) {
    throw svgQueryFailClosed('SVG_QUERY_PARENT_READ_FAILED', 'buildCustomScopeFor: parentNode read failed', err);
  }
  const scope = customScopeFor(parent, null);
  return mergeCustomPropsIntoScope(scope, customProps);
}

/**
 * Strictly resolve `var(...)` tokens in `value` against `scope` (CSS
 * fallback semantics, same as the options.color/overrideColor path):
 * returns the resolved string, or null when a token remains
 * unresolvable (undefined name, cycle, malformed). Non-var values pass
 * through unchanged.
 */
export function resolveVarTokenValue(value, scope) {
  if (typeof value !== 'string') return null;
  if (activeSvgQueryKernel !== null) {
    return activeSvgQueryKernel.resolveVarTokenValue(value, scope);
  }
  if (!/var\(/i.test(value)) return value;
  const out = resolveVarTokens(value, scope, 0, new Set(), true);
  return /var\(/i.test(out) ? null : out;
}

/**
 * Effective authored/resolved root color of an <svg> node, mirroring the
 * color resolution serializeSvgNode applies at the root (StyleRecord and
 * resolveStyle values included). Returns '' when the root declares no
 * concrete color. `options.customProps` (plain object or Map) joins the
 * var() scope exactly as `serializeSvgNode`'s option does, so a root
 * `color: var(--paper)` resolves against the caller scope (M742-r2 P2-1).
 * @param {object} node
 * @param {{resolveStyle?: *, customProps?: object|Map}} [options]
 * @returns {string}
 */
export function rootScopePieces(node, resolveStyle, options) {
  // M22 hot-path: rootEffectiveColor/rootEffectiveFill each resolved the
  // resolver, re-collected+sanitized the inline declarations, rebuilt the
  // attr map and re-walked the custom-property scope — three near-identical
  // traversals per registry spec (and rootEffectiveFill recursed into
  // rootEffectiveColor for currentColor). One shared traversal feeds both.
  const ctx = {
    resolveStyle,
    width: null,
    height: null,
    color: null,
    usesXlink: false,
    derived: { width: null, height: null },
  };
  const resolved = resolveStyleFor(node, resolveStyle);
  const inlineDecls = sanitizeStyleDecls(collectInlineDecls(node));
  const declIndex = buildDeclIndex(inlineDecls);
  const attrs = buildAttrMap(node, ctx);
  const varScope = customScopeFor(node, null);
  if (resolved && resolved[CUSTOM_PROPS] && typeof resolved[CUSTOM_PROPS] === 'object') {
    for (const [k, v] of Object.entries(resolved[CUSTOM_PROPS])) varScope.set(k, v);
  }
  for (const d of inlineDecls) {
    if (d.prop.startsWith('--')) varScope.set(d.prop, d.value);
  }
  // M742-r2 P2-1: caller-supplied customProps refines the scope last,
  // mirroring serializeSvgNode's boot scope (options.customProps wins
  // over inline/ancestor declarations).
  mergeCustomPropsIntoScope(varScope, options && options.customProps);
  const resolveVarsIn = (value) => (typeof value === 'string' && VAR_TOKEN_RE.test(value)
    ? resolveVarTokens(value, varScope)
    : value);
  const directCascades = resolved && resolved[RESOLVED_DIRECT_CASCADES] instanceof Set
    ? resolved[RESOLVED_DIRECT_CASCADES]
    : null;
  return { resolved, inlineDecls, declIndex, attrs, varScope, resolveVarsIn, directCascades };
}

export function rootColorFromPieces(pieces) {
  const { resolved, declIndex, attrs, resolveVarsIn, directCascades } = pieces;
  const inlineColor = lastValueOf(declIndex, 'color');
  const attrColor = attrs.has('color') ? attrs.get('color').value : null;
  let ownColor = resolved && resolved.color !== undefined
    ? normalizeColorCandidate(resolveVarsIn(resolved.color))
    : null;
  // M720: mirror serializeElement — an inherited-only resolver color does
  // not outrank an authored color attribute on the root.
  if (ownColor !== null
    && directCascades !== null
    && !directCascades.has('color')
    && normalizeColorCandidate(attrColor) !== null) {
    ownColor = null;
  }
  if (ownColor === null) ownColor = normalizeColorCandidate(resolveVarsIn(inlineColor));
  if (ownColor === null) ownColor = normalizeColorCandidate(resolveVarsIn(attrColor));
  if (ownColor === null) return '';
  if (ownColor === 'inherit' || ownColor === 'unset'
    || ownColor === 'currentcolor' || ownColor === 'initial') return '';
  return ownColor;
}

export function rootFillFromPieces(pieces, node, options, overrideColorRaw, knownColor) {
  const { resolved, declIndex, attrs, resolveVarsIn, directCascades } = pieces;
  const sanitizeFill = (raw) => {
    if (raw === null || raw === undefined) return null;
    const v = resolveVarsIn(raw);
    if (v === null || v === undefined) return null;
    return sanitizeResolvedPresentationValue('fill', v);
  };
  const attrFill = attrs.has('fill') ? attrs.get('fill').value : null;
  let ownFill = resolved && resolved.fill !== undefined
    ? sanitizeFill(resolved.fill)
    : null;
  if (ownFill !== null
    && directCascades !== null
    && !directCascades.has('fill')
    && attrFill !== null) {
    ownFill = null;
  }
  if (ownFill === null) ownFill = sanitizeFill(lastValueOf(declIndex, 'fill'));
  if (ownFill === null) ownFill = attrFill !== null ? sanitizeFill(attrFill) : null;
  if (ownFill === null) return '';
  const low = ownFill.trim().toLowerCase();
  if (low === 'inherit' || low === 'unset' || low === 'initial') return '';
  if (/currentcolor/i.test(ownFill)) {
    const override = typeof overrideColorRaw === 'string'
      ? overrideColorRaw.trim()
      : '';
    const overrideLow = override.toLowerCase();
    const color = override !== ''
      && overrideLow !== 'currentcolor' && overrideLow !== 'inherit'
      && overrideLow !== 'unset' && overrideLow !== 'initial'
      ? override
      : (knownColor !== undefined && knownColor !== null
        ? knownColor
        : rootColorFromPieces(pieces));
    if (!color || color.toLowerCase() === 'currentcolor') {
      return bakeCurrentColor(ownFill, DEFAULT_COLOR);
    }
    const colorLow = color.trim().toLowerCase();
    if (colorLow === 'inherit' || colorLow === 'unset' || colorLow === 'initial') {
      return bakeCurrentColor(ownFill, DEFAULT_COLOR);
    }
    return bakeCurrentColor(ownFill, color);
  }
  return ownFill;
}

export function rootEffectiveColor(node, options = {}) {
  if (!node || typeof node !== 'object') return '';
  const resolveStyle = options && options.resolveStyle !== undefined ? options.resolveStyle : null;
  return rootColorFromPieces(rootScopePieces(node, resolveStyle, options));
}

/**
 * Combined root color + fill (M22 hot-path): one shared resolver/inline/
 * attr/scope traversal for both, instead of the two independent walks
 * rootEffectiveColor + rootEffectiveFill performed (the registry keyed every
 * variant through both). `options.colorOverride` semantics match
 * rootEffectiveFill exactly.
 * @param {object} node
 * @param {{resolveStyle?: *, customProps?: object|Map, colorOverride?: string}} [options]
 * @returns {{color: string, fill: string}}
 */
export function rootEffectiveColorAndFill(node, options = {}) {
  if (!node || typeof node !== 'object') return { color: '', fill: '' };
  const resolveStyle = options && options.resolveStyle !== undefined ? options.resolveStyle : null;
  const pieces = rootScopePieces(node, resolveStyle, options);
  const color = rootColorFromPieces(pieces);
  const fill = rootFillFromPieces(pieces, node, options, options && options.colorOverride, color);
  return { color, fill };
}

/**
 * Effective authored/resolved root `fill` paint of an <svg> node, mirroring
 * the root fill resolution serializeElement applies (resolved style fill
 * first, then inline style, then presentation attribute; an inherited-only
 * resolver value does not outrank an authored fill attribute). `currentColor`
 * tokens resolve against the node's effective root color — or the caller's
 * `colorOverride` (e.g. a registry variant's explicit color) — so the value
 * captures the concrete baked paint including any CSS color alpha. Returns
 * '' when the root declares no concrete fill: SVG's default black fill then
 * applies and the variant key's color segment alone identifies the bake.
 * @param {object} node
 * @param {{resolveStyle?: *, customProps?: object|Map, colorOverride?: string}} [options]
 * @returns {string}
 */
export function rootEffectiveFill(node, options = {}) {
  if (!node || typeof node !== 'object') return '';
  const resolveStyle = options && options.resolveStyle !== undefined ? options.resolveStyle : null;
  const pieces = rootScopePieces(node, resolveStyle, options);
  return rootFillFromPieces(pieces, node, options, options && options.colorOverride, undefined);
}

/**
 * Deterministic signature of the resolved computed style serializeSvgNode
 * would apply to one element, or '' when no resolveStyle is configured.
 * @param {object} node
 * @param {*} resolveStyle
 * @returns {string}
 */
export function resolvedStyleSignature(node, resolveStyle) {
  if (resolveStyle === null || resolveStyle === undefined) return '';
  const resolved = resolveStyleFor(node, resolveStyle);
  if (!resolved) return '';
  if (activeSvgQueryKernel !== null) {
    const props = [];
    for (const prop of PRESENTATION_PLUS_EXTRA_PROPS) {
      const value = resolved[prop];
      if (value === null || value === undefined) continue;
      props.push([prop, typeof value === 'string' ? value : String(value)]);
    }
    const directCascades = resolved[RESOLVED_DIRECT_CASCADES];
    const resets = resolved[RESOLVED_RESETS];
    const direct = directCascades instanceof Set ? [...directCascades] : [];
    const resetPairs = resets && typeof resets === 'object'
      ? Object.keys(resets).map((k) => [k, String(resets[k])])
      : [];
    return activeSvgQueryKernel.resolvedStyleSignature({
      props,
      recordNormalized: Boolean(resolved[RECORD_NORMALIZED]),
      opacityCascade: Boolean(resolved[RECORD_OPACITY_CASCADE]),
      direct,
      resets: resetPairs,
    });
  }
  const parts = [];
  for (const prop of PRESENTATION_PLUS_EXTRA_PROPS) {
    const value = resolved[prop];
    if (value === null || value === undefined) continue;
    parts.push(`${prop}=${typeof value === 'string' ? value : String(value)}`);
  }
  if (resolved[RECORD_NORMALIZED]) parts.push('#record');
  if (resolved[RECORD_OPACITY_CASCADE]) parts.push('#opacity-cascade');
  const directCascades = resolved[RESOLVED_DIRECT_CASCADES];
  if (directCascades instanceof Set && directCascades.size > 0) {
    parts.push(`#direct=${[...directCascades].sort().join(',')}`);
  }
  const resets = resolved[RESOLVED_RESETS];
  if (resets && typeof resets === 'object') {
    for (const key of Object.keys(resets).sort()) {
      parts.push(`~${key}=${String(resets[key])}`);
    }
  }
  return parts.join('\u0001');
}

export function normalizeColorCandidate(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s) return null;
  const l = s.toLowerCase();
  if (l === 'inherit' || l === 'unset' || l === 'currentcolor') return l;
  if (l === 'initial') return 'initial';
  return sanitizeCssPaintValue(s);
}


/**
 * Encode standalone SVG markup as an `image/svg+xml` data URL.
 * @param {string} markup
 * @returns {string}
 */
export function svgToDataUrl(markup) {
  if (typeof markup !== 'string') {
    throw new TypeError('svgToDataUrl: markup must be a string');
  }
  if (hasUnpairedSurrogate(markup)) {
    throw new TypeError('svgToDataUrl: markup contains an unpaired UTF-16 surrogate');
  }
  return 'data:image/svg+xml;charset=utf-8,'
    + encodeURIComponent(markup).replace(/'/g, '%27');
}

// ---------------------------------------------------------------------------
// M393 SVG-1 Rust query kernel adapter (`air_svg_query_*`, Cargo feature
// `svg-query`). Production binds it through `configureSvgCore` (required on
// ABI 5) or `configureSvgQueryKernel(adapter)`, routing the pure-compute
// helpers through the Rust exports; kernel exceptions propagate to the
// caller and are never caught into the JS oracle fallback. The JS oracle
// bodies run only when `activeSvgQueryKernel` is explicitly null (unbound
// unit-test calls before configuration or after `clearSvgQueryKernel()` /
// `clearConfiguredSvgCore()`).
// `detectSvgQueryKernel` / `createSvgQueryKernelAdapterFromBinding` /
// `configureSvgQueryKernelFromBinding` feature-detect the `air_svg_query_*`
// surface on a binding for explicit tooling/tests; absent -> null, partial
// or wrong ABI -> throw.
// ---------------------------------------------------------------------------

export const SVG_QUERY_KERNEL_ABI_VERSION = 1;
/** SVGQ request blob magic word (LE bytes `53 56 47 51` = "SVGQ"). */
export const SVG_QUERY_MAGIC = 0x51475653;
export const SVG_QUERY_VERSION = 1;
export const SVG_QUERY_HEADER_WORDS = 8;
export const SVG_QUERY_MAX_INPUT_BYTES = 64 * 1024 * 1024;
export const SVG_QUERY_NO_STRING = 0xffffffff;

export const SVG_QUERY_OP = Object.freeze({
  RESOLVE_VAR_TOKENS: 1,
  RESOLVE_VAR_TOKEN_VALUE: 2,
  CUSTOM_SCOPE: 3,
  INTRINSIC_SIZE: 4,
  ASPECT_RATIO: 5,
  PARSE_VIEW_BOX: 6,
  PARSE_SVG_LENGTH_ATTR: 7,
  PARSE_CSS_LENGTH_PX: 8,
  CSS_WIDTH_PX: 9,
  RESOLVED_STYLE_SIGNATURE: 10,
});

export const SVG_QUERY_STATUS = Object.freeze({
  OK: 0,
  BAD_MAGIC: 300,
  UNSUPPORTED_VERSION: 301,
  TRUNCATED: 302,
  TOTAL_WORDS_MISMATCH: 303,
  UNKNOWN_OP: 304,
  INVALID_ARGS: 305,
  STRING_ID_OUT_OF_RANGE: 306,
  INVALID_UTF8: 307,
  STRING_POOL_INVALID: 308,
  INPUT_TOO_LARGE: 309,
  UNRESOLVED: 310,
});

export const SVG_QUERY_KERNEL_REQUIRED_FUNCTIONS = Object.freeze([
  'air_svg_query_abi_version',
  'air_svg_query_input_ensure',
  'air_svg_query_last_status',
  'air_svg_query_output_len',
  'air_svg_query_output_ptr',
  'air_svg_query_run',
]);

const SVG_QUERY_KERNEL_ADAPTER_BRAND = Symbol('svgQueryKernelAdapter');

function encodeSvgQueryUtf8(str) {
  const s = String(str);
  const out = [];
  for (let i = 0; i < s.length; i += 1) {
    let code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}

function decodeSvgQueryUtf8(bytes) {
  const units = [];
  const len = bytes.length;
  let i = 0;
  while (i < len) {
    const b0 = bytes[i];
    let cp;
    if (b0 < 0x80) {
      cp = b0;
      i += 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= len) throw new RangeError('svg-query kernel: truncated UTF-8 output');
      const b1 = bytes[i + 1];
      if ((b1 & 0xc0) !== 0x80) throw new RangeError('svg-query kernel: invalid UTF-8 output');
      cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      i += 2;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= len) throw new RangeError('svg-query kernel: truncated UTF-8 output');
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        throw new RangeError('svg-query kernel: invalid UTF-8 output');
      }
      cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      i += 3;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= len) throw new RangeError('svg-query kernel: truncated UTF-8 output');
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        throw new RangeError('svg-query kernel: invalid UTF-8 output');
      }
      cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      i += 4;
    } else {
      throw new RangeError('svg-query kernel: invalid UTF-8 lead byte');
    }
    if (cp >= 0x10000) {
      const v = cp - 0x10000;
      units.push(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff));
    } else {
      units.push(cp);
    }
  }
  let out = '';
  const CHUNK = 4096;
  for (let start = 0; start < units.length; start += CHUNK) {
    out += String.fromCharCode.apply(null, units.slice(start, start + CHUNK));
  }
  return out;
}

/**
 * Encode one SVGQ request blob (u32 word array, little-endian):
 * `[magic, version, totalWords, op, flags, argCount, stringCount,
 *   poolOffset, ...args, ...stringPool]` where each string pool entry is
 * `[u32 byteLen, UTF-8 bytes zero-padded to a 4-byte boundary]`.
 */
export function encodeSvgQueryRequest(op, flags, args = [], strings = []) {
  const argCount = args.length;
  const poolOffset = SVG_QUERY_HEADER_WORDS + argCount;
  const words = [
    SVG_QUERY_MAGIC,
    SVG_QUERY_VERSION,
    0,
    op >>> 0,
    flags >>> 0,
    argCount,
    strings.length,
    poolOffset,
  ];
  for (const a of args) words.push(a >>> 0);
  for (const s of strings) {
    const bytes = encodeSvgQueryUtf8(s);
    words.push(bytes.length);
    for (let i = 0; i < bytes.length; i += 4) {
      const b0 = bytes[i] || 0;
      const b1 = bytes[i + 1] || 0;
      const b2 = bytes[i + 2] || 0;
      const b3 = bytes[i + 3] || 0;
      words.push((b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0);
    }
  }
  words[2] = words.length;
  return Uint32Array.from(words);
}

const SVG_QUERY_F64_SCRATCH = new Float64Array(1);
const SVG_QUERY_U32_SCRATCH = new Uint32Array(SVG_QUERY_F64_SCRATCH.buffer);
const SVG_QUERY_F32_SCRATCH = new Float32Array(1);
const SVG_QUERY_F32_U32 = new Uint32Array(SVG_QUERY_F32_SCRATCH.buffer);

function svgQueryF64Words(n) {
  SVG_QUERY_F64_SCRATCH[0] = n;
  return [SVG_QUERY_U32_SCRATCH[0], SVG_QUERY_U32_SCRATCH[1]];
}

function svgQueryF32Bits(n) {
  SVG_QUERY_F32_SCRATCH[0] = n;
  return SVG_QUERY_F32_U32[0];
}

function svgQueryScopePairs(scope) {
  const pairs = [];
  if (scope === null || scope === undefined) return pairs;
  if (scope instanceof Map) {
    for (const [k, v] of scope) {
      if (typeof k === 'string' && v !== null && v !== undefined) pairs.push([k, String(v)]);
    }
    return pairs;
  }
  if (typeof scope === 'object') {
    for (const k of Object.keys(scope)) {
      const v = scope[k];
      if (v !== null && v !== undefined) pairs.push([k, String(v)]);
    }
  }
  return pairs;
}

function svgQueryView(bytes, need) {
  if (bytes.byteLength < need) throw new RangeError('svg-query kernel: short output buffer');
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function decodeSvgQuerySize(bytes) {
  const dv = svgQueryView(bytes, 20);
  if (dv.getUint32(0, true) === 0) return null;
  return { width: dv.getFloat64(4, true), height: dv.getFloat64(12, true) };
}

function decodeSvgQueryViewBox(bytes) {
  const dv = svgQueryView(bytes, 36);
  if (dv.getUint32(0, true) === 0) return null;
  return {
    minX: dv.getFloat64(4, true),
    minY: dv.getFloat64(12, true),
    width: dv.getFloat64(20, true),
    height: dv.getFloat64(28, true),
  };
}

function decodeSvgQueryNumber(bytes) {
  const dv = svgQueryView(bytes, 12);
  if (dv.getUint32(0, true) === 0) return null;
  return dv.getFloat64(4, true);
}

function decodeSvgQueryCssWidth(bytes) {
  const dv = svgQueryView(bytes, 12);
  const kind = dv.getUint32(0, true);
  if (kind === 1) return { kind: 'px', value: dv.getFloat64(4, true) };
  if (kind === 2) return { kind: 'unconvertible', value: null };
  return { kind: 'none', value: null };
}

function decodeSvgQueryPairs(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 0;
  if (bytes.byteLength < 4) throw new RangeError('svg-query kernel: short pairs output');
  const count = dv.getUint32(off, true);
  off += 4;
  const pairs = [];
  for (let i = 0; i < count; i += 1) {
    if (off + 4 > bytes.byteLength) throw new RangeError('svg-query kernel: short pairs output');
    const nameLen = dv.getUint32(off, true);
    off += 4;
    if (off + nameLen > bytes.byteLength) throw new RangeError('svg-query kernel: short pairs output');
    const name = decodeSvgQueryUtf8(new Uint8Array(bytes.buffer, bytes.byteOffset + off, nameLen));
    off += Math.ceil(nameLen / 4) * 4;
    if (off + 4 > bytes.byteLength) throw new RangeError('svg-query kernel: short pairs output');
    const valLen = dv.getUint32(off, true);
    off += 4;
    if (off + valLen > bytes.byteLength) throw new RangeError('svg-query kernel: short pairs output');
    const value = decodeSvgQueryUtf8(new Uint8Array(bytes.buffer, bytes.byteOffset + off, valLen));
    off += Math.ceil(valLen / 4) * 4;
    pairs.push([name, value]);
  }
  return pairs;
}

function svgQueryOptionalString(value) {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : String(value);
}

/**
 * Build a high-level query-kernel adapter over a wasm exports object carrying
 * the 6 `air_svg_query_*` functions + `memory` (e.g. the `air_svg_query_*`
 * surface of the unified core `crates/audit-core/dist/audit_core.wasm`,
 * resolved through `src/air-kernel-core/core-loader.mjs`). Fail-closed:
 * missing exports / wrong ABI version throw a TypeError; non-OK op statuses
 * throw a RangeError (except the typed `UNRESOLVED` result of
 * `resolveVarTokenValue`, which returns null like the JS oracle).
 *
 * `memoryOverride` supplies the shared linear memory when the exports table
 * does not carry `memory` itself (unified-core `{ exports, memory }` bindings
 * keep the memory beside the exports table).
 */
export function createSvgQueryKernelAdapter(wasmExports, memoryOverride = undefined) {
  if (!wasmExports || (typeof wasmExports !== 'object' && typeof wasmExports !== 'function')) {
    throw new TypeError('createSvgQueryKernelAdapter: wasmExports must be an object');
  }
  for (const name of SVG_QUERY_KERNEL_REQUIRED_FUNCTIONS) {
    if (typeof wasmExports[name] !== 'function') {
      throw new TypeError(`createSvgQueryKernelAdapter: missing export ${name}`);
    }
  }
  const memory = memoryOverride === undefined ? wasmExports.memory : memoryOverride;
  if (!memory || typeof memory !== 'object' || isArrayBufferLike(memory) || ArrayBuffer.isView(memory)) {
    throw new TypeError('createSvgQueryKernelAdapter: missing wasm memory');
  }
  const memoryBuffer = memory.buffer;
  if (!isArrayBufferLike(memoryBuffer, true)) {
    throw new TypeError('createSvgQueryKernelAdapter: missing wasm memory');
  }
  const abi = wasmExports.air_svg_query_abi_version();
  if (abi !== SVG_QUERY_KERNEL_ABI_VERSION) {
    throw new TypeError(
      `createSvgQueryKernelAdapter: air_svg_query_abi_version ${abi} !== ${SVG_QUERY_KERNEL_ABI_VERSION}`,
    );
  }

  function run(op, flags, args, strings) {
    const words = encodeSvgQueryRequest(op, flags, args, strings);
    const byteLen = words.length * 4;
    if (byteLen > SVG_QUERY_MAX_INPUT_BYTES) {
      throw new RangeError('svg-query kernel: request exceeds the 64 MiB input cap');
    }
    const ptr = wasmExports.air_svg_query_input_ensure(byteLen);
    if (!ptr) throw new RangeError('svg-query kernel: air_svg_query_input_ensure failed');
    const view = new DataView(memory.buffer);
    for (let i = 0; i < words.length; i += 1) view.setUint32(ptr + i * 4, words[i], true);
    const status = wasmExports.air_svg_query_run(ptr, words.length);
    const len = wasmExports.air_svg_query_output_len();
    let bytes = new Uint8Array(0);
    if (len > 0) {
      const outPtr = wasmExports.air_svg_query_output_ptr();
      if (!outPtr) throw new RangeError('svg-query kernel: null output pointer with non-zero length');
      bytes = new Uint8Array(memory.buffer, outPtr, len).slice();
    }
    return { status, bytes };
  }

  function runOk(op, flags, args, strings) {
    const result = run(op, flags, args, strings);
    if (result.status !== SVG_QUERY_STATUS.OK) {
      throw new RangeError(`svg-query kernel: op ${op} failed with status ${result.status}`);
    }
    return result.bytes;
  }

  const adapter = {
    abiVersion: abi,
    run,
    resolveVarTokens(value, scope, useFallback = false) {
      const pairs = svgQueryScopePairs(scope);
      const strings = [String(value ?? '')];
      for (const [k, v] of pairs) strings.push(k, v);
      const bytes = runOk(
        SVG_QUERY_OP.RESOLVE_VAR_TOKENS,
        useFallback ? 1 : 0,
        [pairs.length],
        strings,
      );
      return decodeSvgQueryUtf8(bytes);
    },
    resolveVarTokenValue(value, scope) {
      const pairs = svgQueryScopePairs(scope);
      const strings = [String(value)];
      for (const [k, v] of pairs) strings.push(k, v);
      const result = run(SVG_QUERY_OP.RESOLVE_VAR_TOKEN_VALUE, 0, [pairs.length], strings);
      if (result.status === SVG_QUERY_STATUS.UNRESOLVED) return null;
      if (result.status !== SVG_QUERY_STATUS.OK) {
        throw new RangeError(`svg-query kernel: op 2 failed with status ${result.status}`);
      }
      return decodeSvgQueryUtf8(result.bytes);
    },
    customScope(entries, customProps, filterCustom = false) {
      const entryPairs = [];
      if (entries) {
        for (const entry of entries) {
          if (!entry || entry.length < 2) continue;
          entryPairs.push([String(entry[0]), String(entry[1] ?? '')]);
        }
      }
      const customPairs = [];
      if (Array.isArray(customProps)) {
        for (const entry of customProps) {
          if (!entry || entry.length < 2) continue;
          if (typeof entry[0] === 'string' && typeof entry[1] === 'string') {
            customPairs.push([entry[0], entry[1]]);
          }
        }
      } else if (customProps instanceof Map) {
        for (const [k, v] of customProps) {
          if (typeof k === 'string' && typeof v === 'string') customPairs.push([k, v]);
        }
      } else if (customProps && typeof customProps === 'object') {
        for (const k of Object.keys(customProps)) {
          if (typeof customProps[k] === 'string') customPairs.push([k, customProps[k]]);
        }
      }
      const strings = [];
      for (const [k, v] of entryPairs) strings.push(k, v);
      for (const [k, v] of customPairs) strings.push(k, v);
      const bytes = runOk(
        SVG_QUERY_OP.CUSTOM_SCOPE,
        filterCustom ? 1 : 0,
        [entryPairs.length, customPairs.length],
        strings,
      );
      return new Map(decodeSvgQueryPairs(bytes));
    },
    intrinsicSizeOf(options = {}) {
      const opts = options && typeof options === 'object' ? options : {};
      const width = svgQueryOptionalString(opts.width);
      const height = svgQueryOptionalString(opts.height);
      const viewbox = svgQueryOptionalString(opts.viewbox);
      const strings = [];
      const sids = [width, height, viewbox].map((s) => {
        if (s === null) return SVG_QUERY_NO_STRING;
        strings.push(s);
        return strings.length - 1;
      });
      const bytes = runOk(SVG_QUERY_OP.INTRINSIC_SIZE, 0, sids, strings);
      return decodeSvgQuerySize(bytes);
    },
    aspectRatioOf(options = {}) {
      const opts = options && typeof options === 'object' ? options : {};
      const width = svgQueryOptionalString(opts.width);
      const height = svgQueryOptionalString(opts.height);
      const viewbox = svgQueryOptionalString(opts.viewbox);
      const strings = [];
      const sids = [width, height, viewbox].map((s) => {
        if (s === null) return SVG_QUERY_NO_STRING;
        strings.push(s);
        return strings.length - 1;
      });
      const bytes = runOk(SVG_QUERY_OP.ASPECT_RATIO, 0, sids, strings);
      return decodeSvgQuerySize(bytes);
    },
    parseViewBox(raw) {
      if (typeof raw !== 'string') return null;
      const bytes = runOk(SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [0], [raw]);
      return decodeSvgQueryViewBox(bytes);
    },
    parseSvgLengthAttr(value) {
      if (typeof value !== 'string') return null;
      const bytes = runOk(SVG_QUERY_OP.PARSE_SVG_LENGTH_ATTR, 0, [0], [value]);
      return decodeSvgQueryNumber(bytes);
    },
    parseCssLengthPx(text, rootFontSize) {
      const hasRfs = typeof rootFontSize === 'number' ? 1 : 0;
      const [lo, hi] = svgQueryF64Words(hasRfs ? rootFontSize : 0);
      const bytes = runOk(SVG_QUERY_OP.PARSE_CSS_LENGTH_PX, 0, [0, hasRfs, lo, hi], [String(text)]);
      return decodeSvgQueryNumber(bytes);
    },
    cssWidthPxOf(channels, rootFontSize) {
      const list = Array.isArray(channels) ? channels : [];
      const hasRfs = typeof rootFontSize === 'number' ? 1 : 0;
      const [rlo, rhi] = svgQueryF64Words(hasRfs ? rootFontSize : 0);
      const args = [list.length, hasRfs, rlo, rhi];
      const strings = [];
      for (const channel of list) {
        if (!channel || typeof channel !== 'object') {
          args.push(0, UNIT.AUTO, 0);
          continue;
        }
        if (channel.kind === 'record') {
          args.push(0, channel.unit >>> 0, svgQueryF32Bits(channel.value));
        } else if (channel.kind === 'string' || channel.kind === 'inline') {
          strings.push(String(channel.value));
          args.push(channel.kind === 'inline' ? 3 : 1, strings.length - 1, 0);
        } else if (channel.kind === 'number') {
          const [lo, hi] = svgQueryF64Words(channel.value);
          args.push(2, lo, hi);
        } else {
          args.push(0, UNIT.AUTO, 0);
        }
      }
      const bytes = runOk(SVG_QUERY_OP.CSS_WIDTH_PX, 0, args, strings);
      return decodeSvgQueryCssWidth(bytes);
    },
    resolvedStyleSignature(options = {}) {
      const opts = options && typeof options === 'object' ? options : {};
      const props = Array.isArray(opts.props) ? opts.props : [];
      const direct = Array.isArray(opts.direct) ? opts.direct : [];
      const resets = Array.isArray(opts.resets) ? opts.resets : [];
      const strings = [];
      for (const [prop, value] of props) strings.push(String(prop), String(value));
      for (const name of direct) strings.push(String(name));
      for (const [key, value] of resets) strings.push(String(key), String(value));
      const flags = (opts.recordNormalized ? 1 : 0) | (opts.opacityCascade ? 2 : 0);
      const bytes = runOk(
        SVG_QUERY_OP.RESOLVED_STYLE_SIGNATURE,
        flags,
        [props.length, direct.length, resets.length],
        strings,
      );
      return decodeSvgQueryUtf8(bytes);
    },
  };
  Object.defineProperty(adapter, SVG_QUERY_KERNEL_ADAPTER_BRAND, { value: true, enumerable: false });
  return Object.freeze(adapter);
}

/** True when `value` is an adapter built by `createSvgQueryKernelAdapter`. */
export function isSvgQueryKernelAdapter(value) {
  return Boolean(value)
    && (typeof value === 'object' || typeof value === 'function')
    && value[SVG_QUERY_KERNEL_ADAPTER_BRAND] === true;
}

function readSvgQueryBindingProperty(target, key) {
  if (target === null || target === undefined) return undefined;
  try {
    return target[key];
  } catch (err) {
    throw svgQueryFailClosed('SVG_QUERY_BINDING_READ_FAILED', 'SVG query kernel binding property read failed', err);
  }
}

// Normalize the binding shapes accepted by feature detection into
// `{ exports, memory }`: a raw exports table (with optional own `memory`), a
// wasm `Instance` (`{ exports }`), a unified-core wrapper (`{ exports,
// memory }`), or a created `svg-core-adapter` (which exposes both).
function resolveSvgQueryKernelBinding(source) {
  if (source === null || source === undefined) return null;
  if (typeof source !== 'object' && typeof source !== 'function') return null;
  const nested = readSvgQueryBindingProperty(source, 'exports');
  if (nested !== null && nested !== undefined
    && (typeof nested === 'object' || typeof nested === 'function')) {
    const wrapperMemory = readSvgQueryBindingProperty(source, 'memory');
    const memory = wrapperMemory !== null && wrapperMemory !== undefined
      ? wrapperMemory
      : readSvgQueryBindingProperty(nested, 'memory');
    return { exports: nested, memory };
  }
  return { exports: source, memory: readSvgQueryBindingProperty(source, 'memory') };
}

/**
 * Feature-detect the `air_svg_query_*` export surface on a core
 * binding / exports table / wasm instance / svg-core-adapter:
 *   - all 6 exports absent -> `{ available: false, adapter: null, ... }`
 *     (this helper installs nothing; `configureSvgCore` itself fails closed
 *     on a core without a query kernel);
 *   - all 6 present -> `{ available: true, adapter, ... }` (ABI version and
 *     memory are validated by `createSvgQueryKernelAdapter`);
 *   - a partial surface (1..5 exports) throws a TypeError (malformed core),
 *     as does a wrong `air_svg_query_abi_version()`.
 */
export function detectSvgQueryKernel(source) {
  if (isSvgQueryKernelAdapter(source)) {
    return {
      available: true,
      adapter: source,
      present: [...SVG_QUERY_KERNEL_REQUIRED_FUNCTIONS],
      missing: [],
    };
  }
  // A unified-core adapter that already feature-detected its query surface
  // returns the same installed adapter object (stable identity).
  const installed = readSvgQueryBindingProperty(source, 'queryKernel');
  if (isSvgQueryKernelAdapter(installed)) {
    return {
      available: true,
      adapter: installed,
      present: [...SVG_QUERY_KERNEL_REQUIRED_FUNCTIONS],
      missing: [],
    };
  }
  const binding = resolveSvgQueryKernelBinding(source);
  const present = [];
  const missing = [];
  if (binding !== null) {
    for (const name of SVG_QUERY_KERNEL_REQUIRED_FUNCTIONS) {
      if (typeof readSvgQueryBindingProperty(binding.exports, name) === 'function') {
        present.push(name);
      } else {
        missing.push(name);
      }
    }
  } else {
    missing.push(...SVG_QUERY_KERNEL_REQUIRED_FUNCTIONS);
  }
  if (present.length === 0) {
    return { available: false, adapter: null, present, missing };
  }
  if (missing.length > 0) {
    throw new TypeError(
      `detectSvgQueryKernel: incomplete air_svg_query_* export surface (missing ${missing.join(', ')})`,
    );
  }
  const adapter = createSvgQueryKernelAdapter(binding.exports, binding.memory);
  return { available: true, adapter, present, missing };
}

/**
 * Build the query kernel adapter for a binding when the optional
 * `air_svg_query_*` exports are present, else return null so callers stay on
 * the JS oracle. Throws on a partial surface or a malformed ABI probe.
 */
export function createSvgQueryKernelAdapterFromBinding(source) {
  if (isSvgQueryKernelAdapter(source)) return source;
  return detectSvgQueryKernel(source).adapter;
}

/**
 * Feature-detect and install the query kernel for a binding in one step:
 * when the 6 `air_svg_query_*` exports are present the module-level helpers
 * route through the kernel; when absent (or `source` is null) the active
 * kernel is explicitly cleared (`activeSvgQueryKernel = null`, unbound
 * JS-oracle unit-test mode). Returns the installed adapter, or null.
 */
export function configureSvgQueryKernelFromBinding(source) {
  const adapter = createSvgQueryKernelAdapterFromBinding(source);
  activeSvgQueryKernel = adapter;
  return adapter;
}

/**
 * Install a query kernel adapter (see `createSvgQueryKernelAdapter`) for the
 * module-level helpers; kernel faults propagate and never fall back to JS.
 * Passing null/undefined explicitly clears the binding into unbound unit-test
 * mode. Returns the installed adapter.
 */
export function configureSvgQueryKernel(kernel) {
  if (kernel === null || kernel === undefined) {
    activeSvgQueryKernel = null;
    return null;
  }
  if (typeof kernel !== 'object' && typeof kernel !== 'function') {
    throw new TypeError('configureSvgQueryKernel: kernel must be an object');
  }
  const required = [
    'resolveVarTokens',
    'resolveVarTokenValue',
    'customScope',
    'intrinsicSizeOf',
    'aspectRatioOf',
    'cssWidthPxOf',
    'resolvedStyleSignature',
  ];
  for (const name of required) {
    if (typeof kernel[name] !== 'function') {
      throw new TypeError(`configureSvgQueryKernel: kernel.${name} must be a function`);
    }
  }
  activeSvgQueryKernel = kernel;
  return kernel;
}

/** Explicitly unbind the query kernel (unbound unit-test JS oracle mode). */
export function clearSvgQueryKernel() {
  activeSvgQueryKernel = null;
}

/** The currently installed query kernel adapter, or null when unbound. */
export function getSvgQueryKernel() {
  return activeSvgQueryKernel;
}
