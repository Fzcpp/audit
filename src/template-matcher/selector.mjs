import {
  computeBaseShapeKeys,
  computeShapeKeys,
  DEFAULT_STATE_CLASSES,
  parseHtmlFragmentTree,
  parseShapeSignature,
  shapeKeysFromSignature,
} from './shape-key.mjs';

const STATE_CLASS_SET = new Set(DEFAULT_STATE_CLASSES);

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function entrySortKey(entry) {
  const templateId = entry.templateId === undefined || entry.templateId === null ? '' : String(entry.templateId);
  const templateSourceId = entry.templateSourceId === undefined || entry.templateSourceId === null ? '' : String(entry.templateSourceId);
  const componentShapeKey = entry.componentShapeKey === undefined || entry.componentShapeKey === null ? '' : String(entry.componentShapeKey);
  return `${templateId}\u0000${templateSourceId}\u0000${componentShapeKey}`;
}

function stableEntryOrder(entries) {
  return entries
    .map((entry, index) => ({ entry, index, sortKey: entrySortKey(entry) }))
    .sort((a, b) => compareCodeUnits(a.sortKey, b.sortKey) || (a.index - b.index))
    .map((item) => item.entry);
}

function cloneRegistryValue(value, seen) {
  if (value === null || typeof value !== 'object') return value;
  const cache = seen || new Map();
  if (cache.has(value)) return cache.get(value);
  if (Array.isArray(value)) {
    const out = [];
    cache.set(value, out);
    for (const item of value) out.push(cloneRegistryValue(item, cache));
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out = {};
  cache.set(value, out);
  for (const key of Object.keys(value)) out[key] = cloneRegistryValue(value[key], cache);
  for (const key of Object.getOwnPropertySymbols(value)) {
    if (Object.prototype.propertyIsEnumerable.call(value, key)) {
      out[key] = cloneRegistryValue(value[key], cache);
    }
  }
  return out;
}

function collectStateClasses(elInfo) {
  const out = new Set();
  const visit = (node) => {
    if (!node || node.tag === '#text') return;
    for (const a of node.attrs || []) {
      if (a.nameLower !== 'class') continue;
      for (const cls of String(a.value || '').split(/\s+/)) {
        if (!cls) continue;
        if (cls.startsWith('is-') || cls.startsWith('rarity-') || STATE_CLASS_SET.has(cls) || /^\d+$/.test(cls)) {
          out.add(cls);
        }
      }
    }
    for (const child of node.children || []) visit(child);
  };
  if (typeof elInfo.html === 'string') {
    visit(parseHtmlFragmentTree(elInfo.html));
  } else if (elInfo.className || elInfo.classes) {
    const raw = Array.isArray(elInfo.classes) ? elInfo.classes.join(' ') : (elInfo.className || elInfo.classes);
    for (const cls of String(raw).split(/\s+/)) {
      if (cls && (cls.startsWith('is-') || cls.startsWith('rarity-') || STATE_CLASS_SET.has(cls) || /^\d+$/.test(cls))) out.add(cls);
    }
  }
  return Array.from(out);
}

function normalizeTag(tag) {
  if (tag === undefined || tag === null) return null;
  return String(tag).toLowerCase();
}

function variantListOf(entry) {
  if (!entry || typeof entry !== 'object') return [];
  const out = [];
  if (Array.isArray(entry.variantKeys)) out.push(...entry.variantKeys.filter((v) => v !== undefined && v !== null));
  else if (typeof entry.variantKeys === 'string') out.push(entry.variantKeys);
  if (entry.variantKey !== undefined && entry.variantKey !== null && !out.includes(entry.variantKey)) {
    out.push(entry.variantKey);
  }
  return out;
}

function baseKeyOfEntry(entry) {
  if (!entry) return null;
  if (typeof entry.baseComponentShapeKey === 'string' && entry.baseComponentShapeKey) {
    return entry.baseComponentShapeKey;
  }
  if (typeof entry.stateNeutralComponentShapeKey === 'string' && entry.stateNeutralComponentShapeKey) {
    return entry.stateNeutralComponentShapeKey;
  }
  if (typeof entry.componentShapeSignature === 'string' && entry.componentShapeSignature.startsWith('root(')) {
    try {
      const strictFromSig = shapeKeysFromSignature(entry.componentShapeSignature).componentShapeKey;
      if (!entry.componentShapeKey || strictFromSig === entry.componentShapeKey) {
        return shapeKeysFromSignature(entry.componentShapeSignature, { normalized: true }).componentShapeKey;
      }
    } catch {
      return entry.componentShapeKey || null;
    }
  }
  return entry.componentShapeKey || null;
}

function rootTagsFromTagShapeKey(tagShapeKey) {
  if (typeof tagShapeKey !== 'string' || !tagShapeKey.startsWith('root(')) return null;
  try {
    const tree = parseShapeSignature(tagShapeKey);
    return tree.children.map((c) => normalizeTag(c.tag));
  } catch {
    return null;
  }
}

function buildElShape(elInfo, context) {
  const explicitKey = typeof elInfo.componentShapeKey === 'string' && elInfo.componentShapeKey
    ? elInfo.componentShapeKey
    : (elInfo.shape && typeof elInfo.shape.componentShapeKey === 'string' ? elInfo.shape.componentShapeKey : null);
  const html = typeof elInfo.html === 'string'
    ? elInfo.html
    : (typeof elInfo.markup === 'string' ? elInfo.markup : (typeof elInfo.innerHTML === 'string' ? elInfo.innerHTML : undefined));
  const fragmentChildren = Array.isArray(elInfo.childNodes)
    ? elInfo.childNodes
    : (context.fragment === true || elInfo.innerHTMLKind !== undefined ? elInfo.children : undefined);

  if (typeof html === 'string') {
    const strict = computeShapeKeys(html);
    const base = computeBaseShapeKeys(html);
    return {
      componentShapeKey: strict.componentShapeKey,
      tagShapeKey: strict.tagShapeKey,
      baseComponentShapeKey: base.componentShapeKey,
      elementCount: strict.elementCount,
      rootTags: rootTagsFromTagShapeKey(strict.tagShapeKey),
      tagFromHost: false,
      hasConcreteShape: true,
    };
  }

  if (fragmentChildren !== undefined) {
    const holder = { fragment: true, children: fragmentChildren };
    const strict = computeShapeKeys(holder);
    const base = computeBaseShapeKeys(holder);
    return {
      componentShapeKey: strict.componentShapeKey,
      tagShapeKey: strict.tagShapeKey,
      baseComponentShapeKey: base.componentShapeKey,
      elementCount: strict.elementCount,
      rootTags: rootTagsFromTagShapeKey(strict.tagShapeKey),
      tagFromHost: false,
      hasConcreteShape: true,
    };
  }

  if (explicitKey) {
    const tagShapeKey = typeof elInfo.tagShapeKey === 'string' ? elInfo.tagShapeKey : null;
    return {
      componentShapeKey: explicitKey,
      tagShapeKey,
      baseComponentShapeKey: typeof elInfo.baseComponentShapeKey === 'string' && elInfo.baseComponentShapeKey
        ? elInfo.baseComponentShapeKey
        : explicitKey,
      elementCount: typeof elInfo.elementCount === 'number' ? elInfo.elementCount : undefined,
      rootTags: tagShapeKey ? rootTagsFromTagShapeKey(tagShapeKey) : (elInfo.tagName ? [normalizeTag(elInfo.tagName)] : null),
      tagFromHost: !tagShapeKey,
      hostOnly: false,
      hasConcreteShape: Boolean(tagShapeKey),
    };
  }

  if (elInfo.hostTagName && !elInfo.tagName && !elInfo.tag) {
    return {
      componentShapeKey: null,
      tagShapeKey: null,
      baseComponentShapeKey: null,
      elementCount: undefined,
      rootTags: null,
      tagFromHost: true,
      hostOnly: true,
      hasConcreteShape: false,
    };
  }

  if (elInfo.tagName || elInfo.tag) {
    const hasChildInfo = Array.isArray(elInfo.children) || elInfo.childTagNames !== undefined || elInfo.childSummary !== undefined;
    const strict = computeShapeKeys(elInfo);
    const base = computeBaseShapeKeys(elInfo);
    return {
      componentShapeKey: strict.componentShapeKey,
      tagShapeKey: strict.tagShapeKey,
      baseComponentShapeKey: base.componentShapeKey,
      elementCount: strict.elementCount,
      rootTags: rootTagsFromTagShapeKey(strict.tagShapeKey),
      tagFromHost: !hasChildInfo,
      hostOnly: !hasChildInfo,
      hasConcreteShape: true,
    };
  }

  return null;
}

function isTagConsistent(entry, elInfo, elShape, allowHostOnly = false) {
  if (!entry || !elShape) return false;
  const elTag = normalizeTag(elInfo.tagName || elInfo.tag);
  const entryHostTag = normalizeTag(entry.hostTagName || entry.hostTag);
  if (entryHostTag) {
    const actualHostTag = normalizeTag(elInfo.hostTagName || elInfo.tagName || elInfo.tag);
    if (actualHostTag !== entryHostTag) return false;
  }
  const parentTag = entry.parentTagName || entry.requiredParentTagName;
  if (parentTag !== undefined && parentTag !== null) {
    const actualParent = normalizeTag(elInfo.parentTagName || (elInfo.context && elInfo.context.parentTagName));
    if (actualParent !== normalizeTag(parentTag)) return false;
  }

  if (entry.tagShapeKey && elTag !== null && elTag !== undefined) {
    const expectedRootTags = rootTagsFromTagShapeKey(entry.tagShapeKey);
    if (expectedRootTags && expectedRootTags.length > 0 && !expectedRootTags.includes(elTag)) {
      return false;
    }
  }

  if (allowHostOnly && elShape.hostOnly) return true;

  const entryExplicitTag = entry.tagName !== undefined ? entry.tagName : entry.rootTagName;
  if (entryExplicitTag !== undefined && entryExplicitTag !== null) {
    const expected = normalizeTag(entryExplicitTag);
    if (elTag !== null && elTag !== undefined) return elTag === expected;
    if (elShape.rootTags && elShape.rootTags.length === 1) return elShape.rootTags[0] === expected;
    return false;
  }

  if (elShape.tagShapeKey && entry.tagShapeKey) {
    return elShape.tagShapeKey === entry.tagShapeKey;
  }

  if (elShape.tagFromHost) return true;

  if (entry.tagShapeKey) {
    const expectedRootTags = rootTagsFromTagShapeKey(entry.tagShapeKey);
    if (expectedRootTags && elShape.rootTags) {
      if (expectedRootTags.length !== elShape.rootTags.length) return false;
      return expectedRootTags.every((t, idx) => t === elShape.rootTags[idx]);
    }
  }
  return true;
}

function variantMatchesEntry(entry, requestedVariant) {
  const list = variantListOf(entry);
  if (requestedVariant !== undefined && requestedVariant !== null) {
    if (list.length === 0) return true;
    return list.includes(requestedVariant);
  }
  return true;
}

function resolveDefaultVariant(entry, requestedVariant) {
  if (requestedVariant !== undefined && requestedVariant !== null) return requestedVariant;
  if (entry.variantKey !== undefined && entry.variantKey !== null) return entry.variantKey;
  const list = variantListOf(entry);
  if (list.includes('default')) return 'default';
  if (list.length === 1) return list[0];
  return null;
}

function exactTemplateVariant(entry, requestedVariant) {
  const list = variantListOf(entry);
  if (requestedVariant !== undefined && requestedVariant !== null) {
    if (!list.includes(requestedVariant)) return { ok: false };
    return { ok: true, variantKey: requestedVariant };
  }
  if (entry.variantKey !== undefined && entry.variantKey !== null) {
    return { ok: true, variantKey: entry.variantKey };
  }
  if (list.includes('default')) return { ok: true, variantKey: 'default' };
  if (list.length === 0) return { ok: true, variantKey: null };
  return { ok: false };
}

function isAllowedByList(allowedVariants, variantKey) {
  if (allowedVariants === undefined || allowedVariants === null) return true;
  if (allowedVariants === '*') return true;
  if (Array.isArray(allowedVariants)) {
    if (allowedVariants.includes('*')) return true;
    if (variantKey === undefined || variantKey === null) return false;
    return allowedVariants.some((item) => {
      if (typeof item === 'string') return item === variantKey;
      if (item && typeof item === 'object') {
        const k = item.variantKey !== undefined ? item.variantKey : item.key;
        return k === variantKey;
      }
      return false;
    });
  }
  if (typeof allowedVariants === 'object') {
    if (variantKey === undefined || variantKey === null) return false;
    if (Object.prototype.hasOwnProperty.call(allowedVariants, variantKey)) {
      return allowedVariants[variantKey] !== false && allowedVariants[variantKey] !== null;
    }
  }
  return false;
}

function collectVariantShapes(entry) {
  const out = [];
  const pushItem = (item, keyHint) => {
    if (!item) return;
    if (typeof item === 'string') {
      if (keyHint !== undefined) out.push({ variantKey: keyHint, componentShapeKey: item });
      return;
    }
    if (typeof item !== 'object') return;
    const variantKey = item.variantKey !== undefined ? item.variantKey : (item.key !== undefined ? item.key : keyHint);
    let componentShapeKey = item.componentShapeKey || item.shapeKey || null;
    if (!componentShapeKey && item.componentShapeSignature) {
      try {
        componentShapeKey = shapeKeysFromSignature(item.componentShapeSignature).componentShapeKey;
      } catch {
        componentShapeKey = null;
      }
    }
    if (variantKey !== undefined && componentShapeKey) {
      out.push({ variantKey, componentShapeKey });
    }
  };

  if (Array.isArray(entry.variants)) {
    for (const v of entry.variants) pushItem(v);
  } else if (entry.variants && typeof entry.variants === 'object') {
    for (const k of Object.keys(entry.variants).sort(compareCodeUnits)) pushItem(entry.variants[k], k);
  }

  if (Array.isArray(entry.variantShapes)) {
    for (const v of entry.variantShapes) pushItem(v);
  } else if (entry.variantShapes && typeof entry.variantShapes === 'object') {
    for (const k of Object.keys(entry.variantShapes).sort(compareCodeUnits)) pushItem(entry.variantShapes[k], k);
  }

  if (Array.isArray(entry.allowedVariants)) {
    for (const item of entry.allowedVariants) {
      if (item && typeof item === 'object') pushItem(item);
    }
  } else if (entry.allowedVariants && typeof entry.allowedVariants === 'object') {
    for (const k of Object.keys(entry.allowedVariants).sort(compareCodeUnits)) pushItem(entry.allowedVariants[k], k);
  }
  return out
    .map((item, index) => ({
      item,
      index,
      sortKey: `${String(item.variantKey)}\u0000${String(item.componentShapeKey)}`,
    }))
    .sort((a, b) => compareCodeUnits(a.sortKey, b.sortKey) || (a.index - b.index))
    .map((wrapped) => wrapped.item);
}

function isTextTarget(elInfo, context) {
  const values = [
    context.target,
    context.slotType,
    context.updateTarget,
    context.slotTarget,
    elInfo.updateTarget,
    elInfo.slotType,
    elInfo.targetKind,
    elInfo.target === 'text' ? 'text' : undefined,
    elInfo.kind === 'text' ? 'text' : undefined,
  ];
  for (const v of values) {
    if (v === 'text' || v === 'TextSlot') return true;
  }
  return false;
}

function textSlotCountOfEntry(entry) {
  if (typeof entry.textSlotCount === 'number') return entry.textSlotCount;
  if (entry.slotCounts && typeof entry.slotCounts.TextSlot === 'number') return entry.slotCounts.TextSlot;
  if (Array.isArray(entry.slots) && entry.slots.length > 0) {
    return entry.slots.filter((s) => s && (s.type === 'text' || s.type === 'TextSlot')).length;
  }
  return undefined;
}

function expectedTextSlotCount(elInfo, context) {
  if (typeof context.textSlotCount === 'number') return context.textSlotCount;
  if (typeof elInfo.textSlotCount === 'number') return elInfo.textSlotCount;
  if (Array.isArray(elInfo.textSlots)) return elInfo.textSlots.length;
  if (typeof elInfo.textSlots === 'number') return elInfo.textSlots;
  return undefined;
}

function checkL1Admission(entry, elInfo, context) {
  if (entry.intrinsicWidthIsolation !== true) return false;

  const supportedTypes = entry.supportedSlotTypes;
  let typeListCount;
  if (Array.isArray(supportedTypes)) {
    typeListCount = supportedTypes.filter((t) => t === 'text' || t === 'TextSlot').length;
    if (supportedTypes.length > 0 && typeListCount === 0) return false;
  }

  const declaredCount = textSlotCountOfEntry(entry);
  const candidateCount = declaredCount !== undefined ? declaredCount : typeListCount;
  const expectedCount = expectedTextSlotCount(elInfo, context);

  if (expectedCount !== undefined) {
    if (expectedCount <= 0) return false;
    if (candidateCount !== undefined && candidateCount > 0) {
      if (context.slotName !== undefined || context.slotIndex !== undefined) {
        if (expectedCount > candidateCount) return false;
      } else if (candidateCount !== expectedCount) {
        return false;
      }
      return true;
    }
    return candidateCount === undefined && expectedCount === 1;
  }

  if (candidateCount !== undefined && candidateCount <= 0 && declaredCount !== undefined) return false;
  return true;
}

function dedupeCandidates(lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      if (!item || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
    }
  }
  return stableEntryOrder(out);
}

function preferContextCandidates(candidates, requestedTemplateSourceId, requestedVariant) {
  let pool = stableEntryOrder(candidates);
  if (requestedTemplateSourceId !== undefined && requestedTemplateSourceId !== null) {
    const sameSource = pool.filter(
      (e) => e.templateSourceId !== undefined && e.templateSourceId !== null && String(e.templateSourceId) === String(requestedTemplateSourceId),
    );
    if (sameSource.length > 0) pool = sameSource;
  }
  if (requestedVariant !== undefined && requestedVariant !== null) {
    const sameVariant = pool.filter((e) => variantListOf(e).includes(requestedVariant));
    if (sameVariant.length > 0) pool = sameVariant;
  }
  return pool;
}

function tagShapeCompatibleForVariant(entry, elInfo, elShape) {
  const elTag = normalizeTag(elInfo.tagName || elInfo.tag);
  if (entry.tagShapeKey && elTag !== null && elTag !== undefined) {
    const expectedRootTags = rootTagsFromTagShapeKey(entry.tagShapeKey);
    if (expectedRootTags && expectedRootTags.length > 0 && !expectedRootTags.includes(elTag)) {
      return false;
    }
  }
  if (entry.hostTagName || entry.hostTag) {
    const host = normalizeTag(entry.hostTagName || entry.hostTag);
    if (normalizeTag(elInfo.hostTagName || elInfo.tagName) !== host) return false;
  }
  if (entry.tagName !== undefined || entry.rootTagName !== undefined) {
    const expected = normalizeTag(entry.tagName !== undefined ? entry.tagName : entry.rootTagName);
    const actual = normalizeTag(elInfo.tagName) || (elShape.rootTags && elShape.rootTags.length === 1 ? elShape.rootTags[0] : null);
    if (actual !== expected) return false;
  }
  return true;
}

function matchComponentVariant(entries, elInfo, elShape, context, requestedTemplateSourceId, requestedVariant) {
  let candidates = stableEntryOrder(entries);
  if (requestedTemplateSourceId !== undefined && requestedTemplateSourceId !== null) {
    const requestedSource = String(requestedTemplateSourceId);
    candidates = candidates.slice().sort((a, b) => {
      const as = a.templateSourceId !== undefined && a.templateSourceId !== null && String(a.templateSourceId) === requestedSource ? 0 : 1;
      const bs = b.templateSourceId !== undefined && b.templateSourceId !== null && String(b.templateSourceId) === requestedSource ? 0 : 1;
      return as - bs;
    });
  }

  for (const entry of candidates) {
    if (!tagShapeCompatibleForVariant(entry, elInfo, elShape)) continue;

    const entryBaseKey = baseKeyOfEntry(entry);
    const isPureStateDiff = entryBaseKey !== null
      && elShape.baseComponentShapeKey === entryBaseKey
      && elShape.componentShapeKey !== entry.componentShapeKey;

    if (isPureStateDiff) {
      const candidateVariant = resolveDefaultVariant(entry, requestedVariant);
      const hasExplicitVariant = requestedVariant !== undefined && requestedVariant !== null;
      if (entry.allowedVariants !== undefined && entry.allowedVariants !== null) {
        if (!isAllowedByList(entry.allowedVariants, candidateVariant)) {
          const stateClasses = collectStateClasses(elInfo);
          const allowedByState = stateClasses.length > 0 && stateClasses.every((cls) => isAllowedByList(entry.allowedVariants, cls));
          const allowedByWildcard = Array.isArray(entry.allowedVariants) && entry.allowedVariants.includes('*');
          if (!allowedByState && !allowedByWildcard) continue;
        }
      } else if (hasExplicitVariant && Array.isArray(entry.variantKeys) && entry.variantKeys.length > 0 && !entry.variantKeys.includes(requestedVariant)) {
        continue;
      }
      return { entry, variantKey: candidateVariant };
    }

    if (requestedVariant !== undefined && requestedVariant !== null) {
      if (elShape.componentShapeKey === entry.componentShapeKey && isAllowedByList(entry.allowedVariants, requestedVariant) && entry.allowedVariants !== undefined) {
        return { entry, variantKey: requestedVariant };
      }
    }

    const variantShapes = collectVariantShapes(entry);
    for (const vs of variantShapes) {
      if (vs.componentShapeKey !== elShape.componentShapeKey) continue;
      if (requestedVariant !== undefined && requestedVariant !== null && vs.variantKey !== requestedVariant) continue;
      if (!isAllowedByList(entry.allowedVariants, vs.variantKey)) continue;
      return { entry, variantKey: vs.variantKey };
    }
  }

  return null;
}

function parseTargetTagFromKey(targetKey) {
  if (typeof targetKey !== 'string') return undefined;
  const head = targetKey.split('@')[0];
  const m = head.match(/^([a-zA-Z][a-zA-Z0-9_-]*)/);
  return m ? m[1].toLowerCase() : undefined;
}

function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}

export function createTemplateSelector(options = {}) {
  const rawEntries = Array.isArray(options && options.registryEntries) ? options.registryEntries.slice() : [];
  const entries = rawEntries
    .filter((e) => e && typeof e === 'object')
    .map((e) => cloneRegistryValue(e));
  const byComponentShapeKey = new Map();
  const byVariantShapeKey = new Map();
  const byBaseShapeKey = new Map();
  const byTemplateSourceId = new Map();

  for (const entry of entries) {
    if (entry.componentShapeKey) {
      const key = entry.componentShapeKey;
      if (!byComponentShapeKey.has(key)) byComponentShapeKey.set(key, []);
      byComponentShapeKey.get(key).push(entry);
    }
    for (const vs of collectVariantShapes(entry)) {
      if (!byVariantShapeKey.has(vs.componentShapeKey)) byVariantShapeKey.set(vs.componentShapeKey, []);
      const list = byVariantShapeKey.get(vs.componentShapeKey);
      if (!list.includes(entry)) list.push(entry);
    }
    const baseKey = baseKeyOfEntry(entry);
    if (baseKey) {
      if (!byBaseShapeKey.has(baseKey)) byBaseShapeKey.set(baseKey, []);
      byBaseShapeKey.get(baseKey).push(entry);
    }
    if (entry.templateSourceId !== undefined && entry.templateSourceId !== null) {
      const id = String(entry.templateSourceId);
      if (!byTemplateSourceId.has(id)) byTemplateSourceId.set(id, []);
      byTemplateSourceId.get(id).push(entry);
    }
  }

  function finishMatch(entry, matchTier, variantKey, elInfo, context) {
    const base = {
      matched: true,
      tier: 2,
      matchTier,
      template: entry,
      templateId: entry.templateId !== undefined ? entry.templateId : null,
      templateSourceId: entry.templateSourceId !== undefined ? entry.templateSourceId : null,
      componentShapeKey: entry.componentShapeKey !== undefined ? entry.componentShapeKey : null,
      tagShapeKey: entry.tagShapeKey !== undefined ? entry.tagShapeKey : null,
      variantKey: variantKey !== undefined ? variantKey : null,
    };
    if (isTextTarget(elInfo, context)) {
      if (checkL1Admission(entry, elInfo, context)) {
        return { ...base, tier: 1 };
      }
      return {
        matched: true,
        tier: 2,
        downgradeReason: 'l1-not-admitted',
        matchTier,
        template: entry,
        templateId: base.templateId,
        templateSourceId: base.templateSourceId,
        variantKey: base.variantKey,
      };
    }
    return base;
  }

  function unmatchedResult() {
    return { matched: false, tier: 3, fallbackReason: 'no-template-match' };
  }

  function matchElement(elInfo, opts = {}) {
    if (!elInfo || typeof elInfo !== 'object') return unmatchedResult();
    const context = {
      ...(opts && opts.context && typeof opts.context === 'object' ? opts.context : {}),
      ...(opts && typeof opts === 'object' ? Object.fromEntries(Object.entries(opts).filter(([k]) => k !== 'context')) : {}),
    };

    const elShape = buildElShape(elInfo, context);
    if (!elShape) return unmatchedResult();
    if (elShape.elementCount === 0 && !elShape.hostOnly) return unmatchedResult();

    const requestedTemplateSourceId = context.templateSourceId !== undefined && context.templateSourceId !== null
      ? context.templateSourceId
      : (elInfo.templateSourceId !== undefined && elInfo.templateSourceId !== null ? elInfo.templateSourceId : elInfo.sourceTemplateId);
    const requestedTemplateSourceStr = requestedTemplateSourceId !== undefined && requestedTemplateSourceId !== null
      ? String(requestedTemplateSourceId)
      : null;
    const requestedVariant = context.variantKey !== undefined ? context.variantKey
      : (elInfo.variantKey !== undefined ? elInfo.variantKey : elInfo.variant);

    const exactCandidates = preferContextCandidates(
      (byComponentShapeKey.get(elShape.componentShapeKey) || []).filter(
        (entry) => isTagConsistent(entry, elInfo, elShape) && variantMatchesEntry(entry, requestedVariant),
      ),
      requestedTemplateSourceStr,
      requestedVariant,
    );
    if (exactCandidates.length > 0) {
      let entry = exactCandidates[0];
      if (isTextTarget(elInfo, context)) {
        const admitted = exactCandidates.find((candidate) => checkL1Admission(candidate, elInfo, context));
        if (admitted) entry = admitted;
      }
      return finishMatch(entry, 'exactComponent', resolveDefaultVariant(entry, requestedVariant), elInfo, context);
    }

    if (requestedTemplateSourceStr !== null) {
      const templateCandidates = stableEntryOrder(byTemplateSourceId.get(requestedTemplateSourceStr) || []);
      for (const entry of templateCandidates) {
        if (!isTagConsistent(entry, elInfo, elShape, true)) continue;
        if (typeof elInfo.componentShapeKey === 'string' && elInfo.componentShapeKey && entry.componentShapeKey && elInfo.componentShapeKey !== entry.componentShapeKey) {
          continue;
        }
        const vMatch = exactTemplateVariant(entry, requestedVariant);
        if (!vMatch.ok) continue;
        return finishMatch(entry, 'exactTemplate', vMatch.variantKey, elInfo, context);
      }
    }

    const variantCandidates = dedupeCandidates([
      byComponentShapeKey.get(elShape.componentShapeKey),
      byVariantShapeKey.get(elShape.componentShapeKey),
      byBaseShapeKey.get(elShape.baseComponentShapeKey),
      requestedTemplateSourceStr !== null ? byTemplateSourceId.get(requestedTemplateSourceStr) : null,
    ]);
    const variantHit = matchComponentVariant(variantCandidates, elInfo, elShape, context, requestedTemplateSourceStr, requestedVariant);
    if (variantHit) {
      return finishMatch(variantHit.entry, 'componentVariant', variantHit.variantKey, elInfo, context);
    }

    return unmatchedResult();
  }

  function batchMatchSnapshot(snapshotNodes, options = {}) {
    const opts = options || {};
    let records = [];
    let markupBySeq = null;

    const pickMarkup = (obj) => {
      if (!obj || !Array.isArray(obj.markupSamples)) return;
      markupBySeq = new Map();
      for (const m of obj.markupSamples) {
        if (m && m.seq !== undefined) markupBySeq.set(m.seq, m);
      }
    };

    if (Array.isArray(snapshotNodes)) {
      records = snapshotNodes;
    } else if (snapshotNodes && typeof snapshotNodes === 'object') {
      if (Array.isArray(snapshotNodes.recordAttribution)) {
        records = snapshotNodes.recordAttribution;
      } else if (snapshotNodes.attribution && Array.isArray(snapshotNodes.attribution.recordAttribution)) {
        records = snapshotNodes.attribution.recordAttribution;
        pickMarkup(snapshotNodes.runtimeCapture);
      } else if (Array.isArray(snapshotNodes.markupSamples)) {
        records = snapshotNodes.markupSamples;
      } else if (Array.isArray(snapshotNodes.records)) {
        records = snapshotNodes.records;
      } else if (Array.isArray(snapshotNodes.nodes)) {
        records = snapshotNodes.nodes;
      }
    }

    if (opts.markupSamples && Array.isArray(opts.markupSamples)) {
      markupBySeq = new Map();
      for (const m of opts.markupSamples) {
        if (m && m.seq !== undefined) markupBySeq.set(m.seq, m);
      }
    }

    const matchTierCounts = { exactComponent: 0, exactTemplate: 0, componentVariant: 0, unmatched: 0 };
    const tierCounts = { 1: 0, 2: 0, 3: 0 };
    const results = [];
    let matchedWrites = 0;
    let unparseableWrites = 0;
    let parsedElementNodes = 0;
    let componentMatchedNodes = 0;

    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i];
      let elInfo = null;
      let elementCount = 0;
      let isUnparseable = false;

      if (rec && typeof rec === 'object') {
        const markupRec = markupBySeq && rec.seq !== undefined ? markupBySeq.get(rec.seq) : null;
        if (rec.status === 'unparseable') isUnparseable = true;

        if (typeof rec.text === 'string') {
          const target = rec.target && typeof rec.target === 'object' ? rec.target : {};
          const targetTag = target.tag || parseTargetTagFromKey(target.key) || parseTargetTagFromKey(rec.targetKey);
          elInfo = {
            html: rec.text,
            hostTagName: targetTag,
            className: target.class !== undefined ? target.class : undefined,
            innerHTMLKind: rec.kind,
          };
          if (rec.text.trim() === '') isUnparseable = true;
        } else if (rec.componentShapeKey) {
          const targetTag = parseTargetTagFromKey(rec.targetKey) || parseTargetTagFromKey(rec.target && rec.target.key);
          elInfo = {
            componentShapeKey: rec.componentShapeKey,
            tagShapeKey: rec.tagShapeKey,
            elementCount: rec.elementCount,
            hostTagName: targetTag,
          };
          if (markupRec && typeof markupRec.text === 'string') {
            elInfo.html = markupRec.text;
          }
          elementCount = typeof rec.elementCount === 'number' ? rec.elementCount : 0;
        } else if (rec.tagName || rec.tag) {
          elInfo = rec;
        } else {
          isUnparseable = true;
          elInfo = { tagName: '' };
        }
      } else {
        isUnparseable = true;
        elInfo = {};
      }

      const res = matchElement(elInfo, { context: opts.context });
      if (elInfo.html !== undefined && typeof elInfo.html === 'string') {
        elementCount = elShapeElementCount(elInfo.html);
        if (elementCount === 0) isUnparseable = true;
      }

      if (isUnparseable) unparseableWrites += 1;
      if (!isUnparseable) parsedElementNodes += elementCount;

      if (res.matched) {
        matchedWrites += 1;
        componentMatchedNodes += elementCount;
        if (res.matchTier && Object.prototype.hasOwnProperty.call(matchTierCounts, res.matchTier)) {
          matchTierCounts[res.matchTier] += 1;
        }
        tierCounts[res.tier] = (tierCounts[res.tier] || 0) + 1;
      } else {
        matchTierCounts.unmatched += 1;
        tierCounts[3] = (tierCounts[3] || 0) + 1;
      }

      if (opts.includeRecords !== false) {
        results.push({
          index: i,
          seq: rec && rec.seq !== undefined ? rec.seq : null,
          m0bTier: rec && rec.tier !== undefined ? rec.tier : null,
          matched: Boolean(res.matched),
          matchTier: res.matchTier || null,
          tier: res.tier,
          fallbackReason: res.fallbackReason || null,
          downgradeReason: res.downgradeReason || null,
          templateId: res.templateId !== undefined ? res.templateId : null,
          templateSourceId: res.templateSourceId || null,
          variantKey: res.variantKey !== undefined ? res.variantKey : null,
        });
      }
    }

    const total = records.length;
    const parsedWrites = Math.max(0, total - unparseableWrites);
    return {
      totalWrites: total,
      capturedMarkupWrites: total,
      matchedWrites,
      unmatchedWrites: total - matchedWrites,
      unparseableWrites,
      parseableWrites: parsedWrites,
      parsedElementNodes,
      componentMatchedNodes,
      componentMatchedWriteShare: round6(total > 0 ? matchedWrites / total : 0),
      componentMatchedParseableWriteShare: round6(parsedWrites > 0 ? matchedWrites / parsedWrites : 0),
      componentMatchedNodeShare: round6(parsedElementNodes > 0 ? componentMatchedNodes / parsedElementNodes : 0),
      matchTierCounts,
      tierCounts,
      distribution: { ...matchTierCounts },
      records: results,
    };
  }

  return {
    matchElement,
    batchMatchSnapshot,
    entries: Object.freeze(entries.slice()),
    size: entries.length,
  };
}

function elShapeElementCount(html) {
  try {
    return computeShapeKeys(html).elementCount;
  } catch {
    return 0;
  }
}
