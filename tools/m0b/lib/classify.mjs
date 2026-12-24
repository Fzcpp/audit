export const TIER_RULES_VERSION = 'm0b-tier-estimate/1';

export const TIER_RULES = Object.freeze([
  {
    id: 'markup-template-rebuild',
    tier: 'L2',
    reason: 'templateComponentRebuild',
    appliesTo: 'innerHTML / insertAdjacentHTML whose runtime markup matches an M0a component template exactly',
    note: 'whole-subtree replacement is a structural reconcile of a component; not an L1 field write',
  },
  {
    id: 'markup-template-expansion',
    tier: 'L2',
    reason: 'templateFragmentExpansion',
    appliesTo: 'innerHTML / insertAdjacentHTML matching an M0a component template when nested element children appear at an interpolation point',
    note: 'requires local reconcile of ListSlot/FragmentSlot child instances',
  },
  {
    id: 'markup-clear-container',
    tier: 'L2',
    reason: 'markupClearContainer',
    appliesTo: 'innerHTML set to an empty / whitespace string',
    note: 'container clear removes child nodes and needs local structure reconciliation',
  },
  {
    id: 'markup-text-only',
    tier: 'L2',
    reason: 'markupTextOnlyReplace',
    appliesTo: 'innerHTML whose value contains no HTML element tags',
    note: 'replaces container content with a text node; local structure update',
  },
  {
    id: 'markup-unsupported-feature',
    tier: 'L3',
    reason: 'markupUnsupportedFeature',
    appliesTo: 'innerHTML / insertAdjacentHTML containing svg, table, style, script or canvas markup',
    note: 'IR whitelist excludes these mechanisms; subtree falls back to the original v2 pipeline',
  },
  {
    id: 'markup-component-shape-unmatched',
    tier: 'L3',
    reason: 'templateComponentShapeUnmatched',
    appliesTo: 'innerHTML / insertAdjacentHTML matching only an M0a tagShapeKey group (exact or expanded), not a componentShapeKey group',
    note: 'component shape (static classes/topology) is not covered by an M0a component template group',
  },
  {
    id: 'markup-not-covered',
    tier: 'L3',
    reason: 'templateNotCovered',
    appliesTo: 'innerHTML / insertAdjacentHTML with no match in the M0a game template index',
    note: 'bridge cannot prove a component template; conservative fallback to the original v2 pipeline',
  },
  {
    id: 'markup-unavailable',
    tier: 'L3',
    reason: 'markupUnavailable',
    appliesTo: 'innerHTML / insertAdjacentHTML whose captured text was truncated, budget-omitted, invalid or failed to parse',
    note: 'coverage cannot be proven from the retained capture; conservative fallback',
  },
  {
    id: 'markup-not-retained',
    tier: 'L3',
    reason: 'markupWriteNotRetainedInRing',
    appliesTo: 'wrapped markup call counts not represented by retained probe ring records',
    note: 'ring overflow or dropped records; counted from wrapper counters so tier totals stay conserved',
  },
  {
    id: 'text-leaf-slot',
    tier: 'L1',
    reason: 'directTextSlotLeaf',
    appliesTo: 'textContent writes on leaf elements with an id, class, or identified parent (slot-like text target)',
    note: 'text slot field patch; fixed-width/static-content admission must still be verified in M1',
  },
  {
    id: 'text-bare-leaf',
    tier: 'L2',
    reason: 'textTargetBareLeaf',
    appliesTo: 'textContent writes on leaf elements with no id/class/parent-id discriminator',
    note: 'target slot identity is not isolated enough for an L1 estimate',
  },
  {
    id: 'text-container',
    tier: 'L2',
    reason: 'textContentContainerReplace',
    appliesTo: 'textContent writes on elements that have element children',
    note: 'replaces a subtree and requires local structure reconcile',
  },
  {
    id: 'text-unclassified',
    tier: 'L2',
    reason: 'textTargetUnclassified',
    appliesTo: 'textContent writes with missing leaf metadata or overflowed target bucket',
    note: 'conservative local update bucket',
  },
  {
    id: 'custom-property-slot',
    tier: 'L1',
    reason: 'customPropertySlotPatch',
    appliesTo: 'style.setProperty on CSS custom properties (--*) such as --p / --rarity',
    note: 'ProgressSlot/StyleSlot variable field patch; same-value writes still counted with changed flag',
  },
  {
    id: 'opacity-visibility-style',
    tier: 'L1',
    reason: 'opacityVisibilityStylePatch',
    appliesTo: 'style.setProperty("opacity" | "visibility", ...)',
    note: 'visibility/opacity slot field patch',
  },
  {
    id: 'standard-style-recalc',
    tier: 'L2',
    reason: 'standardStylePropertyRecalc',
    appliesTo: 'style.setProperty on other CSS properties',
    note: 'style cascade/field recalculation local to the component',
  },
  {
    id: 'class-root-state',
    tier: 'L2',
    reason: 'rootStateClassToggle',
    appliesTo: 'classList add/remove/toggle/replace on html or body',
    note: 'root state class bits; local variant/state patch via rootStateMask',
  },
  {
    id: 'class-state-patch',
    tier: 'L2',
    reason: 'classStatePatch',
    appliesTo: 'classList add/remove/toggle/replace on non-root elements',
    note: 'discrete class state change may fan out to style/layout dependencies; local cascade or statePatch',
  },
  {
    id: 'classlist-untracked',
    tier: 'L2',
    reason: 'classListUntracked',
    appliesTo: 'classList calls not represented by target aggregate buckets',
    note: 'conservative local update bucket',
  },
  {
    id: 'attr-visibility',
    tier: 'L1',
    reason: 'visibilityAttributeToggle',
    appliesTo: 'setAttribute/removeAttribute for the hidden attribute',
    note: 'visibility state field patch',
  },
  {
    id: 'attr-state-patch',
    tier: 'L2',
    reason: 'attributeStatePatch',
    appliesTo: 'setAttribute/removeAttribute on aria-* / data-* attributes',
    note: 'attribute slot/state patch with DOM readback; local reverse-index update',
  },
  {
    id: 'attr-recalc',
    tier: 'L2',
    reason: 'attributeRecalc',
    appliesTo: 'setAttribute/removeAttribute on other attributes (class/style/title/src/disabled/...)',
    note: 'attribute-dependent style or resource recalculation local to the component',
  },
  {
    id: 'attr-untracked',
    tier: 'L2',
    reason: 'attributeUntracked',
    appliesTo: 'attribute calls not represented by attribute aggregate buckets',
    note: 'conservative local update bucket',
  },
  {
    id: 'dom-create-element',
    tier: 'L2',
    reason: 'domElementAllocation',
    appliesTo: 'document.createElement / createElementNS calls',
    note: 'dynamic element allocation requires bridge node creation/keyed reconcile; not covered by innerHTML template coverage',
  },
  {
    id: 'dom-structure-mutation',
    tier: 'L2',
    reason: 'structureMutation',
    appliesTo: 'appendChild / insertBefore / removeChild / replaceChildren calls',
    note: 'local subtree mount/unmount/order update; complexity O(changed structure)',
  },
]);

const RULES_BY_ID = new Map(TIER_RULES.map((r) => [r.id, r]));

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function roundTo(n, digits) {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

export function tierRatio(numerator, denominator) {
  const n = Number(numerator);
  const d = Number(denominator);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d <= 0) return 0;
  return roundTo(n / d, 6);
}

function asCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.trunc(n);
}

function emptyBucket() {
  return { calls: 0, changed: 0 };
}

function addCounts(bucket, calls, changed) {
  bucket.calls += calls;
  bucket.changed += changed;
}

function classifyMarkupRecord(rec) {
  if (!rec || rec.status === 'unparseable') {
    const reason = rec && rec.reason;
    if (reason === 'emptyClear') return { tier: 'L2', ruleId: 'markup-clear-container', reason: 'markupClearContainer' };
    if (reason === 'textOnly') return { tier: 'L2', ruleId: 'markup-text-only', reason: 'markupTextOnlyReplace' };
    return { tier: 'L3', ruleId: 'markup-unavailable', reason: 'markupUnavailable' };
  }
  if (Array.isArray(rec.unsupportedTags) && rec.unsupportedTags.length > 0) {
    return { tier: 'L3', ruleId: 'markup-unsupported-feature', reason: 'markupUnsupportedFeature' };
  }
  if (rec.tier === 'exactComponent') return { tier: 'L2', ruleId: 'markup-template-rebuild', reason: 'templateComponentRebuild' };
  if (rec.tier === 'componentExtension') return { tier: 'L2', ruleId: 'markup-template-expansion', reason: 'templateFragmentExpansion' };
  if (rec.tier === 'exactTag' || rec.tier === 'tagExtension') {
    return { tier: 'L3', ruleId: 'markup-component-shape-unmatched', reason: 'templateComponentShapeUnmatched' };
  }
  return { tier: 'L3', ruleId: 'markup-not-covered', reason: 'templateNotCovered' };
}

function classifyTextTarget(key, entry) {
  const leaf = entry && entry.leaf;
  if (!entry || leaf === undefined) {
    return { tier: 'L2', ruleId: 'text-unclassified', reason: 'textTargetUnclassified' };
  }
  if (leaf === false) {
    return { tier: 'L2', ruleId: 'text-container', reason: 'textContentContainerReplace' };
  }
  const k = String(key || '');
  const hasDiscriminator = k.includes('#') || k.includes('.') || k.includes('@');
  if (hasDiscriminator) return { tier: 'L1', ruleId: 'text-leaf-slot', reason: 'directTextSlotLeaf' };
  return { tier: 'L2', ruleId: 'text-bare-leaf', reason: 'textTargetBareLeaf' };
}

function classifyStyleProp(prop) {
  const p = String(prop || '');
  if (p.startsWith('--')) return { tier: 'L1', ruleId: 'custom-property-slot', reason: 'customPropertySlotPatch' };
  if (p === 'opacity' || p === 'visibility') return { tier: 'L1', ruleId: 'opacity-visibility-style', reason: 'opacityVisibilityStylePatch' };
  return { tier: 'L2', ruleId: 'standard-style-recalc', reason: 'standardStylePropertyRecalc' };
}

function classifyClassTarget(key) {
  const k = String(key || '');
  if (k === 'html' || k === 'body' || k.startsWith('html.') || k.startsWith('body.')) {
    return { tier: 'L2', ruleId: 'class-root-state', reason: 'rootStateClassToggle' };
  }
  return { tier: 'L2', ruleId: 'class-state-patch', reason: 'classStatePatch' };
}

function classifyAttrName(attr, isRemove) {
  const a = String(attr || '').toLowerCase();
  if (a === 'hidden') return { tier: 'L1', ruleId: 'attr-visibility', reason: 'visibilityAttributeToggle' };
  if (a.startsWith('aria-') || a.startsWith('data-')) {
    return { tier: 'L2', ruleId: 'attr-state-patch', reason: 'attributeStatePatch' };
  }
  return { tier: 'L2', ruleId: 'attr-recalc', reason: 'attributeRecalc' };
}

export function classifyRuntime(input) {
  const snapshot = input && input.snapshot && typeof input.snapshot === 'object' ? input.snapshot : {};
  const attribution = input && input.attribution && typeof input.attribution === 'object' ? input.attribution : null;
  const gameId = input && input.gameId ? input.gameId : null;

  const tiers = {
    L1: { calls: 0, changed: 0, byReason: {}, byKind: {} },
    L2: { calls: 0, changed: 0, byReason: {}, byKind: {} },
    L3: { calls: 0, changed: 0, byReason: {}, byKind: {} },
  };
  const unclassified = { calls: 0, changed: 0, byKind: {} };

  function add(tierName, ruleId, reason, kind, calls, changed) {
    const c = asCount(calls);
    const ch = Math.min(c, asCount(changed));
    if (c === 0 && ch === 0) return;
    const tier = tiers[tierName];
    tier.calls += c;
    tier.changed += ch;
    if (!tier.byReason[reason]) tier.byReason[reason] = { calls: 0, changed: 0, ruleId, kinds: {} };
    addCounts(tier.byReason[reason], c, ch);
    if (!tier.byReason[reason].kinds[kind]) tier.byReason[reason].kinds[kind] = emptyBucket();
    addCounts(tier.byReason[reason].kinds[kind], c, ch);
    if (!tier.byKind[kind]) tier.byKind[kind] = emptyBucket();
    addCounts(tier.byKind[kind], c, ch);
  }

  const counters = snapshot.counters && typeof snapshot.counters === 'object' ? snapshot.counters : {};
  const ctr = (group, field) => asCount(counters[group] && counters[group][field]);

  // Markup writes (innerHTML + insertAdjacentHTML) classified per retained record; missing ring records go to L3.
  const totalInnerCalls = ctr('innerHTML', 'calls');
  const totalInnerChanged = ctr('innerHTML', 'changed');
  const totalAdjacentCalls = ctr('insertAdjacentHTML', 'calls');
  const totalAdjacentChanged = ctr('insertAdjacentHTML', 'changed');
  const recordAttribution = attribution && Array.isArray(attribution.recordAttribution) ? attribution.recordAttribution : [];
  let innerRecords = 0;
  let adjacentRecords = 0;
  for (const rec of recordAttribution) {
    if (!rec || typeof rec !== 'object') continue;
    const kind = rec.kind === 'insertAdjacentHTML' ? 'insertAdjacentHTML' : 'innerHTML';
    if (kind === 'insertAdjacentHTML') adjacentRecords += 1;
    else innerRecords += 1;
    const cls = classifyMarkupRecord(rec);
    const calls = 1;
    const changed = rec.changed === false ? 0 : 1;
    add(cls.tier, cls.ruleId, cls.reason, kind, calls, changed);
  }
  if (innerRecords < totalInnerCalls) {
    const missing = totalInnerCalls - innerRecords;
    const missingChanged = Math.max(0, Math.min(missing, totalInnerChanged - countChanged(recordAttribution, 'innerHTML')));
    add('L3', 'markup-not-retained', 'markupWriteNotRetainedInRing', 'innerHTML', missing, missingChanged);
  }
  if (adjacentRecords < totalAdjacentCalls) {
    const missing = totalAdjacentCalls - adjacentRecords;
    const missingChanged = Math.max(0, Math.min(missing, totalAdjacentChanged - countChanged(recordAttribution, 'insertAdjacentHTML')));
    add('L3', 'markup-not-retained', 'markupWriteNotRetainedInRing', 'insertAdjacentHTML', missing, missingChanged);
  }

  // createElement / createElementNS
  for (const kind of ['createElement', 'createElementNS']) {
    const calls = ctr(kind, 'calls');
    add('L2', 'dom-create-element', 'domElementAllocation', kind, calls, calls);
  }

  // Structure mutations
  for (const kind of ['appendChild', 'insertBefore', 'removeChild', 'replaceChildren']) {
    const calls = ctr(kind, 'calls');
    const changed = ctr(kind, 'changed');
    add('L2', 'dom-structure-mutation', 'structureMutation', kind, calls, changed);
  }

  // textContent aggregate by target
  const tc = snapshot.textContent && typeof snapshot.textContent === 'object' ? snapshot.textContent : {};
  const tcTotal = asCount(tc.calls);
  const tcChangedTotal = asCount(tc.changed);
  const tcByTarget = tc.byTarget && typeof tc.byTarget === 'object' ? tc.byTarget : {};
  let tcSeen = 0;
  let tcChangedSeen = 0;
  for (const key of Object.keys(tcByTarget).sort(codeUnitCompare)) {
    const entry = tcByTarget[key];
    if (!entry || typeof entry !== 'object') continue;
    const calls = asCount(entry.calls);
    const changed = asCount(entry.changed);
    tcSeen += calls;
    tcChangedSeen += changed;
    const cls = key === '__other__'
      ? { tier: 'L2', ruleId: 'text-unclassified', reason: 'textTargetUnclassified' }
      : classifyTextTarget(key, entry);
    add(cls.tier, cls.ruleId, cls.reason, 'textContent', calls, changed);
  }
  if (tcSeen < tcTotal) {
    const missing = tcTotal - tcSeen;
    add('L2', 'text-unclassified', 'textTargetUnclassified', 'textContent', missing, Math.max(0, tcChangedTotal - tcChangedSeen));
  }

  // classList aggregate per method and target
  const cl = snapshot.classList && typeof snapshot.classList === 'object' ? snapshot.classList : {};
  for (const method of ['add', 'remove', 'toggle', 'replace']) {
    const stats = cl[method] && typeof cl[method] === 'object' ? cl[method] : {};
    const totalCalls = asCount(stats.calls);
    const totalChanged = asCount(stats.changed);
    const byTarget = stats.byTarget && typeof stats.byTarget === 'object' ? stats.byTarget : {};
    let seen = 0;
    let seenChanged = 0;
    for (const key of Object.keys(byTarget).sort(codeUnitCompare)) {
      const entry = byTarget[key];
      if (!entry || typeof entry !== 'object') continue;
      const calls = asCount(entry.calls);
      const changed = asCount(entry.changed);
      seen += calls;
      seenChanged += changed;
      const cls = classifyClassTarget(key);
      add(cls.tier, cls.ruleId, cls.reason, 'classList.' + method, calls, changed);
    }
    if (seen < totalCalls) {
      add('L2', 'classlist-untracked', 'classListUntracked', 'classList.' + method, totalCalls - seen, Math.max(0, totalChanged - seenChanged));
    }
  }

  // style.setProperty aggregate by property
  const st = snapshot.styleSetProperty && typeof snapshot.styleSetProperty === 'object' ? snapshot.styleSetProperty : {};
  const stTotal = asCount(st.calls);
  const stChangedTotal = asCount(st.changed);
  const stByProp = st.byProp && typeof st.byProp === 'object' ? st.byProp : {};
  let stSeen = 0;
  let stChangedSeen = 0;
  for (const prop of Object.keys(stByProp).sort(codeUnitCompare)) {
    const entry = stByProp[prop];
    if (!entry || typeof entry !== 'object') continue;
    const calls = asCount(entry.calls);
    const changed = asCount(entry.changed);
    stSeen += calls;
    stChangedSeen += changed;
    const cls = classifyStyleProp(prop);
    add(cls.tier, cls.ruleId, cls.reason, 'style.setProperty', calls, changed);
  }
  if (stSeen < stTotal) {
    add('L2', 'standard-style-recalc', 'standardStylePropertyRecalc', 'style.setProperty', stTotal - stSeen, Math.max(0, stChangedTotal - stChangedSeen));
  }

  // setAttribute / removeAttribute aggregate by attribute name
  for (const groupName of ['setAttribute', 'removeAttribute']) {
    const group = snapshot[groupName] && typeof snapshot[groupName] === 'object' ? snapshot[groupName] : {};
    const totalCalls = asCount(group.calls);
    const totalChanged = asCount(group.changed);
    const byAttr = group.byAttr && typeof group.byAttr === 'object' ? group.byAttr : {};
    let seen = 0;
    let seenChanged = 0;
    for (const attr of Object.keys(byAttr).sort(codeUnitCompare)) {
      const entry = byAttr[attr];
      if (!entry || typeof entry !== 'object') continue;
      const calls = asCount(entry.calls);
      const changed = asCount(entry.changed);
      seen += calls;
      seenChanged += changed;
      const cls = classifyAttrName(attr, groupName === 'removeAttribute');
      add(cls.tier, cls.ruleId, cls.reason, groupName, calls, changed);
    }
    if (seen < totalCalls) {
      add('L2', 'attr-untracked', 'attributeUntracked', groupName, totalCalls - seen, Math.max(0, totalChanged - seenChanged));
    }
  }

  const wrappedCalls = totalInnerCalls + totalAdjacentCalls
    + ctr('createElement', 'calls') + ctr('createElementNS', 'calls')
    + ctr('appendChild', 'calls') + ctr('insertBefore', 'calls') + ctr('removeChild', 'calls') + ctr('replaceChildren', 'calls')
    + tcTotal + stTotal
    + ['add', 'remove', 'toggle', 'replace'].reduce((s, m) => s + asCount(cl[m] && cl[m].calls), 0)
    + asCount(snapshot.setAttribute && snapshot.setAttribute.calls)
    + asCount(snapshot.removeAttribute && snapshot.removeAttribute.calls);
  const classifiedCalls = tiers.L1.calls + tiers.L2.calls + tiers.L3.calls + unclassified.calls;
  const wrappedChanged = totalInnerChanged + totalAdjacentChanged
    + ctr('createElement', 'calls') + ctr('createElementNS', 'calls')
    + ctr('appendChild', 'changed') + ctr('insertBefore', 'changed') + ctr('removeChild', 'changed') + ctr('replaceChildren', 'changed')
    + tcChangedTotal + stChangedTotal
    + ['add', 'remove', 'toggle', 'replace'].reduce((s, m) => s + asCount(cl[m] && cl[m].changed), 0)
    + asCount(snapshot.setAttribute && snapshot.setAttribute.changed)
    + asCount(snapshot.removeAttribute && snapshot.removeAttribute.changed);
  const classifiedChanged = tiers.L1.changed + tiers.L2.changed + tiers.L3.changed + unclassified.changed;

  const tiersOut = {};
  for (const tierName of ['L1', 'L2', 'L3']) {
    const t = tiers[tierName];
    const byReason = {};
    for (const reason of Object.keys(t.byReason).sort(codeUnitCompare)) {
      const r = t.byReason[reason];
      byReason[reason] = {
        calls: r.calls,
        changed: r.changed,
        ruleId: r.ruleId,
        kinds: Object.fromEntries(Object.keys(r.kinds).sort(codeUnitCompare).map((k) => [k, { ...r.kinds[k] }])),
      };
    }
    const byKind = {};
    for (const kind of Object.keys(t.byKind).sort(codeUnitCompare)) byKind[kind] = { ...t.byKind[kind] };
    tiersOut[tierName] = {
      calls: t.calls,
      changed: t.changed,
      shareOfCalls: tierRatio(t.calls, wrappedCalls),
      shareOfChanged: tierRatio(t.changed, wrappedChanged),
      byReason,
      byKind,
    };
  }

  const mutations = snapshot.mutations && typeof snapshot.mutations === 'object' ? snapshot.mutations : {};
  const attributeNames = mutations.attributeNames && typeof mutations.attributeNames === 'object' ? mutations.attributeNames : {};
  let dataAttrMutations = 0;
  for (const name of Object.keys(attributeNames)) {
    if (name.startsWith('data-')) dataAttrMutations += asCount(attributeNames[name]);
  }
  const observerAddendum = {
    source: 'MutationObserver(subtree, childList, characterData, attributes)',
    hiddenAttributeMutations: asCount(attributeNames.hidden),
    classAttributeMutations: asCount(attributeNames.class),
    styleAttributeMutations: asCount(attributeNames.style),
    dataAttributeMutations: dataAttrMutations,
    allAttributeMutations: asCount(mutations.attrMutations),
    addedNodes: asCount(mutations.addedNodes),
    removedNodes: asCount(mutations.removedNodes),
    addedElements: asCount(mutations.addedElements),
    removedElements: asCount(mutations.removedElements),
    addedTexts: asCount(mutations.addedTexts),
    removedTexts: asCount(mutations.removedTexts),
    charDataMutations: asCount(mutations.charDataMutations),
    note: 'el.hidden / el.style.* property assignments bypass setAttribute/setProperty wrappers; they are visible here as attribute mutations and are not folded into per-call tier totals',
  };

  const conservation = {
    wrappedCalls,
    classifiedCalls,
    callsConserved: wrappedCalls === classifiedCalls,
    wrappedChanged,
    classifiedChanged,
    changedConserved: wrappedChanged === classifiedChanged,
    tierCallsSum: tiers.L1.calls + tiers.L2.calls + tiers.L3.calls,
  };

  return {
    label: '【估算】',
    rulesVersion: TIER_RULES_VERSION,
    gameId,
    scopeNote: 'Runtime tier classification is an engineering estimate derived from captured calls and M0a template matching; it is not a measured IR/L1 execution result.',
    rules: TIER_RULES.map((r) => ({ ...r })),
    totals: {
      wrappedCalls,
      wrappedChanged,
      classifiedCalls,
      classifiedChanged,
      l1Calls: tiers.L1.calls,
      l2Calls: tiers.L2.calls,
      l3Calls: tiers.L3.calls,
      l1Changed: tiers.L1.changed,
      l2Changed: tiers.L2.changed,
      l3Changed: tiers.L3.changed,
    },
    tiers: tiersOut,
    unclassified,
    observerAddendum,
    conservation,
  };
}

function countChanged(records, kind) {
  let n = 0;
  for (const rec of records) {
    if (!rec || rec.kind !== kind) continue;
    if (rec.changed !== false) n += 1;
  }
  return n;
}

export function recomputeTierSummary(report) {
  if (!report || typeof report !== 'object') throw new Error('recomputeTierSummary requires a report object');
  const snapshot = {
    counters: report.runtimeCapture && report.runtimeCapture.counters,
    textContent: report.runtimeCapture && report.runtimeCapture.textContent,
    classList: report.runtimeCapture && report.runtimeCapture.classList,
    styleSetProperty: report.runtimeCapture && report.runtimeCapture.styleSetProperty,
    setAttribute: report.runtimeCapture && report.runtimeCapture.setAttribute,
    removeAttribute: report.runtimeCapture && report.runtimeCapture.removeAttribute,
    mutations: report.runtimeCapture && report.runtimeCapture.mutations,
  };
  return classifyRuntime({
    gameId: report.game,
    snapshot,
    attribution: report.attribution,
  });
}

export function validateTierConservation(tierSummary) {
  const problems = [];
  if (!tierSummary || typeof tierSummary !== 'object') return ['tier summary missing'];
  const c = tierSummary.conservation || {};
  if (!c.callsConserved) problems.push(`calls not conserved: wrapped=${c.wrappedCalls} classified=${c.classifiedCalls}`);
  if (!c.changedConserved) problems.push(`changed not conserved: wrapped=${c.wrappedChanged} classified=${c.classifiedChanged}`);
  if (c.wrappedCalls !== c.tierCallsSum + (tierSummary.unclassified ? tierSummary.unclassified.calls : 0)) {
    problems.push('wrappedCalls != tier calls + unclassified calls');
  }
  for (const tierName of ['L1', 'L2', 'L3']) {
    const t = tierSummary.tiers && tierSummary.tiers[tierName];
    if (!t) {
      problems.push(`missing tier ${tierName}`);
      continue;
    }
    for (const field of ['calls', 'changed', 'shareOfCalls', 'shareOfChanged']) {
      if (!Number.isFinite(t[field])) problems.push(`non-finite ${tierName}.${field}`);
    }
  }
  return problems;
}
