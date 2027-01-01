/**
 * Test-only JS oracle for SVG serialization (formerly the production
 * serializer).
 *
 * `serializeSvgNode` is the byte-parity reference for the Rust
 * `crates/audit-svg-kernel` serializer: production code routes through
 * `svg-core-adapter.mjs` / `svg-serialize.mjs` (unified core `air_svg_*`),
 * and only parity/oracle tests import this module. All shared helper logic
 * lives in `svg-query.mjs`; this file keeps the oracle serializer
 * traversal and re-exports `svgToDataUrl` from the shared helper module.
 */
import { UNIT } from '../air-contracts/style-contract.mjs';
import { matchSelector } from '../air-style/selector.mjs';
import { matchesMedia } from '../air-style/media-query.mjs';
import { SVG_NS, canonicalAttrName, canonicalSvgTagName, kebabToCamel } from '../air-vnode/helpers.mjs';
import { XLINK_NS, MAX_DEPTH, DEFAULT_COLOR, DROP_TAGS, SVG_ELEMENT_ALLOWLIST, SVG_TAG_CANONICAL_EXTRA, SVG_LOCAL_NAME_RE, XML_ATTR_NAME_RE, ALLOWED_XML_ATTRS, CSS_PROP_NAME_RE, VAR_TOKEN_RE, UNSAFE_ATTR_TOKEN_RE, TEXT_ESCAPE_MAP, ATTR_ESCAPE_MAP, CSS_PAINT_SAFE_NOSCAN_RE, CSS_DECL_SAFE_NOSCAN_RE, URL_ATTRS, PRESENTATION_PROPS, OPACITY_PROPS, RESOLVED_KEYWORD_PROPS, STRICT_VAR_PROPS, RESOLVED_URL_PROPS, KEYWORD_ONLY_PROPS, INHERITABLE_BAKE_PROPS, RESOLVED_EXTRA_PROPS, RESET_EXTRA_INITIAL_VALUES, CSS_PRESENTATION_ATTRS, BAKE_PROPS, PRESENTATION_PLUS_EXTRA_PROPS, PRESENTATION_CAMEL_NAMES, BAKE_PROPS_LIST, INLINE_ATTR_FOLD_PROPS, RECORD_NORMALIZED, RECORD_OPACITY_CASCADE, RESOLVED_RESETS, RESOLVED_DIRECT_CASCADES, DEFAULT_RESOLVER_VIEWPORT, RESET_CAPABLE_PROPS, RESET_NON_INHERITED_PROPS, CSS_INITIAL_VALUES, hasUnpairedSurrogate, isXmlNoncharacter, isXmlSafeBmpCode, hasXmlInvalidChar, xmlSafeText, escapeText, escapeAttr, clamp01, fmtNum, fmtDim, isCurrentColorValue, isCssIdentChar, findMatchingParen, indexOfTopLevelComma, bakeCurrentColor, PAINT_ALPHA_PROPS, PAINT_ALPHA_PAIRS, splitTopLevelSlash, parsePaintAlphaToken, hslChannelsToOpaqueRgb, splitOpaquePaintColor, tagLowerOf, resolveElementTag, childrenOf, textDataOf, attrEntries, nodeAttrValue, cssNewlineLengthAt, isCssValidEscapeAt, consumeCssEscapeEnd, isCssIdentStartAt, consumeCssIdentEnd, stripCssComments, decodeCssEscapes, decodeCssForScan, scanCssUrls, maskCssUrlTokens, RESOURCE_FN_NAMES, normalizeResourceFunctionName, resourceArgIsUnsafe, isAllowedResourceBareToken, validateResourceFunctionArgs, cssResourceFunctionsAreSafe, hasOddTrailingBackslash, isStructuralCssEscapeCode, hasStructuralCssEscape, hasUnclosedCssString, quotesOnlyInsideUrls, normalizeUrlProbe, isSafeFragmentUrl, isSafeDataImageUrl, isSafeDataFontUrl, isSafeStyleUrlTarget, isSafeUrlAttrValue, analyzeCssTokens, sanitizeCssPaintValue, sanitizeCssDeclarationValue, PAINT_FALLBACK_FN_NAMES, PAINT_FALLBACK_WIDE_KEYWORDS, isValidStrictFoldValue, isPaintServerProp, isValidPaintFallbackToken, recoverPaintServerFallback, sanitizePaintServerValue, sanitizeFontFamilyValue, sanitizeResolvedPresentationValue, STYLE_VAR_PROPS, rewriteStyleVarTokens, rewriteStylePaintFallbacks, isSafeAttrValue, isSafeAttrValueClean, buildAttrMap, normalizeStyleProp, indexOfTopColon, parseStyleDecls, BACKGROUND_SYNTH_NAMES, LOWER_VENDOR_STYLE_RE, backgroundShorthandWouldSynth, entriesStyleDecls, plainStyleObjectDecls, collectInlineDecls, sanitizeStyleDecls, formatDecls, buildDeclIndex, winnerOf, lastValueOf, winningInlineDecl, parseOpacityValue, isStyleRecord, formatRecordColor, CUSTOM_PROP_NAME_RE, resolveVarTokens, fallbackResolvesConcretely, customScopeFor, resolvedCustomScopeFor, normalizeResolved, CUSTOM_PROPS, readResolverEntry, normalizeCascadePropName, compareCascadeDecl, collectResolverCandidates, formatInheritedResetValue, resolveInheritedResetValue, computeResolverResets, computeResolverDirectCascades, readResolverCascaded, resolveStyleFor, safeGet, parseViewBox, PAR_ALIGN_RE, parsePreserveAspectRatio, parAlignOffset, allFiniteMatrix, viewportTransform, svgViewportTransform, resolveNestedViewport, svgNestedViewportSize, fmtMatrixNum, matrixTransformAttr, attrValueFor, parseSvgLengthAttr, svgIntrinsicSizeOf, svgAspectRatioOf, parseCssLengthPx, recordLengthPx, cssWidthFromRaw, svgCssWidthPxOf, mergeCustomPropsIntoScope, buildCustomScopeFor, resolveVarTokenValue, rootScopePieces, rootColorFromPieces, rootFillFromPieces, rootEffectiveColor, rootEffectiveColorAndFill, rootEffectiveFill, resolvedStyleSignature, normalizeColorCandidate } from './svg-query.mjs';
// M241: carrier flags shared with svg-query through the global symbol
// registry (svg-query's export list is pinned by the M583 leaf-import
// contract).
const RECORD_VISIBILITY = Symbol.for('airSvgRecordVisibility');
const RECORD_INHERITED_ONLY = Symbol.for('airSvgRecordInheritedOnly');
const RECORD_VISIBILITY_DIRECT = Symbol.for('airSvgRecordVisibilityDirect');
export { svgToDataUrl, svgViewportTransform, svgNestedViewportSize, svgIntrinsicSizeOf, svgAspectRatioOf, svgCssWidthPxOf, mergeCustomPropsIntoScope, buildCustomScopeFor, resolveVarTokenValue, rootEffectiveColor, rootEffectiveColorAndFill, rootEffectiveFill, resolvedStyleSignature } from './svg-query.mjs';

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
  // M241: kernel v2 records carry their computed (possibly inherited) values;
  // svg-query marks the inheritable ones that equal the parent's computed
  // value, so they never clobber an authored presentation attribute.
  const recordInheritedOnly = resolved && Array.isArray(resolved[RECORD_INHERITED_ONLY])
    ? resolved[RECORD_INHERITED_ONLY]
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
  const inheritedVisibility = ctx.visibilityState || null;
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
          && attrs.has(prop)
          && ((directCascades !== null && !directCascades.has(prop))
            || (recordInheritedOnly !== null && recordInheritedOnly.includes(prop)))) {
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
  // M241: a kernel v2 record's *directly declared* `visibility: visible` must
  // be carried when the standalone parent emits a hiding value: without the
  // explicit child carrier the viewer would inherit `hidden` from the emitted
  // ancestor attribute. Only a direct declaration qualifies — the kernel's
  // initial/inherited `visible` (same as the parent's computed value) must
  // not un-hide a subtree whose hide came from an authored ancestor attribute
  // the kernel never reads.
  if (resolved && resolved[RECORD_NORMALIZED] === true
    && resolved[RECORD_VISIBILITY] === 'visible'
    && resolved[RECORD_VISIBILITY_DIRECT] === true
    && !overrides.has('visibility')
    && (inheritedVisibility === 'hidden' || inheritedVisibility === 'collapse')) {
    overrides.set('visibility', 'visible');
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
        && (resolved[RECORD_NORMALIZED] === true
          || resolved[RESOLVED_DIRECT_CASCADES] instanceof Set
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
    // M241: track the visibility value this element actually emits so a
    // descendant whose kernel-computed visibility is `visible` can carry an
    // explicit attribute instead of inheriting the ancestor's hide.
    const prevVisibility = ctx.visibilityState || null;
    const emittedVisibility = attrs.has('visibility')
      ? String(attrs.get('visibility').value || '').trim().toLowerCase()
      : prevVisibility;
    ctx.visibilityState = emittedVisibility || null;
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
      ctx.visibilityState = prevVisibility;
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
