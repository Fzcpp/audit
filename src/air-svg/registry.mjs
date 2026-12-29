/**
 * Per-root SVG resource registry for inline <svg> icons and logos.
 *
 * createSvgResourceRegistry({ doc, decodeImage, resolveStyle?, maxEntries?,
 * dpr? }) scans a duck-typed vnode tree (a nodeType 9 host root or any
 * subtree root) for <svg> elements, registers one lazily-decoded resource
 * entry per svg node and variant, and exposes the results in the shape the
 * render plan consumes through its resourceMap.
 *
 * Resource shape (render-plan compatible): registry.resourceMap is a Map
 * keyed by resource key whose values are
 *   { image, width, height, naturalWidth, naturalHeight,
 *     src, resourceId, textureRef?, page? }
 * where width/height are the logical raster size requested for the entry,
 * naturalWidth/naturalHeight are the decoded bitmap pixel size reported by
 * decodeImage, image is the host decode handle, src and resourceId equal
 * the entry key, and textureRef/page are only present when the caller
 * passes them to ensure(). The render-plan resource resolver accepts a Map
 * keyed by string and normalizes plain objects by reading image-side
 * fields plus src, so entries with a src but no textureRef resolve with
 * textureRef/page 0. registry.entries is the live Map from resource key to
 * entry record:
 *   { key, node, width, height, dpr, color, colorExplicit, customProps,
 *     scopeKey, version, status, resource, error, src }
 * status is 'pending' (registered, not yet decoded), 'ready' (resource is
 * set and present in resourceMap) or 'error' (decode failed or the raster
 * size is undeterminable; error holds the failure). Only ready entries
 * appear in resourceMap.
 *
 * Keys are deterministic within one registry: each node object gets a
 * stable token from a per-registry identity counter on first registration
 * (duck-typed nodeId/id values are not trusted because fake/cloned nodes
 * may repeat them), and the key is
 *   svg:n<token>:<width>x<height>@<dpr>|<color>|v<version>
 * with width/height falling back to the width/height attributes and then
 * the viewBox size. color is the effective root color serializeSvgNode
 * bakes: resolved style color first (StyleRecord values are formatted like
 * serialize), then inline style / color attribute; an explicit variant
 * color option becomes a root color override that is actually serialized
 * (replacing any authored/resolved root color), so the key color segment
 * always matches the baked root color. Empty means no concrete root color.
 * When the root declares a concrete `fill` paint (resolved style fill first,
 * then inline style / fill attribute, with `currentColor` resolved through
 * the effective root color or an explicit variant color), the variant id
 * also carries `|f=<encoded fill>` so different fill colors never share one
 * entry's bitmap — the baked raster depends on the full resolved fill color
 * (M1393: paint color alpha is baked as the paired `*-opacity` property, so
 * alpha-only differences are part of the fill identity too). The segment is
 * omitted when the root declares no fill, keeping the historic key shape
 * (SVG's default black fill then applies).
 * A variant whose color (explicit or derived) contains `var(...)` is
 * keyed by the resolved color when the variant's `customProps` scope (or
 * the inline ancestor scope) resolves it, and the entry stores that
 * resolved color; the authored token stays in `colorExplicit`. The
 * effective scope is additionally fingerprinted into the variant id
 * (`|<scope>` segment, M742-r2 P2-1) whenever it is non-empty, so two
 * scopes for the same token never share one entry's bitmap.
 * version is a per-node counter that bumps whenever the node is
 * invalidated or its subtree signature changes under refresh().
 * Undeterminable sizes use an 'auto' segment and fail closed with
 * BAD_DIMENSIONS at decode time.
 *
 * M841: the default (scan) variant size is the svg intrinsic size
 * (authored width/height attributes, else viewBox size with a single
 * authored axis rescaled through the viewBox aspect), upscaled — never
 * downscaled — to a definite resolved/inline CSS width when that width
 * is convertible to CSS pixels and larger (see cssUpscaledSize; callers
 * may pass rootFontSize for rem/em conversion, default 16), so a
 * viewBox-only logo displayed at ~9x is rasterized at its display size
 * instead of upscale-blurred from the raw viewBox size.
 *
 * Decoding is lazy: scanning only registers pending entries. ensure(node,
 * options?) rasterizes through the shared createSvgRasterCache (so
 * identical markup/size/color shares one decode across registries only
 * when they share a cache; each registry owns one cache) and resolves
 * with the entry resource. An ensure() with no variant options (M786)
 * resolves to the scan-registered default variant exactly — its spec is
 * defaultSpecFor, so the ancestor var() scope is NOT fingerprinted into
 * the default key; only variants that supply an explicit color or
 * customProps carry the scope fingerprint (M742-r2). Before this split
 * fix every bare ensure() on a node under an inline custom-property
 * ancestor minted a second variant per node (boxhead 14 -> 28 entries)
 * and orphaned the scan entry in `pending` forever, so boot's
 * re-ensure loop never settled. get(node, options?) is the synchronous
 * lookup and never decodes. ensureAll() decodes every registered entry
 * in order and resolves with the resourceMap. ensureEntry(entry,
 * options?) decodes one exact registered entry (by entry object or key)
 * and resolves with its resource; boot uses it so every pending entry
 * it tracks settles its own entry instead of re-resolving the default
 * variant of its node. ensure()/ensureEntry() fail closed with
 * NOT_IN_DOCUMENT whenever the node is not currently inside the
 * registered root, even if it still has a registered entry from before
 * it was detached.
 *
 * Invalidation: when the host root exposes onDirtyBatch(cb), the registry
 * subscribes once. Any dirty record touching a registered svg (the svg
 * itself, a descendant, every registered svg ancestor whose serialized
 * subtree contains it, or every registered svg inside a dirtied ancestor)
 * bumps that node's version, drops its raster cache entries and
 * re-registers a fresh pending entry. Registry-internal invalidation drops
 * raster cache entries by exact node (see the raster cache header), so
 * invalidating an outer svg never stales an in-flight decode of a nested
 * svg whose own subtree is unchanged; the public registry.markDirty()
 * still invalidates every registered svg it touches. When exactly one of
 * width/height is given explicitly to ensure(), the other dimension
 * scales proportionally to the viewBox aspect (or the authored
 * width/height pair aspect when there is no usable viewBox) instead of
 * falling back to the raw other dimension; the scaled dimension is
 * rounded to an integer logical size, matching the raster cache. Newly
 * appearing svg subtrees under a
 * dirty node are registered, and entries whose node left the tree are
 * dropped. markDirty(node) applies the same rule to one node eagerly and
 * returns how many svg nodes it invalidated. refresh(doc?) reconciles
 * against the current tree (optionally rebinding to a new root): removed
 * nodes are dropped, silent subtree changes (DOM attributes/text plus
 * resolved-style values from resolveStyle, at any depth up to the
 * signature node budget) bump the version, new nodes are registered.
 * An ensure() that is in flight when its node is invalidated rejects with
 * the raster cache STALE error; callers retry.
 *
 * Caps and disposal: maxEntries (default 256) bounds the entries Map.
 * Scanning beyond the cap leaves excess nodes unregistered and reports
 * them in the scan summary errors with CAP_EXCEEDED; passive registration
 * (scan, refresh, dirty batches) never evicts existing entries and their
 * cap errors are exposed through registry.lastErrors. ensure() for a new
 * variant/node at the cap evicts the least recently used settled entry
 * (ready or error); when every entry is pending it rejects with
 * CAP_EXCEEDED instead. Eviction drops the registry entry only and leaves
 * the shared decode cache for reuse (node invalidation/clear/dispose still
 * clears it). dispose() unsubscribes the dirty listener, clears the raster
 * cache and empties both maps; it is idempotent, and later
 * ensure/scan/refresh calls fail closed with DISPOSED. Missing or invalid
 * doc/decodeImage/resolveStyle/maxEntries options throw TypeError/Set
 * RangeError in the constructor (fail closed, like the raster cache).
 * Dirty handling is mask-agnostic (any record touching the subtree
 * invalidates) and refresh() never consumes the host dirty queue.
 *
 * Pure JS: no host builtin imports, no host globals, no DOM access.
 * Duck-typed nodes ({nodeType, tagName/_tagLower, childNodes, _attrs Map,
 * attributes Map, getAttributeNames/getAttribute, style, parentNode})
 * work as well as real vnodes.
 */

import { createSvgRasterCache, SvgRasterError } from './raster-cache.mjs';
import {
  rootEffectiveColorAndFill, resolvedStyleSignature,
  mergeCustomPropsIntoScope, buildCustomScopeFor, resolveVarTokenValue,
  svgIntrinsicSizeOf, svgAspectRatioOf, svgCssWidthPxOf,
} from './svg-query.mjs';
import { extractSvgCoreOptions } from './svg-core-adapter.mjs';
import { SVG_NS } from '../air-vnode/helpers.mjs';

const DEFAULT_MAX_ENTRIES = 256;
const MAX_SCAN_NODES = 80000;
const MAX_SIGNATURE_NODES = 20000;

export class SvgRegistryError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'SvgRegistryError';
    this.code = code;
    if (options.key !== undefined) this.key = options.key;
    if (options.node !== undefined) this.node = options.node;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function tagLowerOf(node) {
  if (typeof node._tagLower === 'string' && node._tagLower) {
    return node._tagLower.toLowerCase();
  }
  const t = typeof node.tagName === 'string'
    ? node.tagName
    : (typeof node.nodeName === 'string' ? node.nodeName : '');
  return t.toLowerCase();
}

function isSvgElement(node) {
  if (!node || typeof node !== 'object' || node.nodeType !== 1) return false;
  if (tagLowerOf(node) !== 'svg') return false;
  if (node._svgNamespace === false) return false;
  const ns = node.namespaceURI;
  if (typeof ns === 'string' && ns && ns !== SVG_NS) return false;
  return true;
}

function childrenOf(node) {
  // M22 hot-path: hostile childNodes getters degrade to [] (collectSvgNodes
  // and signatureOf walk through this helper; a Proxy-backed tree must not
  // throw out of scan/refresh).
  try {
    return node && Array.isArray(node.childNodes) ? node.childNodes : [];
  } catch {
    return [];
  }
}

function attrEntriesOf(node) {
  // M86 round-3: the Map channels return the live entries iterator instead
  // of materializing a pair array. The signature walk iterates it once and
  // never mutates the source map mid-walk, so the `parts.sort()` verdict is
  // unchanged; an entries() throw still degrades to the next channel
  // exactly like the spread did.
  try {
    if (node._attrs instanceof Map) return node._attrs.entries();
  } catch { /* fall through */ }
  try {
    if (node.attributes instanceof Map) return node.attributes.entries();
  } catch { /* fall through */ }
  try {
    if (typeof node.getAttributeNames === 'function') {
      const out = [];
      for (const name of node.getAttributeNames()) {
        let v = '';
        try { v = node.getAttribute(name); } catch { v = ''; }
        out.push([name, v ?? '']);
      }
      return out;
    }
  } catch { /* fall through */ }
  try {
    if (node.attributes && typeof node.attributes === 'object') {
      return Object.entries(node.attributes);
    }
  } catch { /* fall through */ }
  return [];
}

function mapAttrValue(node, lowerName) {
  // M54 round-2: direct Map probe (exact key first, then the
  // case-insensitive walk) instead of materializing attrEntriesOf's pair
  // array for a single lookup. Channel precedence mirrors
  // attrEntriesOf exactly: `_attrs` wins outright (any hit returns);
  // on a miss the walk continues through `attributes`, then the
  // getAttributeNames channel, then the plain-object channel — the
  // first channel that carries the name decides, as before.
  const fromMap = (map) => {
    let hit = map.has(lowerName);
    if (hit) {
      const v = map.get(lowerName);
      return { found: true, value: v == null ? '' : String(v) };
    }
    for (const [k, v] of map) {
      if (String(k).toLowerCase() === lowerName) {
        return { found: true, value: v == null ? '' : String(v) };
      }
    }
    return { found: false, value: null };
  };
  try {
    if (node && node._attrs instanceof Map) {
      const hit = fromMap(node._attrs);
      if (hit.found) return hit.value;
    }
  } catch { /* fall through */ }
  try {
    if (node && node.attributes instanceof Map) {
      const hit = fromMap(node.attributes);
      if (hit.found) return hit.value;
    }
  } catch { /* fall through */ }
  try {
    if (typeof node.getAttributeNames === 'function') {
      let getAttr = null;
      try { getAttr = typeof node.getAttribute === 'function' ? node.getAttribute : null; }
      catch { getAttr = null; }
      for (const name of node.getAttributeNames()) {
        if (String(name).toLowerCase() !== lowerName) continue;
        let v = '';
        try { v = getAttr ? getAttr.call(node, name) : ''; } catch { v = ''; }
        return v == null ? '' : String(v);
      }
      return null;
    }
  } catch { /* fall through */ }
  try {
    if (node && node.attributes && typeof node.attributes === 'object') {
      for (const [k, v] of Object.entries(node.attributes)) {
        if (String(k).toLowerCase() === lowerName) return v == null ? '' : String(v);
      }
    }
  } catch { /* fall through */ }
  return null;
}

function deriveSize(node) {
  // M841: delegate to the shared intrinsic-size derivation (authored
  // width/height attributes win as a pair; a single authored axis scales
  // the other through the viewBox aspect; otherwise the viewBox size).
  // Fractional viewBox dimensions are preserved here — raster pixel
  // rounding happens in the raster cache (normalizeRasterDims).
  try {
    const size = svgIntrinsicSizeOf(node);
    return size ? { width: size.width, height: size.height } : null;
  } catch {
    return null;
  }
}

// M841: default raster size = intrinsic size, upscaled (never downscaled)
// to a definite CSS width when the resolved/inline `width` declaration is
// a convertible pixel length larger than the intrinsic width (e.g. the
// boxhead logo: viewBox 34.2x18.7 at CSS `width: min(19rem, 100%)` =>
// 304px display => 304x166 raster instead of a 34x19 upscale). The height
// follows the svg aspect (viewBox first). Percentages/min()/var()/calc()
// widths are not convertible here and keep the intrinsic size.
function cssUpscaledSize(node, size, resolveStyle, rootFontSize) {
  if (!size || !(size.width > 0) || !(size.height > 0)) return size;
  let css = null;
  try {
    css = svgCssWidthPxOf(node, { resolveStyle, rootFontSize });
  } catch {
    return size;
  }
  if (!css || css.kind !== 'px' || !(css.value > size.width)) return size;
  const ratio = svgAspectRatioOf(node) || size;
  const upW = Math.round(css.value);
  if (!(upW > size.width) || upW < 1 || !(ratio.width > 0)) return size;
  return {
    width: upW,
    height: Math.max(1, Math.round((upW * ratio.height) / ratio.width)),
  };
}

function defaultSizeFor(node, resolveStyle, rootFontSize) {
  return cssUpscaledSize(node, deriveSize(node), resolveStyle, rootFontSize);
}

function scaleOneSided(width, height, node, explicitWidth, explicitHeight) {
  const vb = svgAspectRatioOf(node);
  const authored = deriveSize(node);
  let ratioW = 0;
  let ratioH = 0;
  if (vb && vb.width > 0 && vb.height > 0) {
    ratioW = vb.width;
    ratioH = vb.height;
  } else if (authored && authored.width > 0 && authored.height > 0) {
    ratioW = authored.width;
    ratioH = authored.height;
  }
  if (!(ratioW > 0 && ratioH > 0)) return { width, height };
  if (explicitWidth && !explicitHeight && width !== null) {
    return { width, height: Math.round((width * ratioH) / ratioW) };
  }
  if (explicitHeight && !explicitWidth && height !== null) {
    return { width: Math.round((height * ratioW) / ratioH), height };
  }
  return { width, height };
}

// M22 hot-path: root color + fill in ONE shared serialize traversal
// (resolver/inline/attr/scope pieces built once), instead of the two
// independent rootEffectiveColor/rootEffectiveFill walks every spec used
// to pay. `colorOverride` (M1393) mirrors rootEffectiveFill exactly:
// currentColor fills resolve against it when concrete; the resolved fill
// paint is used for variant identity and mirrors the serializer's root
// fill resolution, so the key segment tracks exactly what the raster
// bakes ('' when the root declares no fill).
function rootColorFillFor(node, resolveStyle, customProps, colorOverride) {
  try {
    const both = rootEffectiveColorAndFill(node, { resolveStyle, customProps, colorOverride });
    return { color: both.color, fill: both.fill };
  } catch {
    return { color: '', fill: '' };
  }
}

// M742-r2 P2-1: deterministic fingerprint of the effective var() scope
// a variant bakes against. The scope is built exactly like
// serializeSvgNode's boot scope (inline ancestors above the svg root,
// refined by the caller's customProps), so two ensure() calls that
// supply the same token with different scopes — {--paper: #111111} vs
// {--paper: #222222} — hash to different identities and never share one
// entry's bitmap. Entries are sorted by name; values are encoded so
// separators cannot collide. An empty scope fingerprints to ''.
function customScopeFingerprint(node, customProps) {
  try {
    const scope = buildCustomScopeFor(node, customProps);
    if (!(scope instanceof Map) || scope.size === 0) return '';
    const names = [...scope.keys()].sort();
    return names
      .map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(String(scope.get(name)))}`)
      .join('&');
  } catch {
    return '';
  }
}

// M1318: collision-proof additive discriminator for the variant id.
// encodeURIComponent throws on unpaired surrogates (URIError), so a lone
// surrogate in the color/width/dpr/scope segment breaks keying/key lookup —
// ensure() leaks a raw URIError instead of a recorded entry. Worse, the
// plain concatenation `<WxH@DPR>|<enc(color)>[|<scope>]` is ambiguous as a
// string: hostility can only arrive through ensure() options (custom
// `dpr` string-coerced by normalizeDpr, width/height fractional
// String() spellings, crafted colors/scopes), and plain values such as
// color 'a|b' vs color 'a' + scope '--...=b' used to be discussable as one
// string before encoding. Append a length-prefixed suffix over the
// encoded segments so distinct (size, dpr, color, scope) tuples can never
// share one variant id even when a segment spells out another segment's
// separator. The suffix is appended only for spellings that need it —
// a color/scope segment containing a lone surrogate never reaches here
// (specFor/decodeEntry fail-closed path throws before variantIdFor? see
// encodeKeySegment below), and plain segments keep their pre-M1318 ids:
//   variantIdFor emits `...|<suffix>` exactly when the encoded color or
//   scope contains '|' / '&' / '=' in raw form (i.e. the encoded segment
//   still contains a separator char because encodeURIComponent left
//   -_.!~*'() unescaped only — those are not separators, so the suffix
//   triggers precisely when a segment embeds '|', '&' or '=' literally
//   after encoding, which encodeURIComponent never emits for those chars
//   except when a caller-supplied numeric spelling produces them).
// In practice the trigger fires for crafted numeric dpr/width spellings
// and for scope fingerprints (which join with '&'/'=' by construction);
// plain colors keep their historic ids.
function encodeKeySegment(value) {
  const s = value === null || value === undefined ? '' : String(value);
  try {
    return encodeURIComponent(s);
  } catch {
    // Lone surrogate(s): percent-encode the raw UTF-16 code units so the
    // segment stays a stable, reversible distinct string instead of
    // throwing URIError out of ensure()/get(). Distinct lone code units
    // map to distinct %uXXXX tokens; well-formed text never hits this.
    let out = '';
    for (let i = 0; i < s.length; i += 1) {
      const code = s.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdfff) {
        out += `%u${code.toString(16).padStart(4, '0')}`;
      } else {
        const ch = s[i];
        try { out += encodeURIComponent(ch); } catch { out += `%u${code.toString(16).padStart(4, '0')}`; }
      }
    }
    return out;
  }
}

function needsDiscriminator(encodedColor, encodedScope, encodedFill, widthStr, heightStr, dprStr) {
  // The historic id `WxH@DPR|color[|scope]` is ambiguous iff a segment can
  // be re-read as another segment: that requires a literal '|' in the
  // color (color/scope boundary), a literal '&'/'=' that lets a scope
  // repartition (scope internals), or a width/height/dpr spelling that
  // itself contains 'x'/'@'/'|' (only reachable via String() of exotic
  // numbers like 1e21 -> '1e+21', which contains no separators, or via
  // hostile dpr objects — normalizeDpr already rejects non-numeric).
  // encodeURIComponent never emits '|', '&', '=' for those input chars
  // (they become %7C/%26/%3D), so plain colors never trigger this; scope
  // fingerprints always contain '&'/'=' by construction and therefore
  // always carry the discriminator suffix (see variantIdFor). Lone
  // surrogates are percent-encoded above (%uXXXX) and contain no
  // separators. M1393: a non-empty fill segment (`|f=<encoded>`) always
  // carries the discriminator so its boundary stays unambiguous next to a
  // crafted color or scope segment.
  if (encodedScope) return true;
  if (encodedFill) return true;
  if (/[|&=@x]/.test(encodedColor)) return true;
  if (/[|&=@x]/.test(widthStr) || /[|&=@x]/.test(heightStr)) return true;
  if (/[|&=@x]/.test(dprStr)) return true;
  return false;
}

function variantDiscriminator(widthStr, heightStr, dprStr, encodedColor, encodedScope, encodedFill) {
  const parts = [widthStr, heightStr, dprStr, encodedColor, encodedScope];
  // Only fill-bearing variants (M1393) extend the tuple; fill-less variants
  // keep their pre-M1393 discriminator spelling byte-identically.
  if (encodedFill) parts.push(encodedFill);
  return parts.map((p) => `${p.length}:${p}`).join('|');
}

function styleSignatureFor(node, resolveStyle) {
  try {
    return resolvedStyleSignature(node, resolveStyle);
  } catch {
    return '!err';
  }
}

function inlineStyleSignatureOf(node) {
  const style = node && node.style;
  if (typeof style === 'string') return style ? `;${style}` : '';
  if (!style || typeof style !== 'object') return '';
  if (typeof style.cssText === 'string' && style.cssText) return `;${style.cssText}`;
  let parts = '';
  try {
    for (const key of Object.keys(style)) {
      if (key === 'cssText' || key === 'length') continue;
      const val = style[key];
      if (val === null || val === undefined || typeof val === 'function') continue;
      if (typeof val === 'object') {
        if (typeof val.value === 'string' && val.value) {
          parts += `;${String(key)}=${val.value}${val.important === true ? '!important' : ''}`;
        }
        continue;
      }
      const text = String(val).trim();
      if (text) parts += `;${String(key)}=${text}`;
    }
  } catch { return ';?style'; }
  return parts;
}

function signatureOf(root, resolveStyle) {
  if (!root || typeof root !== 'object') return '?';
  let out = '';
  // M830: the bake also depends on the inline custom-property scope
  // declared ABOVE the svg root (boot scope): `color: var(--paper)`
  // resolves against ancestor declarations, and bare ensure() re-derives
  // the root color from that scope on every call. The subtree walk below
  // cannot see an ancestor mutation, so refresh() previously reported
  // "unchanged" while get() kept serving the old-color default entry and
  // ensure() minted a second variant beside it. Fingerprinting the
  // ancestor scope (the same deterministic encoding variant keys use)
  // makes refresh() invalidate and re-register the default. Resolver
  // stylesheet scopes stay covered by `resolvedStyleSignature` below.
  const ancestorFp = customScopeFingerprint(root, null);
  if (ancestorFp) out += `#anc:${ancestorFp}`;
  let budget = MAX_SIGNATURE_NODES;
  let capped = false;
  const active = new Set();
  const stack = [{ node: root, stage: 0 }];
  while (stack.length > 0 && !capped) {
    const frame = stack[stack.length - 1];
    const node = frame.node;
    if (frame.stage === 0) {
      if (!node || typeof node !== 'object') {
        out += '?';
        stack.pop();
        continue;
      }
      if (active.has(node)) {
        out += '^';
        stack.pop();
        continue;
      }
      if (budget <= 0) {
        out += '#cap';
        capped = true;
        break;
      }
      budget -= 1;
      if (node.nodeType === 3) {
        const text = typeof node.data === 'string'
          ? node.data
          : (typeof node.textContent === 'string' ? node.textContent : '');
        out += `#text:${text.length}:${text}`;
        stack.pop();
        continue;
      }
      const parts = [];
      try {
        for (const [k, v] of attrEntriesOf(node)) {
          parts.push(`${String(k)}=${v == null ? '' : String(v)}`);
        }
      } catch {
        parts.push('?');
      }
      parts.sort();
      out += `<${tagLowerOf(node)}[${parts.join('\u0001')}]`;
      out += inlineStyleSignatureOf(node);
      const styleSig = styleSignatureFor(node, resolveStyle);
      if (styleSig) out += `{${styleSig}}`;
      const kids = childrenOf(node);
      if (kids.length === 0) {
        out += '/>';
        stack.pop();
        continue;
      }
      active.add(node);
      frame.stage = 1;
      frame.kids = kids;
      frame.index = 0;
      continue;
    }
    if (frame.index < frame.kids.length) {
      const child = frame.kids[frame.index];
      frame.index += 1;
      stack.push({ node: child, stage: 0 });
      continue;
    }
    out += `</${tagLowerOf(node)}>`;
    active.delete(node);
    stack.pop();
  }
  if (capped) out += '#truncated';
  return out;
}

function collectSvgNodes(root, into, alreadySeen) {
  // M22 hot-path: `into`/`alreadySeen` let onDirtyBatch/markDirty walk many
  // dirty subtrees against ONE visited set (previously every record/node
  // re-walked its whole subtree with a fresh set, so a batch touching many
  // descendants of one large subtree re-scanned it per record). The seen
  // set now spans the whole batch; results deduplicate by node identity
  // exactly like the per-walk sets did.
  const out = into || [];
  if (!root || typeof root !== 'object') return out;
  const seen = alreadySeen || new Set();
  const stack = [root];
  let visited = 0;
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    visited += 1;
    if (visited > MAX_SCAN_NODES) break;
    if (isSvgElement(node)) out.push(node);
    const kids = childrenOf(node);
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }
  return out;
}

function svgAncestorsOf(node) {
  const out = [];
  const seen = new Set();
  let cur = node;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    if (isSvgElement(cur)) out.push(cur);
    cur = cur.parentNode;
  }
  return out;
}

function normalizeMaxEntries(value) {
  if (value === null || value === undefined) return DEFAULT_MAX_ENTRIES;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new RangeError('createSvgResourceRegistry: maxEntries must be a positive integer');
  }
  return value;
}

function normalizeDpr(value, label) {
  if (value === null || value === undefined) return 1;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new SvgRegistryError('BAD_DIMENSIONS', `${label} must be a positive number`);
  }
  return n;
}

function normalizeRootFontSize(value) {
  if (value === null || value === undefined) return 16;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new SvgRegistryError('BAD_DIMENSIONS', 'createSvgResourceRegistry: rootFontSize must be a positive number');
  }
  return n;
}

function normalizeExplicitDim(value, label) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new SvgRegistryError('BAD_DIMENSIONS', `${label} must be a positive number`);
  }
  return value;
}

/**
 * @param {{doc: object, decodeImage: Function, resolveStyle?: *,
 *   maxEntries?: number, dpr?: number, rootFontSize?: number}} options
 * @returns registry object (see module header for the full contract)
 */
export function createSvgResourceRegistry(options = {}) {
  const opts = options && typeof options === 'object' ? options : null;
  if (!opts) {
    throw new TypeError('createSvgResourceRegistry: options object with { doc, decodeImage } is required');
  }
  const initialDoc = opts.doc;
  if (!initialDoc || typeof initialDoc !== 'object'
    || (initialDoc.nodeType !== 9 && initialDoc.nodeType !== 1
      && initialDoc.nodeType !== 11 && !Array.isArray(initialDoc.childNodes))) {
    throw new TypeError('createSvgResourceRegistry: options.doc (host root node) is required');
  }
  if (typeof opts.decodeImage !== 'function') {
    throw new TypeError('createSvgResourceRegistry: options.decodeImage function is required');
  }
  const resolveStyle = opts.resolveStyle === undefined ? null : opts.resolveStyle;
  if (resolveStyle !== null
    && typeof resolveStyle !== 'function'
    && typeof resolveStyle !== 'object') {
    throw new TypeError(
      'createSvgResourceRegistry: resolveStyle must be a function, a Map/WeakMap, or a resolver object with resolveNode()',
    );
  }
  const maxEntries = normalizeMaxEntries(opts.maxEntries);
  const defaultDpr = normalizeDpr(opts.dpr, 'createSvgResourceRegistry: dpr');
  const defaultRootFontSize = normalizeRootFontSize(opts.rootFontSize);

  const rasterCache = createSvgRasterCache({
    decodeImage: opts.decodeImage,
    ...(extractSvgCoreOptions(opts) || {}),
  });

  let disposed = false;
  let currentDoc = initialDoc;
  let unsubscribe = null;
  let lastErrors = [];

  const entries = new Map();
  const resourceMapView = new Map();
  const byNode = new Map();
  const nodeTokens = new WeakMap();
  let nextToken = 1;

  function tokenFor(node) {
    let token = nodeTokens.get(node);
    if (token === undefined) {
      token = nextToken;
      nextToken += 1;
      nodeTokens.set(node, token);
    }
    return token;
  }

  function scanRootOf(root) {
    if (root && root.nodeType === 9) return root.documentElement || root;
    return root;
  }

  function isContained(node, scanRoot) {
    // M22 hot-path: scanRootOf(currentDoc) was recomputed (and re-read
    // documentElement) on every ancestor step of every containment check;
    // resolve it once at the call site and pass it in.
    const root = scanRoot !== undefined ? scanRoot : scanRootOf(currentDoc);
    const seen = new Set();
    let cur = node;
    while (cur && typeof cur === 'object' && !seen.has(cur)) {
      seen.add(cur);
      if (cur === currentDoc || cur === root) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  function variantIdFor(spec) {
    const w = spec.width === null ? 'auto' : String(spec.width);
    const h = spec.height === null ? 'auto' : String(spec.height);
    const encodedColor = encodeKeySegment(spec.color);
    const scope = spec.scopeKey || '';
    const encodedFill = spec.fillKey ? encodeKeySegment(spec.fillKey) : '';
    const dprStr = String(spec.dpr);
    // M742-r2 P2-1: a non-empty effective scope always contributes its
    // fingerprint, so the same authored color token under two scopes
    // ({--paper: #111111} vs {--paper: #222222}) maps to two variants.
    // The key segment is omitted when the scope is empty, keeping the
    // pre-M742 key shape for plain variants.
    let base = `${w}x${h}@${dprStr}|${encodedColor}`;
    if (scope) base += `|${scope}`;
    // M1393: a concrete root fill paint adds its own resolved identity so
    // different fill colors (including alpha-only variants, since paint
    // alpha is baked into the raster's paired *-opacity property) never
    // share one entry; omitted when the root declares no fill.
    if (encodedFill) base += `|f=${encodedFill}`;
    // M1318: append the length-prefixed discriminator whenever the plain
    // concatenation could be re-read as a different (size, dpr, color,
    // scope, fill) tuple (scoped/filled variants always; plain variants
    // keep their historic ids, including lone-surrogate colors via
    // encodeKeySegment).
    if (needsDiscriminator(encodedColor, scope, encodedFill, w, h, dprStr)) {
      base += `|${variantDiscriminator(w, h, dprStr, encodedColor, scope, encodedFill)}`;
    }
    return base;
  }

  function defaultSpecFor(node) {
    const size = defaultSizeFor(node, resolveStyle, defaultRootFontSize);
    const both = rootColorFillFor(node, resolveStyle);
    return {
      width: size ? size.width : null,
      height: size ? size.height : null,
      dpr: defaultDpr,
      color: both.color,
      fillKey: both.fill,
      explicitColor: null,
      customProps: null,
      scopeKey: '',
    };
  }

  // M786: the bare ensure()/get() spec. This MUST be defaultSpecFor
  // verbatim — specFor() fingerprints the node's effective ancestor
  // var() scope into the variant key whenever the scope is non-empty
  // (M742-r2), so routing a bare ensure through specFor minted a second
  // variant per node under any inline custom-property ancestor and
  // orphaned the scan-registered default entry in `pending` forever
  // (boxhead 14 -> 28 entries; boot's ensure loop re-minted it every
  // tick until the media gate starved frames). Variant options that
  // carry an explicit color or customProps keep the M742-r2 scoped
  // identity; width/height/dpr/texture-only options keep the default
  // scope-free identity because they do not change the baked scope.
  function bareSpecFor(node, v) {
    const opts = v && typeof v === 'object' ? v : {};
    const hasVariant = opts.color !== null && opts.color !== undefined
      || opts.customProps !== null && opts.customProps !== undefined
      || opts.width !== null && opts.width !== undefined
      || opts.height !== null && opts.height !== undefined
      || opts.dpr !== null && opts.dpr !== undefined;
    if (!hasVariant) return defaultSpecFor(node);
    // width/height/dpr-only options preserve the default (scope-free)
    // identity: specFor would fingerprint the ancestor scope and split
    // the variant from its scan-registered default without baking
    // anything different. Build the default spec and only override the
    // size/dpr fields — specFor still fingerprints the scope even with
    // customProps: null, because the fingerprint reads inline ancestors.
    const colorBearing = opts.color !== null && opts.color !== undefined
      || opts.customProps !== null && opts.customProps !== undefined;
    if (!colorBearing) {
      const spec = defaultSpecFor(node);
      if (opts.width !== null && opts.width !== undefined) {
        spec.width = normalizeExplicitDim(opts.width, 'createSvgResourceRegistry: width');
      }
      if (opts.height !== null && opts.height !== undefined) {
        spec.height = normalizeExplicitDim(opts.height, 'createSvgResourceRegistry: height');
      }
      if (opts.dpr !== null && opts.dpr !== undefined) {
        spec.dpr = normalizeDpr(opts.dpr, 'createSvgResourceRegistry: dpr');
      }
      const explicitWidth = opts.width !== null && opts.width !== undefined;
      const explicitHeight = opts.height !== null && opts.height !== undefined;
      if (explicitWidth !== explicitHeight) {
        const scaled = scaleOneSided(spec.width, spec.height, node, explicitWidth, explicitHeight);
        spec.width = scaled.width;
        spec.height = scaled.height;
      }
      return spec;
    }
    return specFor(node, v);
  }

  function specFor(node, variantOptions) {
    const v = variantOptions && typeof variantOptions === 'object' ? variantOptions : {};
    const derived = defaultSizeFor(node, resolveStyle, defaultRootFontSize);
    const width = normalizeExplicitDim(v.width, 'createSvgResourceRegistry: width')
      ?? (derived ? derived.width : null);
    const height = normalizeExplicitDim(v.height, 'createSvgResourceRegistry: height')
      ?? (derived ? derived.height : null);
    const dpr = (v.dpr === null || v.dpr === undefined)
      ? defaultDpr
      : normalizeDpr(v.dpr, 'createSvgResourceRegistry: dpr');
    let explicitColor = null;
    if (typeof v.color === 'string' && v.color.trim()) {
      explicitColor = v.color.trim();
    } else if (v.color !== null && v.color !== undefined && typeof v.color !== 'string') {
      throw new SvgRegistryError('BAD_DIMENSIONS', 'createSvgResourceRegistry: color must be a string');
    }
    const customProps = v.customProps !== null && v.customProps !== undefined
      ? v.customProps
      : null;
    if (customProps !== null
      && !(customProps instanceof Map)
      && (typeof customProps !== 'object' || Array.isArray(customProps))) {
      throw new SvgRegistryError(
        'BAD_DIMENSIONS',
        'createSvgResourceRegistry: customProps must be an object or a Map',
      );
    }
    // M742-r2 P2-1: variant identity reflects the effective scope. The
    // scope fingerprint (inline ancestors + customProps, mirroring the
    // serializer boot scope) is part of every variant key when
    // non-empty, and a `var(--x)` color that resolves in that scope is
    // keyed/stored by its resolved value (the authored token remains in
    // `explicitColor`). Unresolvable tokens keep the authored form and
    // still fail closed with SERIALIZE_FAILED at rasterize time.
    const scopeKey = customScopeFingerprint(node, customProps);
    let color;
    let fillKey;
    if (explicitColor !== null) {
      color = explicitColor;
      if (/var\(/i.test(explicitColor)) {
        let resolved = null;
        try {
          resolved = resolveVarTokenValue(
            explicitColor,
            buildCustomScopeFor(node, customProps),
          );
        } catch {
          resolved = null;
        }
        if (resolved !== null && resolved.trim()) color = resolved.trim();
      }
      // M22 hot-path: one combined traversal for the fill identity (the
      // color half re-derives the same pieces, but the fill needs the
      // traversal anyway; with an explicit color the fill must resolve
      // currentColor against it).
      fillKey = rootColorFillFor(node, resolveStyle, customProps, color).fill;
    } else {
      const both = rootColorFillFor(node, resolveStyle, customProps, undefined);
      color = both.color;
      fillKey = both.fill;
    }
    const explicitWidth = v.width !== null && v.width !== undefined;
    const explicitHeight = v.height !== null && v.height !== undefined;
    if (explicitWidth !== explicitHeight) {
      const scaled = scaleOneSided(width, height, node, explicitWidth, explicitHeight);
      return {
        width: scaled.width, height: scaled.height, dpr, color, fillKey, explicitColor, customProps, scopeKey,
      };
    }
    return {
      width, height, dpr, color, fillKey, explicitColor, customProps, scopeKey,
    };
  }

  function hasVariantOptions(v) {
    if (!v || typeof v !== 'object') return false;
    return v.width != null || v.height != null || v.dpr != null || v.color != null
      || v.customProps != null;
  }

  function removeEntry(entry) {
    if (!entry) return false;
    let removed = false;
    if (entries.get(entry.key) === entry) {
      entries.delete(entry.key);
      removed = true;
    }
    if (resourceMapView.get(entry.key) === entry.resource && entry.resource) {
      resourceMapView.delete(entry.key);
    }
    const state = byNode.get(entry.node);
    if (state) {
      for (const [vid, variant] of state.variants) {
        if (variant === entry) state.variants.delete(vid);
      }
      if (state.defaultVariantId
        && state.variants.get(state.defaultVariantId) === undefined) {
        const first = state.variants.keys().next();
        state.defaultVariantId = first.done ? null : first.value;
      }
      if (state.variants.size === 0) byNode.delete(entry.node);
    }
    return removed;
  }

  function touch(entry) {
    if (entries.get(entry.key) !== entry) return;
    entries.delete(entry.key);
    entries.set(entry.key, entry);
  }

  function tryEvict() {
    for (const entry of entries.values()) {
      if (entry.status === 'pending') continue;
      removeEntry(entry);
      return true;
    }
    return false;
  }

  function capError(node) {
    return new SvgRegistryError(
      'CAP_EXCEEDED',
      `createSvgResourceRegistry: maxEntries (${maxEntries}) reached`,
      { node },
    );
  }

  function makeEntry(node, state, spec, knownVariantId) {
    // M22 hot-path: callers that already built the variant id for the
    // existence check (registerDefault/ensure) pass it in instead of
    // re-encoding color/scope/fill segments a second time.
    const variantId = knownVariantId !== undefined ? knownVariantId : variantIdFor(spec);
    const key = `svg:n${tokenFor(node)}:${variantId}|v${state.version}`;
    const entry = {
      key,
      node,
      width: spec.width,
      height: spec.height,
      dpr: spec.dpr,
      color: spec.color,
      colorExplicit: spec.explicitColor !== null && spec.explicitColor !== undefined
        ? spec.explicitColor
        : null,
      customProps: spec.customProps !== null && spec.customProps !== undefined
        ? spec.customProps
        : null,
      scopeKey: spec.scopeKey ?? '',
      version: state.version,
      status: 'pending',
      resource: null,
      error: null,
      src: key,
      promise: null,
    };
    if (spec.width === null || spec.height === null) {
      entry.status = 'error';
      entry.error = new SvgRegistryError(
        'BAD_DIMENSIONS',
        'createSvgResourceRegistry: could not determine raster size for <svg> node',
        { key, node },
      );
    }
    entries.set(key, entry);
    state.variants.set(variantId, entry);
    if (state.defaultVariantId === null || state.defaultVariantId === undefined) {
      state.defaultVariantId = variantId;
    }
    return entry;
  }

  function freshState(node, version, signature) {
    const state = {
      version,
      // M22 hot-path: callers that already computed the signature (reconcile,
      // registerDefault) pass it in instead of paying a second full subtree
      // walk to fill the fresh state.
      signature: signature !== undefined ? signature : signatureOf(node, resolveStyle),
      variants: new Map(),
      defaultVariantId: null,
    };
    byNode.set(node, state);
    return state;
  }

  function ensureState(node, signature) {
    let state = byNode.get(node);
    if (!state) state = freshState(node, 1, signature);
    return state;
  }

  function registerDefault(node, registrationOptions = {}) {
    const allowEvict = registrationOptions.allowEvict === true;
    const spec = defaultSpecFor(node);
    const variantId = variantIdFor(spec);
    const existingState = byNode.get(node);
    if (existingState && existingState.variants.size > 0) {
      const existing = existingState.variants.get(variantId);
      if (existing) return { entry: existing, error: null };
    }
    if (entries.size >= maxEntries) {
      if (!(allowEvict && tryEvict())) {
        if (existingState && existingState.variants.size === 0) byNode.delete(node);
        return { entry: null, error: capError(node) };
      }
    }
    let state = byNode.get(node);
    if (!state || state.variants.size === 0) {
      // M22 hot-path: a caller-provided signature (reconcile already walked
      // the subtree) fills the fresh/empty state without a second walk.
      const knownSig = registrationOptions.signature;
      if (state) state.signature = knownSig !== undefined ? knownSig : signatureOf(node, resolveStyle);
      else state = ensureState(node, knownSig);
    }
    const entry = makeEntry(node, state, spec, variantId);
    return { entry, error: null };
  }

  function invalidateNode(node, knownSignature) {
    const state = byNode.get(node);
    if (!state) return 0;
    const nextVersion = state.version + 1;
    // M22 hot-path: reconcile() already computed the new signature to
    // detect the change; carry it through instead of re-walking the
    // subtree twice more (freshState + registerDefault).
    const signature = knownSignature !== undefined ? knownSignature : signatureOf(node, resolveStyle);
    for (const entry of [...state.variants.values()]) removeEntry(entry);
    byNode.delete(node);
    // Exact-node drop only: invalidation bookkeeping above already visits
    // every affected svg individually (ancestors, descendants), so a
    // walking markDirty would also stale nested svg entries whose own
    // subtree did not change.
    rasterCache.markDirtyExact(node);
    freshState(node, nextVersion, signature);
    const registered = registerDefault(node, { signature });
    if (registered.error) byNode.delete(node);
    return 1;
  }

  function removeNode(node) {
    const state = byNode.get(node);
    if (!state) return 0;
    for (const entry of [...state.variants.values()]) removeEntry(entry);
    byNode.delete(node);
    rasterCache.markDirtyExact(node);
    return 1;
  }

  function clearAll() {
    for (const node of [...byNode.keys()]) rasterCache.markDirtyExact(node);
    entries.clear();
    resourceMapView.clear();
    byNode.clear();
    lastErrors = [];
  }

  function assertAlive(operation) {
    if (disposed) {
      throw new SvgRegistryError(
        'DISPOSED',
        `createSvgResourceRegistry.${operation}: registry has been disposed`,
      );
    }
  }

  function reconcile() {
    const svgs = collectSvgNodes(scanRootOf(currentDoc));
    const svgSet = new Set(svgs);
    let added = 0;
    let removed = 0;
    let changed = 0;
    let unchanged = 0;
    const errors = [];
    for (const node of [...byNode.keys()]) {
      if (!svgSet.has(node) && removeNode(node)) removed += 1;
    }
    for (const node of svgs) {
      const state = byNode.get(node);
      if (!state || state.variants.size === 0) {
        const registered = registerDefault(node, { allowEvict: false });
        if (registered.error) errors.push({ node, error: registered.error });
        else added += 1;
        continue;
      }
      const signature = signatureOf(node, resolveStyle);
      if (signature !== state.signature) {
        invalidateNode(node, signature);
        changed += 1;
      } else {
        unchanged += 1;
      }
    }
    // M22 hot-path: filter in place — the summary's `nodes` array is
    // freshly allocated either way, so no caller-visible aliasing changes.
    const nodes = svgs.filter((node) => {
      const state = byNode.get(node);
      return Boolean(state && state.variants.size > 0);
    });
    lastErrors = errors.map((item) => ({ node: item.node, error: item.error }));
    return { added, removed, changed, unchanged, nodes, errors };
  }

  function onDirtyBatch(batch) {
    if (disposed || !Array.isArray(batch)) return;
    const affected = new Set();
    const candidates = new Set();
    // M22 hot-path: one visited set across the whole batch — records
    // commonly touch sibling subtrees of one large host subtree, and each
    // used to re-walk everything below its node with a fresh set.
    const batchSeen = new Set();
    for (const record of batch) {
      if (!record || typeof record !== 'object') continue;
      const node = record.node;
      if (!node || typeof node !== 'object') continue;
      for (const ancestor of svgAncestorsOf(node)) {
        if (byNode.has(ancestor)) affected.add(ancestor);
      }
      for (const svg of collectSvgNodes(node, null, batchSeen)) {
        if (byNode.has(svg)) affected.add(svg);
        else candidates.add(svg);
      }
    }
    const scanRoot = scanRootOf(currentDoc);
    for (const svg of affected) {
      if (isContained(svg, scanRoot)) invalidateNode(svg);
      else removeNode(svg);
    }
    for (const node of [...byNode.keys()]) {
      if (!isContained(node, scanRoot)) removeNode(node);
    }
    const errors = [];
    for (const svg of candidates) {
      if (byNode.has(svg) || !isContained(svg, scanRoot)) continue;
      const registered = registerDefault(svg, { allowEvict: false });
      if (registered.error) errors.push({ node: svg, error: registered.error });
    }
    lastErrors = errors;
  }

  function dirtySourceOf(root) {
    if (root && typeof root.onDirtyBatch === 'function') return root;
    const hostDoc = root ? root.ownerDocument : null;
    if (hostDoc && typeof hostDoc.onDirtyBatch === 'function') return hostDoc;
    return null;
  }

  function subscribe() {
    unsubscribe = null;
    const source = dirtySourceOf(currentDoc);
    if (source) {
      try {
        const off = source.onDirtyBatch(onDirtyBatch);
        if (typeof off === 'function') unsubscribe = off;
      } catch {
        unsubscribe = null;
      }
    }
  }

  function unsubscribeDirty() {
    const off = unsubscribe;
    unsubscribe = null;
    if (off) {
      try { off(); } catch { /* disposal stays best-effort */ }
    }
  }

  function applyTextureOptions(entry, variantOptions) {
    const resource = entry.resource;
    if (!resource || !variantOptions || typeof variantOptions !== 'object') return;
    if (typeof variantOptions.textureRef === 'number'
      && Number.isFinite(variantOptions.textureRef)) {
      resource.textureRef = variantOptions.textureRef;
      entry.textureRef = variantOptions.textureRef;
    }
    if (typeof variantOptions.page === 'number' && Number.isFinite(variantOptions.page)) {
      resource.page = variantOptions.page;
      entry.page = variantOptions.page;
    }
  }

  function get(node, variantOptions) {
    if (disposed || !node || typeof node !== 'object') return undefined;
    const state = byNode.get(node);
    if (!state) return undefined;
    if (hasVariantOptions(variantOptions)) {
      // M786: resolve through the same spec ensure() uses, so a bare or
      // size-only lookup finds the scan-registered default variant
      // instead of a scope-fingerprinted twin.
      const spec = bareSpecFor(node, variantOptions);
      return state.variants.get(variantIdFor(spec));
    }
    if (state.defaultVariantId === null || state.defaultVariantId === undefined) {
      return undefined;
    }
    return state.variants.get(state.defaultVariantId);
  }

  function buildRasterOptions(spec) {
    const rasterOptions = {
      width: spec.width === null ? undefined : spec.width,
      height: spec.height === null ? undefined : spec.height,
      dpr: spec.dpr,
      resolveStyle: resolveStyle === null ? undefined : resolveStyle,
    };
    if (spec.explicitColor !== null && spec.explicitColor !== undefined) {
      rasterOptions.overrideColor = spec.explicitColor;
    } else if (spec.color) {
      rasterOptions.color = spec.color;
    }
    if (spec.customProps !== null && spec.customProps !== undefined) {
      rasterOptions.customProps = spec.customProps;
    }
    return rasterOptions;
  }

  async function decodeEntry(node, entry, spec, variantOptions) {
    if (entry.status === 'ready' && entry.resource) {
      applyTextureOptions(entry, variantOptions);
      touch(entry);
      return entry.resource;
    }
    if (entry.status === 'error' && entry.error
      && entry.error.code === 'BAD_DIMENSIONS'
      && (entry.width === null || entry.height === null)) {
      throw entry.error;
    }
    if (entry.promise) return entry.promise;

    entry.status = 'pending';
    entry.error = null;
    entry.color = spec.color;
    entry.colorExplicit = spec.explicitColor !== null && spec.explicitColor !== undefined
      ? spec.explicitColor
      : null;
    entry.customProps = spec.customProps !== null && spec.customProps !== undefined
      ? spec.customProps
      : null;
    entry.scopeKey = spec.scopeKey ?? '';
    const v = variantOptions && typeof variantOptions === 'object' ? variantOptions : {};
    const textureRef = typeof v.textureRef === 'number' && Number.isFinite(v.textureRef)
      ? v.textureRef
      : undefined;
    const page = typeof v.page === 'number' && Number.isFinite(v.page)
      ? v.page
      : undefined;

    entry.promise = (async () => {
      try {
        const decoded = await rasterCache.rasterize(node, buildRasterOptions(spec));
        if (disposed || entries.get(entry.key) !== entry) {
          throw new SvgRegistryError(
            'STALE',
            'createSvgResourceRegistry.ensure: entry was invalidated while decoding',
            { key: entry.key, node },
          );
        }
        const resource = {
          image: decoded.image,
          width: spec.width,
          height: spec.height,
          naturalWidth: decoded.width,
          naturalHeight: decoded.height,
          src: entry.key,
          resourceId: entry.key,
        };
        if (textureRef !== undefined) {
          resource.textureRef = textureRef;
          entry.textureRef = textureRef;
        }
        if (page !== undefined) {
          resource.page = page;
          entry.page = page;
        }
        entry.resource = resource;
        entry.status = 'ready';
        entry.error = null;
        resourceMapView.set(entry.key, resource);
        touch(entry);
        return resource;
      } catch (err) {
        if (!disposed && entries.get(entry.key) === entry) {
          entry.status = 'error';
          entry.error = err;
        }
        throw err;
      } finally {
        entry.promise = null;
      }
    })();
    entry.promise.catch(() => {});
    return entry.promise;
  }

  async function ensure(node, variantOptions = {}) {
    assertAlive('ensure');
    if (!node || typeof node !== 'object' || node.nodeType !== 1) {
      throw new SvgRegistryError(
        'BAD_NODE',
        'createSvgResourceRegistry.ensure: an <svg> node is required',
        { node: node ?? undefined },
      );
    }
    if (!isSvgElement(node)) {
      throw new SvgRegistryError(
        'NOT_SVG',
        'createSvgResourceRegistry.ensure: node is not an <svg> element',
        { node },
      );
    }
    if (!isContained(node)) {
      throw new SvgRegistryError(
        'NOT_IN_DOCUMENT',
        'createSvgResourceRegistry.ensure: <svg> node is not inside the registered root',
        { node },
      );
    }
    const spec = bareSpecFor(node, variantOptions);
    const variantId = variantIdFor(spec);
    let state = byNode.get(node);
    if (state && state.variants.size === 0) {
      byNode.delete(node);
      state = undefined;
    }
    const priorState = state;
    let entry = state ? state.variants.get(variantId) : undefined;
    if (!entry) {
      if (entries.size >= maxEntries && !tryEvict()) throw capError(node);
      let target = byNode.get(node);
      if (!target) {
        target = ensureState(node);
        if (priorState) {
          target.version = priorState.version;
          target.signature = priorState.signature;
        }
      }
      state = target;
      entry = state.variants.get(variantId);
      if (!entry) entry = makeEntry(node, state, spec, variantId);
    }
    return decodeEntry(node, entry, spec, variantOptions);
  }

  // M786: decode one exact registered entry (entry object or key string)
  // without re-resolving the node's variant identity. Boot tracks every
  // pending entry by key; resolving through ensure(node) would mint/find
  // the default variant of the node and leave a scoped twin (or the
  // scan default when ensure resolves scoped) pending forever. The
  // entry's own stored spec fields drive the rasterize, exactly like
  // ensureAll's per-entry spec. Fails closed: unknown/removed entries
  // reject STALE (the boot handler already skips STALE), nodes outside
  // the registered root reject NOT_IN_DOCUMENT, disposed registries
  // reject DISPOSED.
  async function ensureEntry(entryOrKey, variantOptions = {}) {
    assertAlive('ensureEntry');
    const entry = typeof entryOrKey === 'string'
      ? entries.get(entryOrKey)
      : entryOrKey;
    if (!entry || typeof entry !== 'object' || entries.get(entry.key) !== entry) {
      throw new SvgRegistryError(
        'STALE',
        'createSvgResourceRegistry.ensureEntry: entry is no longer registered',
        { key: typeof entryOrKey === 'string' ? entryOrKey : (entryOrKey && entryOrKey.key), node: entryOrKey && entryOrKey.node },
      );
    }
    const node = entry.node;
    if (!isContained(node)) {
      throw new SvgRegistryError(
        'NOT_IN_DOCUMENT',
        'createSvgResourceRegistry.ensureEntry: <svg> node is not inside the registered root',
        { node, key: entry.key },
      );
    }
    const spec = {
      width: entry.width,
      height: entry.height,
      dpr: entry.dpr,
      color: entry.color,
      explicitColor: entry.colorExplicit ?? null,
      customProps: entry.customProps ?? null,
      scopeKey: entry.scopeKey ?? '',
    };
    return decodeEntry(node, entry, spec, variantOptions);
  }

  async function ensureAll(variantOptions = {}) {
    assertAlive('ensureAll');
    const snapshot = [...entries.values()];
    let firstError = null;
    for (const entry of snapshot) {
      if (entries.get(entry.key) !== entry) continue;
      if (!isContained(entry.node)) {
        if (!firstError) {
          firstError = new SvgRegistryError(
            'NOT_IN_DOCUMENT',
            'createSvgResourceRegistry.ensureAll: <svg> node is not inside the registered root',
            { node: entry.node },
          );
        }
        continue;
      }
      const spec = {
        width: entry.width,
        height: entry.height,
        dpr: entry.dpr,
        color: entry.color,
        explicitColor: entry.colorExplicit ?? null,
        customProps: entry.customProps ?? null,
        scopeKey: entry.scopeKey ?? '',
      };
      try {
        await decodeEntry(entry.node, entry, spec, variantOptions);
      } catch (err) {
        if (!firstError) firstError = err;
      }
    }
    if (firstError) throw firstError;
    return resourceMapView;
  }

  function scan() {
    assertAlive('scan');
    return reconcile();
  }

  function refresh(nextDoc) {
    assertAlive('refresh');
    if (nextDoc !== undefined && nextDoc !== null) {
      if (typeof nextDoc !== 'object'
        || (nextDoc.nodeType !== 9 && nextDoc.nodeType !== 1
          && nextDoc.nodeType !== 11 && !Array.isArray(nextDoc.childNodes))) {
        throw new TypeError('createSvgResourceRegistry.refresh: doc must be a host root node');
      }
      if (nextDoc !== currentDoc) {
        unsubscribeDirty();
        clearAll();
        currentDoc = nextDoc;
        subscribe();
      }
    }
    const summary = reconcile();
    summary.doc = currentDoc;
    return summary;
  }

  function markDirty(node) {
    if (disposed || !node || typeof node !== 'object') return 0;
    const affected = new Set();
    for (const ancestor of svgAncestorsOf(node)) {
      if (byNode.has(ancestor)) affected.add(ancestor);
    }
    for (const svg of collectSvgNodes(node)) {
      if (byNode.has(svg)) affected.add(svg);
    }
    const scanRoot = scanRootOf(currentDoc);
    let invalidated = 0;
    for (const svg of affected) {
      if (isContained(svg, scanRoot)) invalidated += invalidateNode(svg);
      else invalidated += removeNode(svg);
    }
    return invalidated;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    unsubscribeDirty();
    clearAll();
    rasterCache.clear();
  }

  subscribe();
  reconcile();

  return {
    entries,
    resourceMap: resourceMapView,
    rasterCache,
    get maxEntries() { return maxEntries; },
    get rootFontSize() { return defaultRootFontSize; },
    get disposed() { return disposed; },
    get doc() { return currentDoc; },
    get lastErrors() { return lastErrors.map((item) => ({ node: item.node, error: item.error })); },
    get(node, variantOptions) { return get(node, variantOptions); },
    has(node, variantOptions) { return get(node, variantOptions) !== undefined; },
    ensure,
    ensureEntry,
    ensureAll,
    scan,
    refresh,
    markDirty,
    dispose,
    clear() {
      if (disposed) return;
      clearAll();
      rasterCache.clear();
    },
    size() { return entries.size; },
    keys() { return [...entries.keys()]; },
    nodes() {
      const out = [];
      for (const entry of entries.values()) {
        if (!out.includes(entry.node)) out.push(entry.node);
      }
      return out;
    },
  };
}

export { SvgRasterError };
