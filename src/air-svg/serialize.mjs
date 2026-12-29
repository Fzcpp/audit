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
 *     or a StyleRecord (StyleRecords carry no font/shade/stroke-detail fields,
 *     so those entries only arrive via plain objects, Maps or resolver
 *     cascades);
 *   - a Map / WeakMap from node to such a value;
 *   - a resolver object exposing resolveNode(node) (e.g. air-style
 *     StyleResolver). StyleRecord values contribute computed `color` and
 *     `opacity`; for real StyleResolver instances the cascaded `effective`
 *     presentation declarations (fill/stroke/fill-opacity/stroke-opacity/
 *     stroke-width plus the M690/M703 extra set) are also read from the
 *     resolver cache after resolveNode() so stylesheet class rules reach the
 *     standalone output.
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

import { STYLE_U32, UNIT, readStyleF32, readStyleU32 } from '../air-contracts/style-contract.mjs';
import { matchSelector } from '../air-style/selector.mjs';
import { matchesMedia } from '../air-style/resolver.mjs';
import {
  SVG_NS,
  canonicalAttrName,
  canonicalSvgTagName,
  kebabToCamel,
} from '../air-vnode/helpers.mjs';

const XLINK_NS = 'http' + '://www.w3.org/1999/xlink';
const MAX_DEPTH = 512;
const DEFAULT_COLOR = '#000000';

const DROP_TAGS = new Set([
  'script', 'foreignobject', 'iframe', 'object', 'embed', 'portal',
  'link', 'meta', 'base', 'form', 'input', 'textarea', 'select', 'button',
  'noscript', 'frame', 'frameset', 'applet', 'audio', 'video', 'source',
  'track', 'animate', 'set', 'animatetransform', 'animatemotion',
  'animatecolor', 'discard', 'handler', 'listener', 'annotation-xml',
]);

const SVG_ELEMENT_ALLOWLIST = new Set([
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

const SVG_TAG_CANONICAL_EXTRA = Object.freeze({
  meshgradient: 'meshGradient',
  meshgradienttransform: 'meshGradientTransform',
  meshpatch: 'meshPatch',
  meshrow: 'meshRow',
  solidcolor: 'solidColor',
  hatchpath: 'hatchPath',
});

const SVG_LOCAL_NAME_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;
const XML_ATTR_NAME_RE = /^[A-Za-z_][A-Za-z0-9._-]*(?::[A-Za-z_][A-Za-z0-9._-]*)?$/;
const ALLOWED_XML_ATTRS = new Set(['xml:lang', 'xml:space', 'xml:id']);
const CSS_PROP_NAME_RE = /^(?:--[A-Za-z0-9_-]+|-?[A-Za-z][A-Za-z0-9-]*)$/;
// M22 hot-path: shared regexes for the per-element/per-attribute sanitizer
// scans (no /g flag, so .test() carries no lastIndex state between calls).
const VAR_TOKEN_RE = /var\(/i;
const UNSAFE_ATTR_TOKEN_RE = /(?:javascript|vbscript|livescript)\s*:|@import|expression\s*\(|(?:url|image(?:-set)?|src)\s*\(/i;
const TEXT_ESCAPE_MAP = Object.freeze({ '&': '&amp;', '<': '&lt;', '>': '&gt;' });
const ATTR_ESCAPE_MAP = Object.freeze({ '&': '&amp;', '"': '&quot;', '<': '&lt;' });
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
const CSS_PAINT_SAFE_NOSCAN_RE = /^[^/\\;{}="\r\n<>\u0000-\b\u000b\f\u000e-\u001f\u007f']+$/;
const CSS_DECL_SAFE_NOSCAN_RE = /^[^/\\;{}"'\u0000-\b\u000b\f\u000e-\u001f\u007f]+$/;

const URL_ATTRS = new Set([
  'href', 'xlink:href', 'src', 'action', 'formaction', 'poster',
  'background', 'cite', 'longdesc', 'ping', 'dynsrc', 'lowsrc', 'usemap',
]);

const PRESENTATION_PROPS = Object.freeze([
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
const OPACITY_PROPS = new Set([
  'opacity', 'fill-opacity', 'stroke-opacity', 'stop-opacity', 'flood-opacity',
]);
// M720: keyword-only SVG presentation props the resolver carries in
// `effective` but the bake dropped (M703 follow-up list). Values go through
// the paint sanitizer, so `url(...)`/`;`-injection payloads fail closed and
// keep the authored attribute.
const RESOLVED_KEYWORD_PROPS = Object.freeze([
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
const STRICT_VAR_PROPS = new Set([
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
const RESOLVED_URL_PROPS = Object.freeze([
  'clip-path', 'mask', 'filter',
  'marker-start', 'marker-mid', 'marker-end', 'cursor',
  // `font-variant-numeric` is a keyword list (tabular-nums etc.); it is not
  // an SVG presentation attribute, but the bakes go through the same
  // attribute path so a resolved value survives standalone (M720).
  'font-variant-numeric',
]);
const KEYWORD_ONLY_PROPS = new Set([
  ...RESOLVED_KEYWORD_PROPS, 'font-variant-numeric',
]);
// Presentation props whose resolver-`effective` values may originate purely
// from inheritance (air-style INHERITED_PROPS): an authored presentation
// attribute on the element outranks an inherited value in the true cascade,
// so the bake must not clobber it (authored attr wins), the same way the
// inline-supplies check keeps an identical inline declaration.
const INHERITABLE_BAKE_PROPS = new Set([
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
const RESOLVED_EXTRA_PROPS = Object.freeze([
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
const RESET_EXTRA_INITIAL_VALUES = Object.freeze({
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

const CSS_PRESENTATION_ATTRS = new Set([
  'fill', 'stroke', 'color', 'opacity', 'stop-color', 'flood-color',
  'lighting-color', 'fill-opacity', 'stroke-opacity', 'stroke-width',
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap',
  'stroke-linejoin', 'stroke-miterlimit', 'fill-rule', 'clip-rule',
]);

const BAKE_PROPS = new Set([
  'fill', 'stroke', 'color', 'stop-color', 'flood-color', 'lighting-color',
]);

// M54 round-2: precomputed prop lists/camel names. The per-element loops
// over PRESENTATION_PROPS + RESOLVED_EXTRA_PROPS (normalizeResolved,
// readResolverCascaded, resolvedStyleSignature, the serializeElement bake)
// previously allocated a fresh spread array and re-derived kebabToCamel
// spellings on every element.
const PRESENTATION_PLUS_EXTRA_PROPS = Object.freeze([
  ...PRESENTATION_PROPS, ...RESOLVED_EXTRA_PROPS,
]);
const PRESENTATION_CAMEL_NAMES = Object.freeze(
  PRESENTATION_PLUS_EXTRA_PROPS.map((prop) => kebabToCamel(prop)),
);
const BAKE_PROPS_LIST = Object.freeze([...BAKE_PROPS]);
// M54 round-2: the inline->attribute fold prop set was rebuilt (spread of
// CSS_PRESENTATION_ATTRS plus three literals) on every serializeElement
// call; hoisted to module scope with identical membership/iteration order.
const INLINE_ATTR_FOLD_PROPS = Object.freeze([
  ...CSS_PRESENTATION_ATTRS,
  'vector-effect', 'paint-order', 'visibility',
]);

const RECORD_NORMALIZED = Symbol('airSvgRecordNormalized');
const RECORD_OPACITY_CASCADE = Symbol('airSvgRecordOpacityCascade');
const RESOLVED_RESETS = Symbol('airSvgResolvedResets');
// M720: resolver-cascade props pinned by a winning *direct* rule (or inline
// declaration) on the element itself. An inherited-only `effective` value
// must not clobber an authored presentation attribute (the attribute
// outranks inheritance in the true cascade); only a direct pin may.
const RESOLVED_DIRECT_CASCADES = Symbol('airSvgResolvedDirectCascades');
const DEFAULT_RESOLVER_VIEWPORT = Object.freeze({ width: 0, height: 0 });
const RESET_CAPABLE_PROPS = Object.freeze([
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
const RESET_NON_INHERITED_PROPS = new Set([
  'opacity',
  'overflow',
  'clip-path', 'mask', 'filter',
  'marker-start', 'marker-mid', 'marker-end',
  'mix-blend-mode', 'display',
]);
const CSS_INITIAL_VALUES = Object.freeze({
  fill: '#000000',
  stroke: 'none',
  opacity: '1',
  'fill-opacity': '1',
  'stroke-opacity': '1',
  'stroke-width': '1px',
  ...RESET_EXTRA_INITIAL_VALUES,
});

function hasUnpairedSurrogate(s) {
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

function isXmlNoncharacter(cp) {
  return (cp >= 0xfdd0 && cp <= 0xfdef)
    || (cp <= 0x10ffff && (cp & 0xffff) >= 0xfffe);
}

function isXmlSafeBmpCode(code) {
  return code === 0x9 || code === 0xa || code === 0xd
    || (code >= 0x20 && code <= 0x7e)
    || (code >= 0x80 && code <= 0xd7ff)
    || (code >= 0xe000 && code <= 0xfffd
      && !(code >= 0xfdd0 && code <= 0xfdef));
}

function hasXmlInvalidChar(value) {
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

function xmlSafeText(value) {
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
function escapeText(s) {
  const safe = xmlSafeText(s);
  // M22 hot-path: one pass over the already-cleaned string. Every other
  // character passes through unchanged, so this reproduces the chained
  // &/</> replacements byte-for-byte (including re-escaping a stored
  // literal `&amp;` sequence exactly once via the `&` branch).
  return safe.replace(/[&<>]/g, (ch) => TEXT_ESCAPE_MAP[ch]);
}

function escapeAttr(s) {
  const safe = xmlSafeText(s);
  return safe.replace(/[&"<]/g, (ch) => ATTR_ESCAPE_MAP[ch]);
}

function clamp01(n) {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function fmtNum(n) {
  return String(Math.round(n * 10000) / 10000);
}

function fmtDim(n) {
  return Number.isInteger(n) ? String(n) : fmtNum(n);
}

function isCurrentColorValue(v) {
  return typeof v === 'string' && v.trim().toLowerCase() === 'currentcolor';
}

function isCssIdentChar(ch) {
  if (!ch) return false;
  return /[A-Za-z0-9_-]/.test(ch) || ch.charCodeAt(0) >= 0x80;
}

function findMatchingParen(s, openIndex) {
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

function indexOfTopLevelComma(s) {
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
function bakeCurrentColor(value, color) {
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
const PAINT_ALPHA_PROPS = Object.freeze({
  fill: 'fill-opacity',
  stroke: 'stroke-opacity',
  'stop-color': 'stop-opacity',
  'flood-color': 'flood-opacity',
});

// M54 round-2: the four (paint, opacity) pairs in declaration order —
// serializeElement iterated Object.keys(PAINT_ALPHA_PROPS) per element.
const PAINT_ALPHA_PAIRS = Object.freeze([
  'fill', 'stroke', 'stop-color', 'flood-color',
]);

function splitTopLevelSlash(text) {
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

function parsePaintAlphaToken(raw) {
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

function hslChannelsToOpaqueRgb(parts) {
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
function splitOpaquePaintColor(color) {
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

function tagLowerOf(node) {
  // M910: hostile getters on `_tagLower`/`tagName`/`nodeName` degrade to ''.
  let lower = undefined;
  try { lower = node._tagLower; } catch { lower = undefined; }
  if (typeof lower === 'string' && lower) return lower.toLowerCase();
  let t = undefined;
  try { t = node.tagName; } catch { t = undefined; }
  if (typeof t !== 'string' || !t) {
    try { t = node.nodeName; } catch { t = undefined; }
  }
  return typeof t === 'string' ? t.toLowerCase() : '';
}

function resolveElementTag(node) {
  const lower = tagLowerOf(node);
  if (!SVG_LOCAL_NAME_RE.test(lower)) return null;
  if (!SVG_ELEMENT_ALLOWLIST.has(lower)) return null;
  let tag = SVG_TAG_CANONICAL_EXTRA[lower] || canonicalSvgTagName(lower);
  let candidate = undefined;
  try { candidate = node._tagCanonical; } catch { candidate = undefined; }
  if (typeof candidate === 'string' && candidate
    && candidate.toLowerCase() === lower
    && /^[A-Za-z][A-Za-z0-9._-]*$/.test(candidate)) {
    tag = candidate;
  }
  if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(tag)) return null;
  if (!SVG_ELEMENT_ALLOWLIST.has(tag.toLowerCase())) return null;
  return { lower, tag };
}

function childrenOf(node) {
  let kids;
  try {
    kids = node ? node.childNodes : null;
  } catch {
    return [];
  }
  return Array.isArray(kids) ? kids.slice() : [];
}

function textDataOf(node) {
  if (typeof node.data === 'string') return node.data;
  if (typeof node.textContent === 'string') return node.textContent;
  if (typeof node.nodeValue === 'string') return node.nodeValue;
  return '';
}

function attrEntries(node) {
  // M910: hostile duck-typed nodes may throw on any of these reads
  // (`_attrs` getter, `getAttributeNames`, `attributes`); degrade to the
  // next channel / empty list instead of propagating (never-throws).
  const mapOf = (key) => {
    let v;
    try { v = node ? node[key] : undefined; } catch { return null; }
    return v instanceof Map ? v : null;
  };
  const attrsMap = mapOf('_attrs');
  if (attrsMap) {
    try { return [...attrsMap.entries()]; } catch { /* fall through */ }
  }
  const named = mapOf('attributes');
  if (named) {
    try { return [...named.entries()]; } catch { /* fall through */ }
  }
  let getNames = null;
  try { getNames = node ? node.getAttributeNames : null; } catch { getNames = null; }
  if (typeof getNames === 'function') {
    const out = [];
    let names = null;
    try { names = getNames.call(node); } catch { names = null; }
    if (Array.isArray(names)) {
      // M22 hot-path: one guarded getAttribute binding for the whole loop
      // (duck-typed nodes may expose getAttribute only as a getter; the
      // previous per-name re-read re-probed it for every attribute).
      let getAttr = null;
      try { getAttr = typeof node.getAttribute === 'function' ? node.getAttribute : null; }
      catch { getAttr = null; }
      for (const name of names) {
        let v = '';
        try {
          v = getAttr ? getAttr.call(node, name) : '';
        } catch { v = ''; }
        out.push([name, v ?? '']);
      }
      return out;
    }
    return out;
  }
  let attrsObj = null;
  try { attrsObj = node ? node.attributes : null; } catch { attrsObj = null; }
  if (attrsObj && typeof attrsObj === 'object') return Object.entries(attrsObj);
  return [];
}

function nodeAttrValue(node, lowerName) {
  // M22 hot-path: single-attribute lookup reads the map directly instead of
  // materializing every attrEntries pair (the paint-fallback recovery and
  // inherited-reset walks call this per property). Friendly names
  // (lowerName is always lowercase at call sites) match case-insensitively
  // over _attrs first, then attributes, exactly like attrEntries.
  const keyed = (key) => {
    let v;
    try { v = node ? node[key] : undefined; } catch { return null; }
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
  // Fall back to the getAttributeNames/getAttribute channel (nodeAttrValue
  // previously reached it through attrEntries when no Map existed).
  let getNames = null;
  try { getNames = node ? node.getAttributeNames : null; } catch { getNames = null; }
  if (typeof getNames === 'function') {
    let names = null;
    try { names = getNames.call(node); } catch { names = null; }
    if (Array.isArray(names)) {
      let getAttr = null;
      try { getAttr = typeof node.getAttribute === 'function' ? node.getAttribute : null; }
      catch { getAttr = null; }
      for (const name of names) {
        if (String(name).toLowerCase() !== lowerName) continue;
        let v = '';
        try { v = getAttr ? getAttr.call(node, name) : ''; } catch { v = ''; }
        return xmlSafeText(v == null ? '' : v);
      }
    }
    return null;
  }
  let attrsObj = null;
  try { attrsObj = node ? node.attributes : null; } catch { attrsObj = null; }
  if (attrsObj && typeof attrsObj === 'object' && !(attrsObj instanceof Map)) {
    for (const k of Object.keys(attrsObj)) {
      if (String(k).toLowerCase() === lowerName) {
        return xmlSafeText(attrsObj[k] == null ? '' : attrsObj[k]);
      }
    }
  }
  return null;
}

function cssNewlineLengthAt(s, i) {
  const ch = s[i];
  if (ch === '\r') return s[i + 1] === '\n' ? 2 : 1;
  if (ch === '\n' || ch === '\f') return 1;
  return 0;
}

function isCssValidEscapeAt(s, i) {
  if (s[i] !== '\\' || i + 1 >= s.length) return false;
  return cssNewlineLengthAt(s, i + 1) === 0;
}

function consumeCssEscapeEnd(s, i) {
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

function isCssIdentStartAt(s, i) {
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

function consumeCssIdentEnd(s, i) {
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

function stripCssComments(text) {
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

function decodeCssEscapes(text) {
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

function decodeCssForScan(text) {
  return decodeCssEscapes(stripCssComments(text));
}

function scanCssUrls(decoded) {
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

function maskCssUrlTokens(s, urls) {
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

const RESOURCE_FN_NAMES = new Set(['image-set', 'image', 'src']);

function normalizeResourceFunctionName(ident) {
  let name = String(ident ?? '').toLowerCase();
  if (/^-(?:webkit|moz|ms|o)-/.test(name)) {
    name = name.replace(/^-(?:webkit|moz|ms|o)-/, '');
  }
  return RESOURCE_FN_NAMES.has(name) ? name : null;
}

function resourceArgIsUnsafe(value, allowDataImage) {
  const probe = normalizeUrlProbe(value);
  if (isSafeFragmentUrl(probe)) return false;
  if (allowDataImage && isSafeDataImageUrl(probe)) return false;
  return true;
}

function isAllowedResourceBareToken(token) {
  const t = String(token ?? '');
  if (!t) return false;
  if (t.startsWith('#')) return isSafeFragmentUrl(t);
  if (/^\d+(?:\.\d+)?(?:x|dppx|dpi|dpcm)?$/i.test(t)) return true;
  return /^[A-Za-z][A-Za-z0-9-]*$/.test(t);
}

function validateResourceFunctionArgs(inner, allowDataImage, depth = 0) {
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

function cssResourceFunctionsAreSafe(decoded) {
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

function hasOddTrailingBackslash(value) {
  const s = String(value ?? '');
  let count = 0;
  for (let i = s.length - 1; i >= 0 && s[i] === '\\'; i -= 1) count += 1;
  return (count % 2) === 1;
}

function isStructuralCssEscapeCode(code) {
  return code === 0x28 || code === 0x29 || code === 0x22 || code === 0x27
    || code === 0x3b || code === 0x7b || code === 0x7d || code === 0x5c
    || code === 0x0a || code === 0x0d || code === 0x0c;
}

function hasStructuralCssEscape(value) {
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

function hasUnclosedCssString(raw) {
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

function quotesOnlyInsideUrls(text, urls) {
  const s = String(text ?? '');
  if (!/["']/.test(s)) return true;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch !== '"' && ch !== "'") continue;
    if (!urls.some((u) => i >= u.start && i < u.end)) return false;
  }
  return true;
}

function normalizeUrlProbe(value) {
  return String(value ?? '')
    .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '');
}

function isSafeFragmentUrl(value) {
  const t = String(value ?? '').trim();
  return /^#[^\s"'()\\<>;{}]*$/.test(t);
}

function isSafeDataImageUrl(value) {
  const t = normalizeUrlProbe(value);
  if (!/^data:image\//i.test(t)) return false;
  return !/[\s"'()<>\\]/.test(t);
}

function isSafeDataFontUrl(value) {
  const t = normalizeUrlProbe(value);
  if (!/^data:(?:font\/|application\/(?:font-|x-font-))[^;,]+(?:;[^;,]*)*;/i.test(t)
    && !/^data:(?:font\/|application\/(?:font-|x-font-))[^;,]+(?:;[^;,]*)*$/i.test(t)
    && !/^data:(?:font\/|application\/(?:font-|x-font-))[^;,]+(?:;[^;,]*)*,/i.test(t)) {
    return false;
  }
  return !/[\s"'()<>\\]/.test(t);
}

function isSafeStyleUrlTarget(value) {
  return isSafeFragmentUrl(value) || isSafeDataImageUrl(value) || isSafeDataFontUrl(value);
}

function isSafeUrlAttrValue(value) {
  const probe = normalizeUrlProbe(value);
  if (/^(?:javascript|vbscript|livescript)\s*:/i.test(probe)) return false;
  if (isSafeFragmentUrl(probe)) return true;
  if (isSafeDataImageUrl(probe)) return true;
  return false;
}

function analyzeCssTokens(value, { allowDataImage = false, rejectStrayQuotes = false } = {}) {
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
function sanitizeCssPaintValue(raw) {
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

function sanitizeCssDeclarationValue(raw) {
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

const PAINT_FALLBACK_FN_NAMES = new Set([
  'rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch',
  'color', 'color-mix', 'var',
]);

const PAINT_FALLBACK_WIDE_KEYWORDS = new Set([
  'initial', 'inherit', 'unset', 'revert', 'revert-layer',
]);

// M982 r2: value-domain check for STRICT_VAR_PROPS winners before the
// inline->attribute fold. The paint sanitizer accepts any balanced ident
// token, so a bogus ident (`stroke-width: bogus-value-xyz`) would otherwise
// fold into both carriers agreeing on an invalid value; the fold must
// instead keep the valid authored carrier.
function isValidStrictFoldValue(prop, raw) {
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

function isPaintServerProp(propLower) {
  return propLower === 'fill' || propLower === 'stroke';
}

function isValidPaintFallbackToken(token) {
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

function recoverPaintServerFallback(raw) {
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

function sanitizePaintServerValue(raw, sanitizeBase) {
  const direct = sanitizeBase(raw);
  if (direct !== null || !raw) return direct;
  const recovered = recoverPaintServerFallback(raw);
  if (recovered === null) return null;
  return sanitizeBase(recovered);
}

function sanitizeFontFamilyValue(raw) {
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

function sanitizeResolvedPresentationValue(prop, raw) {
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
const STYLE_VAR_PROPS = new Set([
  'fill', 'stroke', 'color', 'stop-color', 'flood-color', 'lighting-color',
  'opacity', 'fill-opacity', 'stroke-opacity', 'stop-opacity', 'flood-opacity',
  ...STRICT_VAR_PROPS,
  'font-family', 'font-weight', 'font-style', 'text-anchor', 'visibility',
]);

function rewriteStyleVarTokens(text, scope) {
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

function rewriteStylePaintFallbacks(text) {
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

function isSafeAttrValue(nameLower, rawValue) {
  return isSafeAttrValueClean(nameLower, xmlSafeText(rawValue == null ? '' : rawValue));
}

// M86 round-3: `value` is already xmlSafeText-cleaned (buildAttrMap cleans
// every attribute value once before the paint-fallback recovery). The
// verdicts below read the same cleaned string the wrapper used to derive
// internally, so sharing the cleaned value is byte-identical — it only
// drops the second full walk of every attribute value.
function isSafeAttrValueClean(nameLower, value) {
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

function buildAttrMap(node, ctx) {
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

function normalizeStyleProp(prop) {
  const p = String(prop).trim();
  if (p.startsWith('--')) return p;
  return p.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`).toLowerCase();
}

function indexOfTopColon(s) {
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

function parseStyleDecls(text) {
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
const BACKGROUND_SYNTH_NAMES = Object.freeze([
  'backgroundImage', 'backgroundPositionX', 'backgroundPositionY', 'backgroundSize',
  'backgroundRepeat', 'backgroundAttachment', 'backgroundOrigin', 'backgroundClip',
  'backgroundColor',
]);
// A lowercase vendor-prefixed camel name is normalized to a leading `-` by
// air-vnode's styleNameToKebab but not by normalizeStyleProp, so the cssText
// round trip would produce a different prop name.
const LOWER_VENDOR_STYLE_RE = /^(?:webkit|moz|ms|o)[A-Z]/;

// air-vnode's VStyleDeclaration.cssText (serializeEntries) synthesizes one
// `background: …` declaration when all nine background longhands are
// present at the same priority, instead of the nine longhands the entries
// list holds. When that synthesis fires, reading `_entries` directly would
// emit longhands where the cssText channel emits the shorthand, so the
// fast path is rejected and the caller pays the cssText/parse round trip.
function backgroundShorthandWouldSynth(entries) {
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

function entriesStyleDecls(style) {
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
  } catch {
    return null;
  }
}

function plainStyleObjectDecls(style) {
  // M910: a hostile style object (throwing getter, proxy trap) degrades
  // per-key instead of aborting the whole element serialization.
  const fast = entriesStyleDecls(style);
  if (fast !== null) return fast;
  const out = [];
  let keys = [];
  try { keys = Object.keys(style); } catch { return out; }
  for (const key of keys) {
    if (key === 'cssText' || key === 'length') continue;
    let val;
    try { val = style[key]; } catch { continue; }
    if (val === null || val === undefined || typeof val === 'function') continue;
    if (typeof val === 'object') {
      try {
        if (typeof val.value === 'string' && val.value) {
          out.push({ prop: normalizeStyleProp(key), value: val.value, important: val.important === true });
        }
      } catch { /* skip hostile nested object */ }
      continue;
    }
    let value = '';
    try { value = String(val).trim(); } catch { continue; }
    if (value) {
      out.push({ prop: normalizeStyleProp(key), value, important: false });
    }
  }
  return out;
}

function collectInlineDecls(node) {
  // M910: `node.style` may be a throwing getter; `node.getAttribute`
  // may throw too. Both degrade to the attribute-map channel / [].
  let style;
  try { style = node ? node.style : undefined; } catch { style = undefined; }
  if (typeof style === 'string' && style) return parseStyleDecls(style);
  if (style && typeof style === 'object') {
    // M86 round-3: a corroborated VStyleDeclaration `_entries` list is read
    // directly (see entriesStyleDecls); only shapes it rejects pay the
    // cssText serialize + re-parse. An empty fast-path result is final —
    // it must not fall through to the style-attribute channel, exactly
    // like a non-empty cssText result.
    const fast = entriesStyleDecls(style);
    if (fast !== null) return fast;
    let cssText = undefined;
    try { cssText = style.cssText; } catch { cssText = undefined; }
    if (typeof cssText === 'string' && cssText) return parseStyleDecls(cssText);
    return plainStyleObjectDecls(style);
  }
  let getAttr = null;
  try { getAttr = node ? node.getAttribute : null; } catch { getAttr = null; }
  if (typeof getAttr === 'function') {
    try {
      const v = getAttr.call(node, 'style');
      if (typeof v === 'string' && v) return parseStyleDecls(v);
    } catch { /* fall through to attribute maps */ }
  }
  let fromMap;
  try {
    const m = node && node._attrs instanceof Map
      ? node._attrs
      : (node && node.attributes instanceof Map ? node.attributes : null);
    fromMap = m ? m.get('style') : undefined;
  } catch { fromMap = undefined; }
  if (typeof fromMap === 'string' && fromMap) return parseStyleDecls(fromMap);
  return [];
}

function sanitizeStyleDecls(decls) {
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

function formatDecls(decls) {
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
function buildDeclIndex(decls) {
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

function winnerOf(index, propLower) {
  return index && index.winners ? (index.winners.get(propLower) || null) : null;
}

function lastValueOf(index, propLower) {
  return index && index.lastValue && index.lastValue.has(propLower)
    ? index.lastValue.get(propLower)
    : null;
}

function winningInlineDecl(decls, propLower) {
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

function parseOpacityValue(v) {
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

function isStyleRecord(v) {
  return Boolean(v) && typeof v === 'object'
    && v.buffer instanceof ArrayBuffer
    && Boolean(v.f32) && Boolean(v.u32);
}

function formatRecordColor(rec) {
  const chan = (slot) => {
    const v = readStyleF32(rec, slot);
    return Number.isFinite(v) ? Math.round(clamp01(v) * 255) : 0;
  };
  const r = chan(STYLE_U32.COLOR_R);
  const g = chan(STYLE_U32.COLOR_G);
  const b = chan(STYLE_U32.COLOR_B);
  let a = readStyleF32(rec, STYLE_U32.COLOR_A);
  a = Number.isFinite(a) ? clamp01(a) : 1;
  if (a >= 0.9995) return `rgb(${r}, ${g}, ${b})`;
  return `rgba(${r}, ${g}, ${b}, ${fmtNum(a)})`;
}

const CUSTOM_PROP_NAME_RE = /^--[A-Za-z0-9_-]+$/;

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
function resolveVarTokens(value, scope, depth = 0, active = new Set(), useFallback = false) {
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
function fallbackResolvesConcretely(fallback, scope, depth, active) {
  if (depth > 15) return false;
  const raw = String(fallback ?? '').trim();
  if (!/var\(/i.test(raw)) return false;
  const resolved = resolveVarTokens(raw, scope, depth + 1, active);
  return typeof resolved === 'string' && resolved.trim() !== ''
    && !/var\(/i.test(resolved);
}

function customScopeFor(node, resolverEntry) {
  const scope = new Map();
  const collectFrom = (el) => {
    let decls = [];
    try { decls = collectInlineDecls(el); } catch { decls = []; }
    for (const d of decls) {
      if (d && typeof d.prop === 'string' && d.prop.startsWith('--')) {
        scope.set(d.prop, d.value);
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
  // M910: `parentNode` may be a throwing getter on hostile nodes.
  const parentOf = (n) => {
    try {
      return n && typeof n === 'object' ? n.parentNode : null;
    } catch {
      return null;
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
    for (const [k, v] of resolverEntry.rawCustom) scope.set(String(k), String(v ?? ''));
  }
  collectFrom(node);
  return scope;
}

function resolvedCustomScopeFor(node, resolveStyle) {
  if (resolveStyle === null || resolveStyle === undefined) return null;
  if (typeof resolveStyle === 'object' && typeof resolveStyle.resolveNode === 'function') {
    let entry = null;
    try { entry = readResolverEntry(resolveStyle, node); } catch { entry = null; }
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

function normalizeResolved(raw) {
  if (raw === null || raw === undefined) return null;
  if (isStyleRecord(raw)) {
    const out = { color: formatRecordColor(raw) };
    const op = readStyleF32(raw, STYLE_U32.OPACITY);
    out.opacity = fmtNum(clamp01(Number.isFinite(op) ? op : 1));
    out[RECORD_NORMALIZED] = true;
    return out;
  }
  const source = raw instanceof Map ? Object.fromEntries(raw) : raw;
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

const CUSTOM_PROPS = Symbol('airSvgCustomProps');

function readResolverEntry(resolver, node) {
  if (!resolver || typeof resolver !== 'object') return null;
  let cache;
  try { cache = resolver._cache; } catch { return null; }
  if (!(cache instanceof Map)) return null;
  let entry;
  try { entry = cache.get(node); } catch { return null; }
  return entry && typeof entry === 'object' ? entry : null;
}

function normalizeCascadePropName(prop) {
  let p = String(prop ?? '').trim();
  if (!p) return '';
  if (p.startsWith('--')) return p;
  p = p.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`).toLowerCase();
  if (/^-(?:webkit|moz|ms)-/.test(p)) p = p.replace(/^-(webkit|moz|ms)-/, '');
  return p;
}

function compareCascadeDecl(a, b) {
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

function collectResolverCandidates(resolver, node, knownInlineDecls) {
  const candidates = [];
  let rules = null;
  try { rules = resolver._rules; } catch { rules = null; }
  if (Array.isArray(rules)) {
    for (const rule of rules) {
      if (!rule || typeof rule !== 'object' || !rule.ast) continue;
      let mediaOk = true;
      try { mediaOk = matchesMedia(rule.media, DEFAULT_RESOLVER_VIEWPORT); } catch { mediaOk = false; }
      if (!mediaOk) continue;
      let match = null;
      try { match = matchSelector(rule.ast, node, null); } catch { match = null; }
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

function formatInheritedResetValue(prop, raw) {
  if (raw === null || raw === undefined || !String(raw).trim()) return null;
  if (OPACITY_PROPS.has(prop)) {
    const n = parseOpacityValue(raw);
    return n === null ? null : fmtNum(n);
  }
  return sanitizeResolvedPresentationValue(prop, raw);
}

function resolveInheritedResetValue(resolver, node, prop) {
  const seen = new Set();
  // M910: hostile `parentNode` getters degrade to the initial value.
  const parentOf = (n) => {
    try {
      return n && typeof n === 'object' ? n.parentNode : null;
    } catch {
      return null;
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

function computeResolverResets(resolver, node, entry, candidates) {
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
function computeResolverDirectCascades(entry, candidates) {
  if (!entry || !(entry.effective instanceof Map)) return null;
  const direct = new Set();
  for (const candidate of candidates || []) {
    // M54 round-2: PRESENTATION_PLUS_EXTRA_PROPS membership was previously
    // a fresh `new Set([...])` per element; the frozen list is the set.
    if (PRESENTATION_PLUS_EXTRA_PROPS.includes(candidate.prop)) direct.add(candidate.prop);
  }
  return direct;
}

function readResolverCascaded(entry) {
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

function resolveStyleFor(node, resolveStyle, knownInlineDecls) {
  if (resolveStyle === null || resolveStyle === undefined) return null;
  if (typeof resolveStyle === 'function') {
    // M910: a throwing resolver callback degrades to "no resolved
    // values" for this element instead of aborting the whole subtree.
    try {
      return normalizeResolved(resolveStyle(node));
    } catch {
      return null;
    }
  }
  if (typeof resolveStyle.resolveNode === 'function') {
    let raw;
    try {
      raw = resolveStyle.resolveNode(node);
    } catch {
      return null;
    }
    const base = normalizeResolved(raw);
    const entry = readResolverEntry(resolveStyle, node);
    // M22 hot-path: one resolver-candidate walk serves both the resets
    // and direct-cascade passes (previously collectResolverCandidates ran
    // twice per element — once per helper — and each call re-matched
    // every rule and re-collected the inline declarations). The walk is
    // skipped entirely when the entry has no effective map (both helpers
    // returned null then).
    let candidates = null;
    let candidatesFailed = false;
    if (entry && entry.effective instanceof Map) {
      // The walk always runs when an effective entry exists: resets need
      // it whenever any RESET_CAPABLE prop is still pending, and the M720
      // direct-cascade set needs it unconditionally (a fully-populated
      // effective map still carries direct declarations the bake must
      // honor over inherited values).
      try {
        candidates = collectResolverCandidates(resolveStyle, node, knownInlineDecls);
      } catch {
        candidatesFailed = true;
      }
    }
    const resets = candidatesFailed ? null : computeResolverResets(resolveStyle, node, entry, candidates);
    if (base && base[RECORD_NORMALIZED]) {
      base[RECORD_OPACITY_CASCADE] = Boolean(
        (entry && entry.effective instanceof Map && entry.effective.has('opacity'))
        || (resets !== null && Object.prototype.hasOwnProperty.call(resets, 'opacity')),
      );
    }
    const cascaded = readResolverCascaded(entry);
    const direct = candidatesFailed
      ? null
      : computeResolverDirectCascades(entry, candidates);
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
      merged[CUSTOM_PROPS] = Object.fromEntries(scope);
    }
    if (direct !== null) {
      if (!merged) merged = {};
      merged[RESOLVED_DIRECT_CASCADES] = direct;
    }
    if (resets) {
      if (!merged) merged = {};
      merged[RESOLVED_RESETS] = resets;
    }
    return merged;
  }
  if (typeof resolveStyle.get === 'function') {
    let v;
    try { v = resolveStyle.get(node); } catch { return null; }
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
 * Safe property read for hostile duck-typed nodes (M910): a throwing
 * getter (`node.style`, `node.parentNode`, …) degrades to the fallback
 * instead of propagating out of the serializer. `safeGet` is for plain
 * reads only; structured channels (Maps, resolver caches) keep their
 * own guarded reads.
 */
function safeGet(obj, key) {
  try {
    return obj != null ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Parse a `viewBox` attribute string into `{minX, minY, width, height}`
 * or null. All four numbers must be finite and width/height positive;
 * malformed input (`NaN`, wrong arity, negative size) yields null so
 * callers fall back gracefully instead of emitting `NaN` dimensions.
 */
function parseViewBox(raw) {
  if (typeof raw !== 'string') return null;
  const parts = raw.trim().split(/[\s,]+/).filter(Boolean).map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  if (!(parts[2] > 0) || !(parts[3] > 0)) return null;
  return { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] };
}

const PAR_ALIGN_RE = /^(xMin|xMid|xMax)(YMin|YMid|YMax)$/;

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
function parsePreserveAspectRatio(raw) {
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

function parAlignOffset(align, viewportSize, viewBoxSize) {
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
function allFiniteMatrix(m) {
  return m.every((n) => Number.isFinite(n));
}

function viewportTransform(viewportW, viewportH, viewBox, par) {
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
 * viewBox or the viewport is unusable — never throws. The serializer
 * uses this to bake nested viewport transforms (see serializeElement);
 * hosts may also call it directly for layout/debug.
 */
export function svgViewportTransform(node, viewportW, viewportH) {
  try {
    if (!node || typeof node !== 'object') return null;
    const vb = parseViewBox(attrValueFor(node, 'viewbox'));
    return viewportTransform(viewportW, viewportH, vb, parsePreserveAspectRatio(attrValueFor(node, 'preserveaspectratio')));
  } catch {
    return null;
  }
}

/**
 * Resolve a nested `<svg>`/`<symbol>` viewport size against its parent
 * viewport (M910): absolute lengths (unitless / `px`) pass through,
 * percentages resolve against the parent axis, anything else (missing,
 * `auto`, other units) is null. Both axes must resolve for a baked
 * transform; a single resolved axis falls back to the viewBox aspect.
 */
function resolveNestedViewport(node, parentW, parentH) {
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
 * when unresolvable — never throws.
 */
export function svgNestedViewportSize(node, parentW, parentH) {
  try {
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
  } catch {
    return { width: null, height: null };
  }
}

function fmtMatrixNum(n) {
  if (!Number.isFinite(n)) return '0';
  if (Math.abs(n) < 1e-12) return '0';
  const rounded = Math.round(n * 1e6) / 1e6;
  return String(rounded);
}

function matrixTransformAttr(m) {
  return `matrix(${fmtMatrixNum(m[0])} ${fmtMatrixNum(m[1])} ${fmtMatrixNum(m[2])} ${fmtMatrixNum(m[3])} ${fmtMatrixNum(m[4])} ${fmtMatrixNum(m[5])})`;
}

function attrValueFor(node, lowerName) {
  if (node && typeof node.getAttribute === 'function') {
    try {
      const v = node.getAttribute(lowerName);
      if (typeof v === 'string') return v;
      if (v !== null && v !== undefined) return String(v);
    } catch { /* fall through to attribute maps */ }
  }
  const maps = [];
  // M910: hostile `_attrs`/`attributes` getters degrade to no maps.
  try {
    if (node && node._attrs instanceof Map) maps.push(node._attrs);
  } catch { /* skip hostile getter */ }
  try {
    if (node && node.attributes instanceof Map) maps.push(node.attributes);
  } catch { /* skip hostile getter */ }
  for (const map of maps) {
    for (const [k, v] of map) {
      if (String(k).toLowerCase() === lowerName) return v == null ? '' : String(v);
    }
  }
  if (node && node.attributes && typeof node.attributes === 'object'
    && !(node.attributes instanceof Map)) {
    for (const k of Object.keys(node.attributes)) {
      if (String(k).toLowerCase() === lowerName) {
        const v = node.attributes[k];
        return v == null ? '' : String(v);
      }
    }
  }
  return null;
}

function parseSvgLengthAttr(value) {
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
function parseCssLengthPx(text, rootFontSize) {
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

function recordLengthPx(record, unitSlot, rootFontSize) {
  let unit;
  let value;
  try {
    unit = readStyleU32(record, unitSlot);
    value = readStyleF32(record, unitSlot + 1);
  } catch { return null; }
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (unit === UNIT.PX) return n;
  if ((unit === UNIT.REM || unit === UNIT.EM)
    && typeof rootFontSize === 'number' && Number.isFinite(rootFontSize) && rootFontSize > 0) {
    return n * rootFontSize;
  }
  return null;
}

function cssWidthFromRaw(raw, rootFontSize) {
  if (isStyleRecord(raw)) {
    let unit = null;
    try { unit = readStyleU32(raw, STYLE_U32.WIDTH_U); } catch { return null; }
    if (unit === UNIT.AUTO || unit === UNIT.NONE) return null;
    const px = recordLengthPx(raw, STYLE_U32.WIDTH_U, rootFontSize);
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

export function svgCssWidthPxOf(node, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const resolveStyle = opts.resolveStyle === undefined ? null : opts.resolveStyle;
  const rootFontSize = opts.rootFontSize;
  if (!node || typeof node !== 'object' || safeGet(node, 'nodeType') !== 1) {
    return { kind: 'none', value: null };
  }
  // 1. StyleRecord / resolver channels (same sources rootEffectiveColor reads).
  if (resolveStyle !== null && resolveStyle !== undefined) {
    let raw = null;
    try {
      if (typeof resolveStyle === 'function') {
        raw = resolveStyle(node);
        const fromRaw = cssWidthFromRaw(raw, rootFontSize);
        if (fromRaw) return fromRaw;
      }
      else if (typeof resolveStyle.resolveNode === 'function') {
        raw = resolveStyle.resolveNode(node);
        if (raw === null || raw === undefined) {
          // The live bridge returns the record from the assembly node; a
          // resolver without a paired entry may still expose the width
          // through its cascaded effective map.
          const entry = readResolverEntry(resolveStyle, node);
          if (entry && entry.effective instanceof Map && entry.effective.has('width')) {
            const v = entry.effective.get('width');
            if (typeof v === 'string' && v.trim()) {
              const px = parseCssLengthPx(v.trim(), rootFontSize);
              return px !== null
                ? { kind: 'px', value: px }
                : { kind: 'unconvertible', value: null };
            }
          }
        } else if (isStyleRecord(raw)) {
          const fromRaw = cssWidthFromRaw(raw, rootFontSize);
          if (fromRaw) return fromRaw;
        } else if (raw && typeof raw === 'object') {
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
      } else if (typeof resolveStyle.get === 'function') {
        raw = resolveStyle.get(node);
        if (isStyleRecord(raw)) {
          const fromRaw = cssWidthFromRaw(raw, rootFontSize);
          if (fromRaw) return fromRaw;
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
      }
    } catch { /* fall through to inline style */ }
  }
  // 2. Inline style declaration (node.style string/object, then the style
  // attribute maps — the same precedence collectInlineDecls uses).
  let decls = [];
  try { decls = collectInlineDecls(node); } catch { decls = []; }
  const win = winningInlineDecl(decls, 'width');
  if (win && typeof win.value === 'string' && win.value.trim()) {
    const px = parseCssLengthPx(win.value.trim(), rootFontSize);
    return px !== null
      ? { kind: 'px', value: px }
      : { kind: 'unconvertible', value: null };
  }
  return { kind: 'none', value: null };
}

export function mergeCustomPropsIntoScope(scope, customProps) {
  if (!scope || typeof scope.set !== 'function') return scope;
  if (customProps === null || customProps === undefined) return scope;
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
  } catch {
    parent = null;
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
function rootScopePieces(node, resolveStyle, options) {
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
  let resolved = null;
  try { resolved = resolveStyleFor(node, resolveStyle); } catch { resolved = null; }
  let inlineDecls = [];
  try { inlineDecls = sanitizeStyleDecls(collectInlineDecls(node)); } catch { inlineDecls = []; }
  const declIndex = buildDeclIndex(inlineDecls);
  let attrs;
  try { attrs = buildAttrMap(node, ctx); } catch { attrs = new Map(); }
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

function rootColorFromPieces(pieces) {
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

function rootFillFromPieces(pieces, node, options, overrideColorRaw, knownColor) {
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
  let resolved;
  try {
    resolved = resolveStyleFor(node, resolveStyle);
  } catch (err) {
    return `!err:${err && err.message ? err.message : String(err)}`;
  }
  if (!resolved) return '';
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

function normalizeColorCandidate(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s) return null;
  const l = s.toLowerCase();
  if (l === 'inherit' || l === 'unset' || l === 'currentcolor') return l;
  if (l === 'initial') return 'initial';
  return sanitizeCssPaintValue(s);
}

function serializeStyleElement(node, ctx, tag) {
  let rawText = '';
  // M54 round-2: collect the inline declarations once (the scope copy
  // and the emitted style attribute both read them).
  const styleDecls = sanitizeStyleDecls(collectInlineDecls(node));
  for (const child of childrenOf(node)) {
    if (child && child.nodeType === 3) rawText += textDataOf(child);
  }
  // M830: substitute concretely-resolvable var() tokens against the
  // scope in effect at this <style> element (boot scope above the svg
  // root + ancestors' custom props down to here + this element's own
  // inline customs — the same scope element serialization would use).
  // Layering with the paint-fallback rewrite: var substitution runs
  // first (a substituted paint value is then fallback-checked), and the
  // external-url fallback recovery still applies to anything left.
  const styleScope = new Map(ctx.varScope || undefined);
  for (const d of styleDecls) {
    if (d.prop.startsWith('--')) styleScope.set(d.prop, d.value);
  }
  const text = rewriteStylePaintFallbacks(rewriteStyleVarTokens(xmlSafeText(rawText), styleScope));
  const decoded = decodeCssForScan(text);
  if (/@import\b/i.test(decoded)
    || /expression\s*\(/i.test(decoded)
    || /(?:javascript|vbscript|livescript)\s*:/i.test(decoded)
    || /(?:^|[;{}\s])(?:behavior|-moz-binding|binding)\s*:/i.test(decoded)) {
    return '';
  }
  const scan = scanCssUrls(decoded);
  if (scan.malformed) return '';
  for (const u of scan.urls) {
    if (!isSafeStyleUrlTarget(u.target)) return '';
  }
  if (!cssResourceFunctionsAreSafe(decoded)) return '';
  const attrs = buildAttrMap(node, ctx);
  const decls = styleDecls;
  let attrStr = '';
  for (const entry of attrs.values()) {
    attrStr += ` ${entry.name}="${escapeAttr(entry.value)}"`;
  }
  if (decls.length > 0) attrStr += ` style="${escapeAttr(formatDecls(decls))}"`;
  if (!text.trim()) return `<${tag}${attrStr}></${tag}>`;
  return `<${tag}${attrStr}>${escapeText(text)}</${tag}>`;
}

function serializeChildNode(node, ctx, inheritedColor, depth, ancestors) {
  if (!node || typeof node !== 'object') return '';
  if (node.nodeType === 3) return escapeText(textDataOf(node));
  if (node.nodeType === 1) {
    // M1007: `display: none` on an ancestor (inline style or a matching
    // host stylesheet rule already resolved/baked on the ancestor)
    // generates no boxes for the subtree, so the descendant is omitted
    // without resolving it — a child cannot re-show itself. The flag is
    // set by serializeElement on `ctx` for its own subtree only.
    if (ctx.displayNoneDepth > 0) return '';
    return serializeElement(node, ctx, inheritedColor, depth, ancestors, false);
  }
  if (node.nodeType === 11 || node.nodeType === 9) {
    if (depth > MAX_DEPTH) {
      throw new RangeError(`serializeSvgNode: subtree exceeds max depth ${MAX_DEPTH}`);
    }
    if (ancestors.has(node)) {
      throw new TypeError('serializeSvgNode: cyclic subtree detected');
    }
    ancestors.add(node);
    let s = '';
    try {
      for (const c of childrenOf(node)) {
        s += serializeChildNode(c, ctx, inheritedColor, depth + 1, ancestors);
      }
    } finally {
      ancestors.delete(node);
    }
    return s;
  }
  return '';
}

function applyRootDim(attrs, name, optValue, derivedValue) {
  const existing = attrs.get(name);
  if (optValue !== null && optValue !== undefined) {
    if (existing) existing.value = optValue;
    else attrs.set(name, { name, value: optValue });
  } else if (!existing && derivedValue !== null && derivedValue !== undefined) {
    attrs.set(name, { name, value: derivedValue });
  }
}

function authoredOpacityOverrideNeeded(declIndex, attrs, computed) {
  const winner = winnerOf(declIndex, 'opacity');
  if (winner) {
    const parsed = parseOpacityValue(winner.value);
    if (parsed === null || Math.abs(parsed - computed) > 0.0005) return true;
  }
  const attr = attrs.get('opacity');
  if (attr) {
    const parsed = parseOpacityValue(attr.value);
    if (parsed === null || Math.abs(parsed - computed) > 0.0005) return true;
  }
  return false;
}

function inlineSuppliesPaintValue(declIndex, prop, resolvedValue) {
  const winner = winnerOf(declIndex, prop);
  if (!winner) return false;
  const a = winner.value.trim();
  const b = resolvedValue.trim();
  if (a === b) return true;
  return a.toLowerCase() === 'currentcolor' && b.toLowerCase() === 'currentcolor';
}

function serializeElement(node, ctx, inheritedColor, depth, ancestors, isRoot) {
  const lower = tagLowerOf(node);
  if (DROP_TAGS.has(lower)) return '';
  if (depth > MAX_DEPTH) {
    throw new RangeError(`serializeSvgNode: subtree exceeds max depth ${MAX_DEPTH}`);
  }
  if (ancestors.has(node)) {
    throw new TypeError('serializeSvgNode: cyclic subtree detected');
  }
  const tagInfo = resolveElementTag(node);
  if (!tagInfo) return '';
  if (lower === 'style') return serializeStyleElement(node, ctx, tagInfo.tag);

  // M54 round-2: collect the inline declarations once and hand them to
  // resolveStyleFor's candidate walk (it re-collected the same style
  // before); sanitizeStyleDecls copies, so the raw list stays intact for
  // the cascade comparison exactly as collectInlineDecls returned it.
  const rawInlineDecls = collectInlineDecls(node);
  const resolved = resolveStyleFor(node, ctx.resolveStyle, rawInlineDecls);
  const inlineDecls = sanitizeStyleDecls(rawInlineDecls);
  const declIndex = buildDeclIndex(inlineDecls);
  const attrs = buildAttrMap(node, ctx);

  // M742: var() scope for this element. Precedence low→high: ancestor
  // scopes above the svg root (bootstrapped once from inline styles on the
  // parent chain), ctx scope inherited from ancestors, resolver-entry
  // rawCustom, inline custom declarations on this element, plain-object
  // custom props from a function/Map resolveStyle. Unresolvable var()
  // tokens keep their authored form (see resolveVarTokens).
  // M22 hot-path: copy the inherited scope lazily — most elements declare
  // no custom properties of their own and nothing resolves var(), so the
  // per-element Map copy (and parent->child Map churn) is skipped until a
  // var() token or an own custom declaration actually needs it. ctx.varScope
  // is only ever read (resolveVarTokens / buildStyleScope) once set here,
  // and serializeStyleElement copies it again before adding its own.
  let varScope = ctx.varScope || null;
  const ownCustomDecls = declIndex.hasCustom
    ? inlineDecls.filter((d) => d.prop.startsWith('--'))
    : null;
  const ensureVarScope = () => {
    if (varScope === null || varScope === ctx.varScope) {
      varScope = new Map(varScope || undefined);
    }
    if (resolved && resolved[CUSTOM_PROPS] && typeof resolved[CUSTOM_PROPS] === 'object') {
      for (const [k, v] of Object.entries(resolved[CUSTOM_PROPS])) varScope.set(k, v);
    }
    if (ownCustomDecls) {
      for (const d of ownCustomDecls) varScope.set(d.prop, d.value);
    }
    return varScope;
  };
  const hasVarScopeInputs = ownCustomDecls !== null
    || (resolved && resolved[CUSTOM_PROPS] && typeof resolved[CUSTOM_PROPS] === 'object');
  if (hasVarScopeInputs) ensureVarScope();
  const resolveVarsIn = (value) => {
    if (typeof value !== 'string' || !/var\(/i.test(value)) return typeof value === 'string' ? value : value;
    const out = resolveVarTokens(value, varScope);
    return out === null ? value : out;
  };
  // M742-r2 P2-2: opacity-family values parse as numbers, so a
  // `var(--missing, 0.75)` literal fallback substitutes here (the
  // strict token resolver) even though paint attributes keep the
  // authored token per the P2-2 preservation contract.
  const resolveOpacityVarsIn = (value) => (typeof value === 'string' && /var\(/i.test(value)
    ? resolveVarTokens(value, varScope, 0, new Set(), true)
    : value);

  const inlineColor = lastValueOf(declIndex, 'color');
  const attrColor = attrs.has('color') ? attrs.get('color').value : null;
  const rootOverride = isRoot && ctx.overrideColor !== null && ctx.overrideColor !== undefined
    ? ctx.overrideColor
    : null;
  // M910: `<use>` shadow inheritance. A referenced element's own
  // `currentColor` paint resolves in the use element's color context
  // (SVG2 shadow-tree inheritance), not the definition site's. The
  // serializer is single-pass source-order, so it cannot know the
  // use-instance color when it reaches a `<defs>` definition that
  // appears earlier. Solution: when a `<use>` contributes a concrete
  // color that differs from the definition-site effective color, emit
  // the use element's color as a `color` presentation attribute on the
  // use element itself. Standalone viewers then re-resolve the shadow
  // tree's `currentColor` against the use-instance color, matching
  // native rendering, while the definition keeps its source-order
  // bake for direct rendering. The `color` attribute is only emitted
  // when the use element does not already carry one (authored or
  // resolved), so explicit colors are never clobbered.
  const isUseElement = lower === 'use';
  let effectiveColor = inheritedColor;
  // M720: an inherited-only resolver `color` must not outrank an authored
  // `color` attribute on this element (attribute beats inheritance); only a
  // direct pin (or plain-object/Map/record value, where no direct set
  // exists) outranks it.
  const directCascades = resolved && resolved[RESOLVED_DIRECT_CASCADES] instanceof Set
    ? resolved[RESOLVED_DIRECT_CASCADES]
    : null;
  const colorFromResolver = resolved && resolved.color !== undefined
    ? normalizeColorCandidate(resolveVarsIn(resolved.color))
    : null;
  const inheritedOnlyColor = colorFromResolver !== null
    && directCascades !== null
    && !directCascades.has('color')
    && normalizeColorCandidate(attrColor) !== null;
  let ownColor = rootOverride !== null
    ? normalizeColorCandidate(rootOverride)
    : (inheritedOnlyColor ? null : colorFromResolver);
  if (rootOverride === null) {
    if (ownColor === null) ownColor = normalizeColorCandidate(resolveVarsIn(inlineColor));
    if (ownColor === null) ownColor = normalizeColorCandidate(resolveVarsIn(attrColor));
  }
  if (ownColor !== null) {
    if (ownColor === 'inherit' || ownColor === 'unset' || ownColor === 'currentcolor') {
      effectiveColor = inheritedColor;
    } else if (ownColor === 'initial') {
      effectiveColor = DEFAULT_COLOR;
    } else {
      effectiveColor = ownColor;
    }
  }

  // M910 `<use>` shadow color: a concrete use-instance color that came
  // from the use element's own cascade (resolver direct pin, inline
  // style, or color attribute) must ride on the emitted `<use>` so the
  // shadow tree re-resolves `currentColor` there in standalone viewers.
  // Inherited-only color (no own declaration) needs no emission: the
  // definition-site bake already used that same inherited chain... except
  // when the definition sits under a different ancestor — in that case
  // the use element's effectiveColor (which already walked its own
  // ancestor chain) IS the correct shadow color, so emit it whenever it
  // differs from the inheritedColor the definition would have seen.
  // The emission is suppressed when the element already carries a color
  // attribute/inline declaration that will be emitted verbatim.
  const useShadowColor = isUseElement
    && effectiveColor !== inheritedColor
    && typeof effectiveColor === 'string'
    && effectiveColor
    && effectiveColor !== DEFAULT_COLOR
    ? effectiveColor
    : (isUseElement && ownColor !== null && effectiveColor !== DEFAULT_COLOR
      ? effectiveColor
      : null);

  // M1393: paint values that carry color alpha (a CSS `fill: currentColor`
  // resolved against a translucent root color, or a resolved external
  // `fill: rgba(...)`) keep an opaque rgb() carrier; the alpha is recorded
  // per element and folded into the paired *-opacity channel below. Authored
  // attribute / inline-style rgba paints without currentColor are untouched.
  const syntheticPaintAlpha = new Map();
  const bakePaintChannel = (prop, value, splitResolvedAlpha) => {
    const src = String(value ?? '');
    if (PAINT_ALPHA_PROPS[prop] === undefined) return bakeCurrentColor(src, effectiveColor);
    const baked = bakeCurrentColor(src, effectiveColor);
    const fromCurrentColor = /currentcolor/i.test(src) && baked !== src;
    if (!fromCurrentColor && splitResolvedAlpha !== true) return baked;
    const split = splitOpaquePaintColor(baked);
    if (split === null) return baked;
    syntheticPaintAlpha.set(prop, split.alpha);
    return split.opaque;
  };

  const resets = resolved && resolved[RESOLVED_RESETS] ? resolved[RESOLVED_RESETS] : null;
  const overrides = new Map();
  if (resolved) {
    for (const prop of PRESENTATION_PLUS_EXTRA_PROPS) {
      let v = resolved[prop];
      if (resets
        && Object.prototype.hasOwnProperty.call(resets, prop)
        && (v === null || v === undefined || resolved[RECORD_NORMALIZED])) {
        v = resets[prop];
      }
      if (v === null || v === undefined) continue;
      if (OPACITY_PROPS.has(prop)) {
        // M830: strict substitution (literal fallbacks consumed), mirroring
        // the authored-attribute/inline opacity paths — the non-strict
        // resolver parse dropped `var(--o, 0.7)` entirely.
        const n = parseOpacityValue(resolveOpacityVarsIn(v));
        if (n === null) continue;
        if (prop === 'opacity'
          && resolved[RECORD_NORMALIZED]
          && n >= 0.9995) {
          if (resolved[RECORD_OPACITY_CASCADE] !== true) continue;
          if (!authoredOpacityOverrideNeeded(declIndex, attrs, n)) continue;
        }
        v = fmtNum(n);
      } else {
        // M830: numeric/length props substitute strictly (literal
        // fallbacks consumed) for the same standalone reason as opacity;
        // paint props keep the non-strict P2-2 authored-token contract.
        const safe = sanitizeResolvedPresentationValue(
          prop,
          STRICT_VAR_PROPS.has(prop) ? resolveOpacityVarsIn(v) : resolveVarsIn(v),
        );
        if (safe === null) continue;
        if (prop === 'color' && inheritedOnlyColor) continue;
        // M720: an inherited-only cascade value must not clobber an
        // authored presentation attribute (attribute beats inheritance).
        // A direct rule/inline pin (recorded in RESOLVED_DIRECT_CASCADES)
        // still wins; plain-object/Map/record values carry no direct set
        // and always win, as before.
        if (prop !== 'color'
          && INHERITABLE_BAKE_PROPS.has(prop)
          && directCascades !== null
          && !directCascades.has(prop)
          && attrs.has(prop)) {
          continue;
        }
        if (prop !== 'color' && inlineSuppliesPaintValue(declIndex, prop, safe)) {
          const attrEntry = attrs.get(prop);
          if (!attrEntry || attrEntry.value.trim() === safe) continue;
        }
        v = PAINT_ALPHA_PROPS[prop] !== undefined
          ? bakePaintChannel(prop, safe, true)
          : bakeCurrentColor(safe, effectiveColor);
      }
      if (v === '') continue;
      overrides.set(prop, v);
    }
  }
  if (rootOverride !== null) {
    overrides.set('color', bakeCurrentColor(rootOverride, effectiveColor));
  } else if (useShadowColor !== null
    && !overrides.has('color')
    && !attrs.has('color')
    && lastValueOf(declIndex, 'color') === null) {
    // M910: carry the use-instance color onto the emitted `<use>` (see
    // the useShadowColor note above). Only when nothing else already
    // emits a color for this element.
    overrides.set('color', bakeCurrentColor(useShadowColor, effectiveColor));
  }
  // M982: with no resolver override for a presentation prop, a winning
  // inline declaration outranks a stale authored presentation attribute
  // in the true cascade (inline style > presentation attribute, which
  // has author-origin specificity 0). Emitting both carried the stale
  // attribute into a standalone markup whose decoder must re-apply
  // that priority (line icons relying on `style="fill:none"` over a
  // stray `fill="blue"` attribute painted filled wherever the host did
  // not cascade). Fold the winning inline value into the attribute when
  // it sanitizes as a presentation value, keep the inline declaration
  // verbatim, and drop it when the inline value cannot be carried as an
  // attribute (unresolvable var(), url() fallbacks, keywords) — the
  // inline declaration alone then carries the true value. This runs
  // only for direct presentation attributes the standalone viewer
  // understands (CSS_PRESENTATION_ATTRS plus the M720 keyword set);
  // `color`/`opacity` keep the resolver/override paths above, and a
  // resolver reset/override for the prop already handled it.
  // M54 round-2: INLINE_ATTR_FOLD_PROPS is the module-level list.
  for (const prop of INLINE_ATTR_FOLD_PROPS) {
    if (prop === 'color' || prop === 'opacity') continue;
    if (overrides.has(prop)) continue;
    const attrEntry = attrs.get(prop);
    if (!attrEntry) continue;
    const winner = winnerOf(declIndex, prop);
    if (!winner) continue;
    // M982: fold only the *concrete* winning inline value. A `var()`
    // token the scope cannot resolve, or a paint-server value whose
    // emitted inline form recovers a fallback (`url(ext) #f80` ->
    // `#f80`) while the raw winner does not sanitize as-is, keeps both
    // carriers authored: in the standalone output the inline
    // declaration still outranks the attribute, and the earlier
    // channels (BAKE_PROPS literal rewrite, strict substitution on
    // numeric props, paint-fallback recovery) have already aligned
    // each carrier with what the viewer will compute. Folding the raw
    // winner in those cases would instead plant a value the inline
    // channel deliberately did not emit (e.g. folding `currentColor`
    // over `url(#grad)`).
    const rawWinner = String(winner.value ?? '').trim();
    // M982 r2 (P2-1): a CSS-wide keyword winner (`fill: inherit`,
    // `stroke-width: initial`, …) must never fold into the presentation
    // attribute. A presentation attribute is not a declaration carrier
    // for wide keywords — decoders that drop the invalid attribute value
    // fall back to the property initial (black fill) instead of
    // inheriting, and the serializer's own reset machinery (resolver
    // `RESOLVED_RESETS` / paint-fallback handling) already resolves
    // these when a resolver is present. Leave both carriers authored
    // exactly as base: the inline declaration resolves in the
    // standalone viewer. The check runs on the raw winner and also on
    // a `var()`-substituted result, since a custom property can carry
    // a wide keyword (`--p: inherit`).
    if (PAINT_FALLBACK_WIDE_KEYWORDS.has(rawWinner.toLowerCase())) continue;
    let strictSub = null;
    let strictConcrete = false;
    if (/var\(/.test(rawWinner)) {
      strictSub = resolveOpacityVarsIn(rawWinner).trim();
      if (/var\(/.test(strictSub)) continue;
      // The strict pass only "succeeded" when it actually substituted;
      // an untouched token (defensive re-check above) still continues.
      if (strictSub !== rawWinner) strictConcrete = true;
    }
    if (isPaintServerProp(prop)
      && recoverPaintServerFallback(rawWinner) !== null
      && sanitizeCssPaintValue(rawWinner) === null) {
      continue;
    }
    // M982 r2 (P2-2): for STRICT_VAR_PROPS and the opacity family the
    // inline channel substitutes literal fallbacks strictly
    // (`resolveOpacityVarsIn`); folding the non-strict result kept the
    // stale attribute (`stroke-width="9"` + `stroke-width: 2`), the
    // exact carrier split the fold exists to remove. Fold the strict
    // value instead. Paint props keep the non-strict P2-2
    // authored-token contract.
    const isStrictFold = STRICT_VAR_PROPS.has(prop) || OPACITY_PROPS.has(prop);
    const substituted = isStrictFold && strictConcrete
      ? strictSub
      : resolveVarsIn(rawWinner);
    if (/var\(/.test(substituted)) continue;
    if (PAINT_FALLBACK_WIDE_KEYWORDS.has(substituted.toLowerCase())) continue;
    // M982: a currentColor-shaped winner belongs to the BAKE channels
    // (standalone-token bake in each carrier, P2-2 pinned contract):
    // folding the baked color over a paint-server attribute would
    // clobber a `url(#…)` reference the pin preserves.
    if (/currentcolor/i.test(substituted)) continue;
    // M982 r2 (P2-3): never fold a winner that fails its value domain
    // (bogus `fill-opacity`/`stroke-width` idents). The paint sanitizer
    // accepts any balanced ident, so both carriers agreeing on an
    // invalid value is worse than keeping the valid authored carrier
    // for the standalone decoder to fall back on.
    if (OPACITY_PROPS.has(prop)) {
      if (parseOpacityValue(substituted) === null) continue;
    } else if (STRICT_VAR_PROPS.has(prop)) {
      if (!isValidStrictFoldValue(prop, substituted)) continue;
    }
    const folded = sanitizeResolvedPresentationValue(prop, substituted);
    if (folded !== null) {
      // Opacity-family folds go through the numeric clamp so the
      // attribute carries the same [0,1] value the inline channel
      // emits (`2` -> `1`, `50%` -> `0.5`).
      attrEntry.value = OPACITY_PROPS.has(prop)
        ? fmtNum(parseOpacityValue(substituted))
        : bakePaintChannel(prop, folded, false);
    } else {
      attrs.delete(prop);
    }
  }
  // M1007 (svgcsscascade): compute the cascaded hide/opacity state of THIS
  // element, in true cascade order, so a host stylesheet rule such as
  // `.hud-icon .sound-off { opacity: 0 }` takes effect in standalone output.
  // Channels, highest first: an `!important` resolver/inline winner, then
  // the winning inline style declaration, then a matching stylesheet rule
  // (the `overrides` bake from resolveStyle), then the presentation
  // attribute. The `overrides` map already encodes rule > attribute (with
  // inherited-only values suppressed for inherited props), so the inline
  // winner must outrank it — but a bare StyleRecord's default opacity of 1
  // must not (the M720 RECORD_OPACITY_CASCADE guard keeps that contract).
  // `display: none` omits the whole subtree in a browser (no child can
  // re-show it); `visibility: hidden` hides paint but a descendant may
  // override with `visible`, so only `display` (and effective opacity 0,
  // which already paints nothing and must not depend on viewer support
  // for group opacity) omit nodes outright. `visibility` needs no fold:
  // the resolver bake above already emits it as a presentation attribute.
  // Precedence mirrors the bake contract above: a resolver-supplied value
  // (`overrides`, which for a real StyleResolver is the fully cascaded
  // computed style — stylesheet rules, `!important` and the inline style
  // already ordered by the resolver) is the baked value and wins; the
  // winning inline declaration is next (it outranks the presentation
  // attribute, author-origin specificity 0); the attribute is last. Wide
  // keywords and unresolvable var() tokens never decide visibility here.
  if (!isRoot) {
    // `display` is carried as a presentation attribute by the M720 bake,
    // and that pin (a Map/plain-object `display: 'none'` value baked onto
    // an authored `display` attribute) must survive verbatim. A real
    // element is omitted only when a *stylesheet/inline CSS* value — the
    // resolver override when the resolveStyle source is a real
    // StyleResolver (its `effective` map already ordered rules, inline
    // style and `!important`), or a winning inline declaration — computes
    // to `none`. A plain-object/Map/function resolveStyle value has no
    // cascade provenance, so its `display: none` keeps the authored
    // attribute bake instead of deleting the element. Opacity 0 omits
    // from any carrier: `opacity` IS a presentation attribute and group
    // opacity 0 paints nothing in any viewer.
    let omitForDisplay = false;
    if (overrides.has('display') && overrides.get('display').toLowerCase() === 'none') {
      const isResolverObject = resolved
        && (resolved[RESOLVED_DIRECT_CASCADES] instanceof Set
          || resolved[RESOLVED_RESETS] !== null && resolved[RESOLVED_RESETS] !== undefined
          || resolved[RECORD_NORMALIZED] !== true && resolved[CUSTOM_PROPS] !== undefined
          && ctx.resolveStyle !== null && ctx.resolveStyle !== undefined
          && typeof ctx.resolveStyle.resolveNode === 'function');
      if (isResolverObject) omitForDisplay = true;
    }
    if (!omitForDisplay && !overrides.has('display')) {
      // M54 round-2: the former computedKeyword('display') evaluated
      // overrides first, then the inline winner (var-substituted, wide
      // keywords rejected), then the authored attribute — but the
      // `winnerOf(...'display') !== null` conjunct below restricts the
      // omit to the inline channel anyway, so the attribute-only read
      // was unreachable (no winner implies no omit). Evaluate only the
      // inline winner's substituted value; identical verdicts.
      const displayWinner = winnerOf(declIndex, 'display');
      if (displayWinner !== null) {
        const raw = String(displayWinner.value ?? '').trim();
        if (!PAINT_FALLBACK_WIDE_KEYWORDS.has(raw.toLowerCase())) {
          const substituted = resolveVarsIn(raw).trim();
          if (!/var\(/.test(substituted)
            && !PAINT_FALLBACK_WIDE_KEYWORDS.has(substituted.toLowerCase())
            && substituted.toLowerCase() === 'none') {
            omitForDisplay = true;
          }
        }
      }
    }
    if (omitForDisplay) return '';
    // M54 round-2: the former computedOpacity() with identical channel
    // order (resolver override, inline winner, authored attribute)
    // inlined — it was called exactly once here, returning the first
    // parsed value (an explicit 1 included); a null sentinel mirrors
    // that early-return exactly.
    let computedOpacityValue = null;
    if (overrides.has('opacity')) {
      const parsed = parseOpacityValue(overrides.get('opacity'));
      if (parsed !== null) computedOpacityValue = parsed;
    }
    if (computedOpacityValue === null) {
      const opacityWinner = winnerOf(declIndex, 'opacity');
      let viaInline = null;
      if (opacityWinner) {
        const raw = String(opacityWinner.value ?? '').trim();
        if (!PAINT_FALLBACK_WIDE_KEYWORDS.has(raw.toLowerCase())) {
          viaInline = parseOpacityValue(resolveOpacityVarsIn(raw));
        }
      }
      if (viaInline !== null) computedOpacityValue = viaInline;
      else {
        const attrEntry = attrs.get('opacity');
        if (attrEntry) {
          const parsedAttr = parseOpacityValue(resolveOpacityVarsIn(attrEntry.value));
          if (parsedAttr !== null) computedOpacityValue = parsedAttr;
        }
      }
    }
    if (computedOpacityValue === 0) return '';
  }
  let finalInlineDecls = inlineDecls;
  if (overrides.size > 0) {
    finalInlineDecls = finalInlineDecls.filter((d) => !overrides.has(d.prop.toLowerCase()));
  }
  // M22 hot-path: index the *final* (post-override-filter) declarations
  // before the rewrite below, because the paint-state fold and the root
  // color emission read winners from finalInlineDecls, not inlineDecls.
  // Subsequent .map builds new decl objects, so the index stays valid as
  // a winner *lookup* (the fold mutates value on the final objects and
  // re-resolves by prop name, never by object identity).
  finalInlineDecls = finalInlineDecls.map((d) => {
    const propLower = d.prop.toLowerCase();
    // M742: resolve var() in inline paint/color declarations before the
    // currentColor bake so `fill: var(--ink)` / `fill: var(--ink, currentColor)`
    // become concrete in standalone markup; tokens with no in-scope value
    // keep their authored form (resolveVarTokens preserves them).
    if (BAKE_PROPS.has(propLower)) {
      const safeInline = sanitizeResolvedPresentationValue(propLower, resolveVarsIn(d.value));
      if (safeInline === null) return null;
      return { prop: d.prop, value: bakePaintChannel(propLower, safeInline, false), important: d.important };
    }
    // M742-r2 P2-2: inline opacity-family declarations get the same
    // substitution plus a numeric clamp, clamped to the same [0,1]
    // domain the resolver path uses; tokens that stay unresolvable
    // (and sanitize) keep their authored form. Opacity values are
    // numeric-parsed rather than paint-sanitized, so a literal
    // fallback (`var(--o, 0.5)`) substitutes here even though paint
    // attributes keep the authored token (see fallbackResolvesConcretely).
    // Non-OPACITY_PROPS declarations keep the pre-M742 pass-through.
    if (OPACITY_PROPS.has(propLower) && /var\(/i.test(d.value)) {
      const sub = resolveOpacityVarsIn(d.value);
      const n = parseOpacityValue(sub);
      if (n !== null) {
        return { prop: d.prop, value: fmtNum(n), important: d.important };
      }
      if (/var\(/i.test(sub) && sanitizeCssDeclarationValue(sub) !== null) {
        return { prop: d.prop, value: sub, important: d.important };
      }
      return null;
    }
    // M830: inline declarations for numeric/length presentation props
    // (`stroke-width: var(--w)`, `font-size: var(--fs, 14px)`) get the
    // opacity-family treatment — strict substitution so a scope that
    // only exists via `options.customProps`/resolver rawCustom still
    // bakes concretely; an unresolvable token keeps its authored form
    // (it sanitizes) instead of dropping the declaration.
    if (STRICT_VAR_PROPS.has(propLower) && /var\(/i.test(d.value)) {
      const sub = resolveOpacityVarsIn(d.value);
      if (sub !== d.value && sanitizeCssDeclarationValue(sub) !== null) {
        return { prop: d.prop, value: sub.trim(), important: d.important };
      }
      if (sanitizeCssDeclarationValue(sub) === null) return null;
      return { prop: d.prop, value: sub, important: d.important };
    }
    return d;
  }).filter((d) => d !== null);
  const finalDeclIndex = buildDeclIndex(finalInlineDecls);

  for (const propName of BAKE_PROPS_LIST) {
    const entry = attrs.get(propName);
    if (entry && !overrides.has(propName)) {
      const safeAttr = sanitizeResolvedPresentationValue(propName, resolveVarsIn(entry.value));
      if (safeAttr === null) attrs.delete(propName);
      else entry.value = bakePaintChannel(propName, safeAttr, false);
    }
  }
  // M742-r2 P2-2: authored opacity presentation attributes
  // (`opacity="var(--o)"`, `fill-opacity="var(--fo, 0.4)"`, …) carry the
  // same var() tokens as the paint attributes above but historically
  // passed through untouched because only BAKE_PROPS attrs were
  // resolved. Substitute against this element's scope and clamp to a
  // number when the substitution is concrete; keep the authored token
  // when it stays unresolvable (a following resolver/inline override
  // still wins via `overrides`). The loop runs before `overrides` are
  // applied below, so a resolved value never clobbers a resolver bake.
  for (const propName of OPACITY_PROPS) {
    const entry = attrs.get(propName);
    if (!entry || overrides.has(propName)) continue;
    if (!/var\(/i.test(entry.value)) continue;
    const sub = resolveOpacityVarsIn(entry.value);
    const n = parseOpacityValue(sub);
    if (n !== null) {
      entry.value = fmtNum(n);
    } else if (!/var\(/i.test(sub) || sanitizeCssPaintValue(sub) === null) {
      attrs.delete(propName);
    } else {
      entry.value = sub;
    }
  }
  // M830: the same strict substitution for authored numeric/length
  // presentation attributes (`stroke-width="var(--w)"` and friends).
  // A substitution that no longer sanitizes drops the attribute (the
  // opacity loop's fail-closed shape); an unresolvable token keeps its
  // authored form.
  for (const propName of STRICT_VAR_PROPS) {
    const entry = attrs.get(propName);
    if (!entry || overrides.has(propName)) continue;
    if (!/var\(/i.test(entry.value)) continue;
    const sub = resolveOpacityVarsIn(entry.value);
    if (sub !== entry.value && sanitizeCssPaintValue(sub) !== null) {
      entry.value = sub.trim();
    } else if (sanitizeCssPaintValue(sub) === null) {
      attrs.delete(propName);
    } else {
      entry.value = sub;
    }
  }
  // Fold synthetic paint alpha into the paired *-opacity channel. The paired
  // opacity inherits down the standalone tree, so a child that declares its
  // own opaque paint cancels an ancestor's baked color alpha (color alpha
  // belongs to the paint value, not to the inherited *-opacity property);
  // track the paint alpha and CSS *-opacity in effect for children.
  const prevPaintState = ctx.paintState || null;
  const nextPaintState = {};
  // M54 round-2: Object.keys(PAINT_ALPHA_PROPS) ran per element; the
  // frozen Object.entries-derived list is identical (same key order).
  for (const paintProp of PAINT_ALPHA_PAIRS) {
    const opacityProp = PAINT_ALPHA_PROPS[paintProp];
    const prevEntry = prevPaintState && prevPaintState[paintProp]
      ? prevPaintState[paintProp]
      : null;
    const prevAlpha = prevEntry ? prevEntry.alpha : undefined;
    const prevCssOpacity = prevEntry ? prevEntry.cssOpacity : 1;
    const hasSynthetic = syntheticPaintAlpha.has(paintProp);
    const inlinePaint = winnerOf(finalDeclIndex, paintProp);
    const ownPaint = overrides.has(paintProp) || inlinePaint !== null || attrs.has(paintProp);
    const overrideOpacity = overrides.has(opacityProp)
      ? parseOpacityValue(overrides.get(opacityProp))
      : null;
    const inlineOpacity = winnerOf(finalDeclIndex, opacityProp);
    const inlineOpacityValue = inlineOpacity ? parseOpacityValue(inlineOpacity.value) : null;
    const attrOpacity = attrs.has(opacityProp)
      ? parseOpacityValue(attrs.get(opacityProp).value)
      : null;
    const ownCssOpacity = overrideOpacity !== null
      ? overrideOpacity
      : (inlineOpacityValue !== null ? inlineOpacityValue : attrOpacity);
    const nextAlpha = hasSynthetic
      ? syntheticPaintAlpha.get(paintProp)
      : (ownPaint ? undefined : prevAlpha);
    const nextCssOpacity = ownCssOpacity !== null ? ownCssOpacity : prevCssOpacity;
    const prevProduct = (prevAlpha === undefined ? 1 : prevAlpha) * prevCssOpacity;
    const nextProduct = (nextAlpha === undefined ? 1 : nextAlpha) * nextCssOpacity;
    const alphaActive = hasSynthetic || (prevAlpha !== undefined && prevAlpha < 1);
    if (alphaActive && Math.abs(nextProduct - prevProduct) > 1e-6) {
      const value = fmtNum(nextProduct);
      if (inlineOpacity) inlineOpacity.value = value;
      else overrides.set(opacityProp, value);
    }
    if (nextAlpha !== undefined || nextCssOpacity !== 1) {
      nextPaintState[paintProp] = { alpha: nextAlpha, cssOpacity: nextCssOpacity };
    }
  }
  // Per-element var scope for children (custom props inherit down).
  const prevVarScope = ctx.varScope;
  const prevPaintStateCtx = ctx.paintState;
  ctx.varScope = varScope;
  ctx.paintState = nextPaintState;
  // From here on, children see this element's scope (own custom props
  // included) exactly as the eager `new Map(ctx.varScope)` copy did;
  // materialize now if an own-custom/resolver input was deferred.
  if (hasVarScopeInputs) ensureVarScope();
  for (const [prop, v] of overrides) {
    const existing = attrs.get(prop);
    if (existing) existing.value = v;
    else attrs.set(prop, { name: prop, value: v });
  }

  // M910: nested viewport transform bake. A non-root `<svg>` with a
  // viewBox establishes a new viewport: its width/height (px, % of the
  // parent viewport — or only via an inline style, which the emitted
  // attribute viewport below reconciles the same way) plus
  // preserveAspectRatio define the mapping from viewBox coordinates
  // into the parent's coordinate system. Standalone viewers apply
  // this automatically when the nested svg carries explicit
  // width/height — but percentage sizes cannot resolve standalone
  // (no parent viewport), and the rasterizer path bakes the root size
  // only. Bake the transform onto a wrapping `<g>`
  // so nested content lands correctly regardless of viewer %-support,
  // and carry `overflow="hidden"` (the SVG default for nested svg
  // viewports) so `slice` cropping is honored. When the bake fires
  // (below, before attrs are emitted) the nested element's
  // `viewBox`/`preserveAspectRatio`/`x`/`y` are STRIPPED and its
  // width/height replaced by the resolved px viewport, so a standalone
  // viewer applies the baked transform exactly once (keeping the
  // authored viewBox would double-apply preserveAspectRatio — the
  // viewer maps by the viewBox, then the matrix shifts again); only
  // fully resolvable cases (both axes concrete + viewBox) get the
  // bake — anything unresolvable passes through verbatim.
  let nestedViewport = null;
  if (!isRoot && lower === 'svg') {
    const parentSize = ctx.viewportSize || null;
    const resolved = parentSize
      ? resolveNestedViewport(node, parentSize.width, parentSize.height)
      : { width: null, height: null };
    // Inline style width/height (`style="width:50%;…"`, the m615
    // shape) count as authored sizes: a % style resolves against the
    // tracked parent axis, a px style is absolute. This runs BEFORE
    // the viewBox-size fallback below so a style-sized nested svg is
    // not mistaken for an unsized one.
    if (resolved.width === null || resolved.height === null) {
      const styleLen = (prop, parentSize) => {
        const decl = winnerOf(declIndex, prop);
        if (!decl || typeof decl.value !== 'string') return null;
        const t = decl.value.trim();
        const pct = /^(\d+\.?\d*|\.\d+)%$/.exec(t);
        if (pct) {
          const n = Number(pct[1]);
          return parentSize > 0 && Number.isFinite(n)
            ? (n / 100) * parentSize
            : null;
        }
        return parseSvgLengthAttr(t);
      };
      const styleW = styleLen('width', parentSize ? parentSize.width : null);
      const styleH = styleLen('height', parentSize ? parentSize.height : null);
      if (resolved.width === null && styleW !== null) resolved.width = styleW;
      if (resolved.height === null && styleH !== null) resolved.height = styleH;
    }
    // Absolute (non-%) sizes resolve even without a tracked parent size.
    if (resolved.width === null || resolved.height === null) {
      let w = parseSvgLengthAttr(attrValueFor(node, 'width'));
      let h = parseSvgLengthAttr(attrValueFor(node, 'height'));
      const vb0 = parseViewBox(attrValueFor(node, 'viewbox'));
      if (vb0) {
        if (w !== null && h === null) h = (w * vb0.height) / vb0.width;
        else if (h !== null && w === null) w = (h * vb0.width) / vb0.height;
        else if (w === null && h === null) { w = vb0.width; h = vb0.height; }
      }
      if (resolved.width === null) resolved.width = w;
      if (resolved.height === null) resolved.height = h;
    }
    if (resolved.width !== null && resolved.height !== null
      && resolved.width > 0 && resolved.height > 0
      && Number.isFinite(resolved.width) && Number.isFinite(resolved.height)) {
      const vb = parseViewBox(attrValueFor(node, 'viewbox'));
      if (vb) {
        let x = parseSvgLengthAttr(attrValueFor(node, 'x'));
        let y = parseSvgLengthAttr(attrValueFor(node, 'y'));
        if (x === null) x = 0;
        if (y === null) y = 0;
        const m = viewportTransform(
          resolved.width, resolved.height, vb,
          parsePreserveAspectRatio(attrValueFor(node, 'preserveaspectratio')),
        );
        // Compose translation(x,y) ∘ viewport matrix.
        if (m) {
          nestedViewport = {
            width: resolved.width,
            height: resolved.height,
            x,
            y,
            matrix: [m[0], m[1], m[2], m[3], m[4] + x, m[5] + y],
          };
          // Single-application reconciliation (rev-m910-xe3n P1): the
          // standalone viewer would otherwise apply the emitted nested
          // viewport transform a second time. Drop viewBox /
          // preserveAspectRatio / x / y and pin width/height to the
          // resolved px viewport (overriding any %/style size), and
          // drop width/height from the inline style in lockstep.
          attrs.delete('viewbox');
          attrs.delete('preserveaspectratio');
          attrs.delete('x');
          attrs.delete('y');
          attrs.set('width', { name: 'width', value: fmtDim(resolved.width) });
          attrs.set('height', { name: 'height', value: fmtDim(resolved.height) });
          finalInlineDecls = finalInlineDecls.filter(
            (d) => d.prop.toLowerCase() !== 'width'
              && d.prop.toLowerCase() !== 'height',
          );
        }
      }
    }
  }

  ancestors.add(node);
  let inner = '';
  try {
    const prevViewport = ctx.viewportSize;
    const prevDisplayNoneDepth = ctx.displayNoneDepth || 0;
    if (nestedViewport) {
      ctx.viewportSize = { width: nestedViewport.width, height: nestedViewport.height };
    }
    try {
      for (const child of childrenOf(node)) {
        inner += serializeChildNode(child, ctx, effectiveColor, depth + 1, ancestors);
      }
    } finally {
      ctx.viewportSize = prevViewport;
      ctx.displayNoneDepth = prevDisplayNoneDepth;
    }
  } finally {
    ancestors.delete(node);
    ctx.varScope = prevVarScope;
    ctx.paintState = prevPaintStateCtx;
  }
  if (nestedViewport && inner) {
    inner = `<g transform="${escapeAttr(matrixTransformAttr(nestedViewport.matrix))}">`
      + `<g clip-path="none" overflow="hidden">${inner}</g></g>`;
    // The wrapping groups carry no paint of their own; x/y translation
    // is folded into the matrix, so no extra offset group is needed.
  }

  if (isRoot) {
    const authoredWidth = attrs.has('width');
    const authoredHeight = attrs.has('height');
    applyRootDim(attrs, 'width', ctx.width, ctx.derived.width);
    applyRootDim(attrs, 'height', ctx.height, ctx.derived.height);
    for (const [dimName, dimOpt, dimAuthored] of [
      ['width', ctx.width, authoredWidth],
      ['height', ctx.height, authoredHeight],
    ]) {
      if ((dimOpt !== null && dimOpt !== undefined) || dimAuthored) {
        finalInlineDecls = finalInlineDecls.filter(
          (d) => d.prop.toLowerCase() !== dimName,
        );
      }
    }
    if (ctx.color !== null
      && !attrs.has('color')
      && lastValueOf(finalDeclIndex, 'color') === null
      && !overrides.has('color')) {
      attrs.set('color', { name: 'color', value: ctx.color });
    }
  }

  let attrStr = '';
  if (isRoot) {
    attrStr += ` xmlns="${escapeAttr(SVG_NS)}"`;
    if (ctx.usesXlink) attrStr += ` xmlns:xlink="${escapeAttr(XLINK_NS)}"`;
  }
  for (const entry of attrs.values()) {
    attrStr += ` ${entry.name}="${escapeAttr(entry.value)}"`;
  }
  if (finalInlineDecls.length > 0) {
    attrStr += ` style="${escapeAttr(formatDecls(finalInlineDecls))}"`;
  }

  const tag = tagInfo.tag;
  if (!inner) return `<${tag}${attrStr}/>`;
  return `<${tag}${attrStr}>${inner}</${tag}>`;
}

function normalizeDimOption(v, name) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) {
      throw new RangeError(`serializeSvgNode: ${name} must be a positive number, got ${String(v)}`);
    }
    return fmtDim(v);
  }
  if (typeof v === 'string') {
    const t = v.trim();
    if (!/^(\d+\.?\d*|\.\d+)(px|%)?$/.test(t)) {
      throw new TypeError(`serializeSvgNode: invalid ${name} value ${JSON.stringify(v)}`);
    }
    return t;
  }
  throw new TypeError(`serializeSvgNode: ${name} must be a number or string`);
}

function deriveDims(node) {
  const none = { width: null, height: null };
  const vb = parseViewBox(nodeAttrValue(node, 'viewbox'));
  if (!vb) return none;
  return { width: fmtDim(vb.width), height: fmtDim(vb.height) };
}

/**
 * Serialize an <svg> VNode subtree to a standalone SVG string.
 *
 * `var(--name)` tokens in paint/color/opacity values are substituted from
 * the custom-property scope (resolver-entry `rawCustom`, inline ancestor /
 * element declarations, plain-object resolveStyle custom entries, and
 * `options.customProps`); tokens with no in-scope value keep their authored
 * form. `options.color` / `options.overrideColor` values containing
 * `var(...)` are resolved against that same scope before the bake and
 * throw when they remain unresolvable.
 *
 * @param {object} svgNode element node whose tag is `svg`
 * @param {{width?:number|string, height?:number|string, color?:string,
 *   overrideColor?:string, customProps?:object|Map,
 *   resolveStyle?:Function|Map|WeakMap|{resolveNode:Function}}} [options]
 *   width/height override the root size attributes (or derive from viewBox
 *   when absent everywhere); `color` seeds the inherited color used to bake
 *   currentColor and is emitted as a root `color` attribute when the root
 *   has no cascaded color of its own; `overrideColor` forces the root's
 *   effective color (and its emitted `color` attribute, replacing any
 *   authored/resolved root color); `resolveStyle` supplies computed
 *   fill/stroke/color/opacity values per element.
 * @returns {string} standalone SVG markup (always carries xmlns)
 */
export function serializeSvgNode(svgNode, options = {}) {
  if (!svgNode || typeof svgNode !== 'object'
    || safeGet(svgNode, 'nodeType') !== 1 || tagLowerOf(svgNode) !== 'svg') {
    throw new TypeError('serializeSvgNode: expected an <svg> element node');
  }
  const opts = options ?? {};
  if (typeof opts !== 'object') {
    throw new TypeError('serializeSvgNode: options must be an object');
  }
  const width = normalizeDimOption(opts.width, 'width');
  const height = normalizeDimOption(opts.height, 'height');

  const resolveStyle = opts.resolveStyle ?? null;
  if (resolveStyle !== null
    && typeof resolveStyle !== 'function'
    && typeof resolveStyle !== 'object') {
    throw new TypeError(
      'serializeSvgNode: resolveStyle must be a function, a Map/WeakMap, or a resolver object with resolveNode()',
    );
  }

  // M742: bootstrap the var() scope from custom properties declared on
  // ancestors above the svg root (fruit-ninja declares `--paper` on
  // `:root` and consumes it via `.hud-icon { color: var(--paper) }` whose
  // computed value arrives through resolveStyle; the inline-ancestor path
  // covers no-resolver callers). `options.customProps` (plain object or
  // Map) then refines the scope, and resolver `rawCustom` entries refine
  // it per element during serialization.
  const bootScope = customScopeFor(safeGet(svgNode, 'parentNode') || null, null);
  if (opts.customProps !== null && opts.customProps !== undefined) {
    const cp = opts.customProps;
    if (cp instanceof Map) {
      for (const [k, v] of cp) {
        if (typeof k === 'string' && CUSTOM_PROP_NAME_RE.test(k) && typeof v === 'string') {
          bootScope.set(k, v);
        }
      }
    } else if (typeof cp === 'object') {
      for (const k of Object.keys(cp)) {
        if (CUSTOM_PROP_NAME_RE.test(k) && typeof cp[k] === 'string') {
          bootScope.set(k, cp[k]);
        }
      }
    } else {
      throw new TypeError('serializeSvgNode: customProps must be an object or a Map');
    }
  }
  const resolveOptionColor = (raw, label) => {
    if (typeof raw !== 'string') {
      throw new TypeError(`serializeSvgNode: ${label} must be a string`);
    }
    const t = raw.trim();
    if (!t) throw new TypeError(`serializeSvgNode: ${label} must be a non-empty string`);
    const resolved = /var\(/i.test(t) ? resolveVarTokens(t, bootScope, 0, new Set(), true) : t;
    if (/var\(/i.test(resolved)) {
      throw new TypeError(`serializeSvgNode: ${label} must be a safe CSS color value`);
    }
    const safe = sanitizeCssPaintValue(resolved);
    if (safe === null) {
      throw new TypeError(`serializeSvgNode: ${label} must be a safe CSS color value`);
    }
    return safe;
  };

  let color = null;
  if (opts.color !== null && opts.color !== undefined) {
    const t = typeof opts.color === 'string' ? opts.color.trim() : null;
    if (t !== null && isCurrentColorValue(t)) {
      color = null;
    } else {
      color = resolveOptionColor(opts.color, 'color');
    }
  }

  let overrideColor = null;
  if (opts.overrideColor !== null && opts.overrideColor !== undefined) {
    const t = typeof opts.overrideColor === 'string' ? opts.overrideColor.trim() : null;
    if (t !== null && isCurrentColorValue(t)) {
      throw new TypeError('serializeSvgNode: overrideColor must be a concrete CSS color value');
    }
    overrideColor = resolveOptionColor(opts.overrideColor, 'overrideColor');
  }

  const derived = deriveDims(svgNode);
  const ctx = {
    resolveStyle,
    width,
    height,
    color,
    overrideColor,
    usesXlink: false,
    derived,
    varScope: bootScope,
    // M1393: inherited paint alpha / CSS *-opacity state for currentColor
    // paint splits (see serializeElement).
    paintState: null,
    // M1007: >0 while serializing children of a `display:none` element.
    // Non-root elements are omitted before recursing, so this stays 0 in
    // practice; it is the belt-and-suspenders guard serializeChildNode
    // consults (and the root <svg> itself is never omitted).
    displayNoneDepth: 0,
    // M910: root viewport for nested % resolution — the baked raster
    // size when known, else the derived viewBox size.
    viewportSize: (() => {
      const w = width !== null ? Number(width) : (derived.width !== null ? Number(derived.width) : null);
      const h = height !== null ? Number(height) : (derived.height !== null ? Number(derived.height) : null);
      return w !== null && h !== null && Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0
        ? { width: w, height: h }
        : null;
    })(),
  };
  return serializeElement(svgNode, ctx, color ?? DEFAULT_COLOR, 0, new Set(), true);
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
