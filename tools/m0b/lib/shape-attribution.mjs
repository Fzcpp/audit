import { analyzeSkeleton, staticClassesOf } from '../../m0/skeleton.mjs';

export const ATTRIBUTION_SCHEMA = 'm0b-shape-attribution/1';

export const MATCH_TIERS = Object.freeze([
  'exactComponent',
  'componentExtension',
  'exactTag',
  'tagExtension',
  'unmatched',
]);

export const UNPARSEABLE_REASONS = Object.freeze([
  'emptyClear',
  'textOnly',
  'truncated',
  'textOmitted',
  'parseError',
  'invalidTextType',
  'invalidRecord',
]);

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function roundTo(n, digits) {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

export function safeRatio(numerator, denominator) {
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

export function parseShapeSignature(signature) {
  const s = String(signature == null ? '' : signature);
  let i = 0;
  const n = s.length;
  function fail(message) {
    throw new Error(`invalid shape signature at ${i}: ${message}`);
  }
  function skipWs() {
    while (i < n && /\s/.test(s[i])) i += 1;
  }
  function readWord(stops) {
    const start = i;
    while (i < n && !stops.has(s[i])) i += 1;
    if (i === start) fail('expected token');
    return s.slice(start, i);
  }
  function parseNode() {
    skipWs();
    const tag = readWord(new Set(['.', '(', ',', ')', ' ']));
    const classes = [];
    while (i < n && s[i] === '.') {
      i += 1;
      classes.push(readWord(new Set(['.', '(', ',', ')', ' '])));
    }
    skipWs();
    if (s[i] !== '(') fail(`expected "(" after ${tag}`);
    i += 1;
    const children = [];
    skipWs();
    if (s[i] === ')') {
      i += 1;
      return { tag, classes, children };
    }
    for (;;) {
      children.push(parseNode());
      skipWs();
      if (s[i] === ',') {
        i += 1;
        continue;
      }
      if (s[i] === ')') {
        i += 1;
        break;
      }
      fail('expected "," or ")"');
    }
    return { tag, classes, children };
  }
  const root = parseNode();
  skipWs();
  if (i !== n) fail('trailing characters');
  if (root.tag !== 'root') fail('signature must start with root(...)');
  return root;
}

export function serializeShapeTree(node) {
  if (!node) return '';
  const classes = node.classes && node.classes.length ? `.${node.classes.join('.')}` : '';
  const children = (node.children || []).map(serializeShapeTree).join(',');
  return `${node.tag}${classes}(${children})`;
}

export function serializeTagTree(node) {
  if (!node) return '';
  const children = (node.children || []).map(serializeTagTree).join(',');
  return `${node.tag}(${children})`;
}

function skeletonNodeToShape(node) {
  const children = [];
  for (const child of node.children || []) {
    if (child.tag === '#text') continue;
    children.push(skeletonNodeToShape(child));
  }
  return { tag: node.tag, classes: staticClassesOf(node), children };
}

export function shapeTreeOfSkeleton(skeleton) {
  const root = skeleton && skeleton.tree ? skeleton.tree : { children: [] };
  const children = [];
  for (const child of root.children || []) {
    if (child.tag === '#text') continue;
    children.push(skeletonNodeToShape(child));
  }
  return { tag: 'root', classes: [], children };
}

export function analyzeRuntimeMarkup(text) {
  const skeleton = analyzeSkeleton(String(text));
  const shapeTree = shapeTreeOfSkeleton(skeleton);
  return {
    elementCount: skeleton.elementCount,
    tagShapeKey: skeleton.tagShapeKey,
    tagShapeSignature: skeleton.tagShapeKey,
    componentShapeKey: skeleton.componentShapeKey,
    componentShapeSignature: skeleton.componentShapeSignature,
    shapeTree,
    hasHtmlTag: skeleton.hasHtmlTag,
  };
}

export function matchShapeTrees(runtimeTree, templateTree, options = {}) {
  const allowExpansion = options.allowExpansion !== false;
  const ignoreClasses = options.ignoreClasses === true;
  function combine(a, b) {
    return {
      expansions: a.expansions + b.expansions,
      expandedNodes: a.expandedNodes + b.expandedNodes,
      insertions: a.insertions + b.insertions,
    };
  }
  function matchNode(rt, tt, isRoot) {
    if (!rt || !tt) return null;
    if (rt.tag !== tt.tag) return null;
    if (!ignoreClasses) {
      if ((rt.classes || []).length !== (tt.classes || []).length) return null;
      for (let i = 0; i < tt.classes.length; i += 1) {
        if (rt.classes[i] !== tt.classes[i]) return null;
      }
    }
    if (tt.children.length === 0) {
      if (rt.children.length === 0) return { expansions: 0, expandedNodes: 0, insertions: 0 };
      if (isRoot || !allowExpansion) return null;
      return { expansions: rt.children.length, expandedNodes: 1, insertions: 0 };
    }
    function matchSequence(ri, ti) {
      if (ti === tt.children.length) {
        return { expansions: 0, expandedNodes: 0, insertions: rt.children.length - ri };
      }
      if (ri === rt.children.length) return null;
      const childMatch = matchNode(rt.children[ri], tt.children[ti], false);
      if (childMatch) {
        const rest = matchSequence(ri + 1, ti + 1);
        if (rest) return combine(childMatch, rest);
      }
      if (!allowExpansion) return null;
      const skipped = matchSequence(ri + 1, ti);
      if (skipped) return { expansions: skipped.expansions, expandedNodes: skipped.expandedNodes, insertions: skipped.insertions + 1 };
      return null;
    }
    return matchSequence(0, 0);
  }
  const result = matchNode(runtimeTree, templateTree, true);
  return result
    ? { matched: true, expansions: result.expansions, expandedNodes: result.expandedNodes, insertions: result.insertions }
    : { matched: false, expansions: 0, expandedNodes: 0, insertions: 0 };
}

function templateRecordFromM0a(t) {
  const componentShapeSignature = String(t.componentShapeSignature || 'root()');
  const tagShapeKey = String(t.tagShapeKey || 'root()');
  return {
    templateSourceId: String(t.templateSourceId || ''),
    componentShapeKey: String(t.componentShapeKey || ''),
    componentShapeSignature,
    tagShapeKey,
    skeletonElementCount: asCount(t.skeletonElementCount),
    estimatedInstances: Number.isFinite(Number(t.estimatedInstances)) ? Number(t.estimatedInstances) : 0,
    estimatedNodes: Number.isFinite(Number(t.estimatedNodes)) ? Number(t.estimatedNodes) : 0,
    occurrenceNodes: Number.isFinite(Number(t.occurrenceNodes)) ? Number(t.occurrenceNodes) : 0,
    lowerBoundNodes: Number.isFinite(Number(t.lowerBoundNodes)) ? Number(t.lowerBoundNodes) : 0,
    loopBoundEstimate: t.loopBoundEstimate === undefined ? null : t.loopBoundEstimate,
  };
}

function countShapeNodes(node, isRoot = false) {
  if (!node) return 0;
  let count = isRoot ? 0 : 1;
  for (const child of node.children || []) count += countShapeNodes(child, false);
  return count;
}

function groupTemplates(templates, keyField, signatureField) {
  const map = new Map();
  for (const tpl of templates) {
    const key = tpl[keyField];
    if (!key) continue;
    if (!map.has(key)) {
      map.set(key, {
        key,
        signature: tpl[signatureField],
        templateSourceIds: [],
        templates: [],
      });
    }
    const group = map.get(key);
    group.templateSourceIds.push(tpl.templateSourceId);
    group.templates.push(tpl);
  }
  return Array.from(map.values())
    .sort((a, b) => codeUnitCompare(a.key, b.key))
    .map((group) => {
      const uniqueIds = Array.from(new Set(group.templateSourceIds)).sort(codeUnitCompare);
      let tree;
      try {
        tree = parseShapeSignature(group.signature);
      } catch {
        tree = null;
      }
      return {
        ...group,
        templateSourceIds: uniqueIds,
        tree,
        nodeCount: tree ? countShapeNodes(tree, true) : 0,
        staticWeights: {
          estimatedNodes: group.templates.reduce((s, t) => s + t.estimatedNodes, 0),
          occurrenceNodes: group.templates.reduce((s, t) => s + t.occurrenceNodes, 0),
          lowerBoundNodes: group.templates.reduce((s, t) => s + t.lowerBoundNodes, 0),
        },
      };
    });
}

function pickBestExtensionMatch(matches) {
  return matches
    .slice()
    .sort((a, b) =>
      (b.group.nodeCount - a.group.nodeCount)
      || (a.insertions - b.insertions)
      || (a.expansions - b.expansions)
      || codeUnitCompare(a.group.templateSourceIds[0] || a.group.key, b.group.templateSourceIds[0] || b.group.key))[0];
}

export function buildM0aIndex(results, gameId) {
  const games = Array.isArray(results && results.games) ? results.games : [];
  const game = games.find((g) => g && g.id === gameId);
  if (!game) throw new Error(`m0a-results has no game entry for "${gameId}"`);
  const rawTemplates = Array.isArray(game.topTemplates) ? game.topTemplates : [];
  const templates = rawTemplates.map(templateRecordFromM0a).sort((a, b) => codeUnitCompare(a.templateSourceId, b.templateSourceId));
  const totalAvailable = Number.isFinite(Number(game.topTemplatesTotalAvailable))
    ? Number(game.topTemplatesTotalAvailable)
    : templates.length;
  const warnings = [];
  if (totalAvailable > templates.length) {
    warnings.push(`m0a topTemplates lists ${templates.length} of ${totalAvailable} templates; groups beyond top-list are not indexed`);
  }
  const byTemplateSourceId = new Map(templates.map((t) => [t.templateSourceId, t]));
  const componentGroups = groupTemplates(templates, 'componentShapeKey', 'componentShapeSignature');
  const tagGroups = groupTemplates(templates, 'tagShapeKey', 'tagShapeKey');
  const byComponentShapeKey = new Map(componentGroups.map((g) => [g.key, g]));
  const byTagShapeKey = new Map(tagGroups.map((g) => [g.key, g]));
  return {
    gameId,
    source: 'reports/m0a/m0a-results.json',
    topListLimit: game.topListLimit === undefined ? null : game.topListLimit,
    topTemplatesTotalAvailable: totalAvailable,
    templates,
    byTemplateSourceId,
    componentGroups,
    tagGroups,
    byComponentShapeKey,
    byTagShapeKey,
    indexComplete: totalAvailable <= templates.length,
    warnings,
  };
}

export function serializeM0aIndex(index) {
  if (!index) return null;
  return {
    source: index.source,
    gameId: index.gameId,
    topListLimit: index.topListLimit,
    topTemplatesTotalAvailable: index.topTemplatesTotalAvailable,
    templatesListed: index.templates.length,
    indexComplete: index.indexComplete,
    warnings: index.warnings.slice(),
    templates: index.templates.map((t) => ({
      templateSourceId: t.templateSourceId,
      componentShapeKey: t.componentShapeKey,
      componentShapeSignature: t.componentShapeSignature,
      tagShapeKey: t.tagShapeKey,
      skeletonElementCount: t.skeletonElementCount,
      estimatedInstances: t.estimatedInstances,
      estimatedNodes: t.estimatedNodes,
      occurrenceNodes: t.occurrenceNodes,
      lowerBoundNodes: t.lowerBoundNodes,
    })),
    componentGroups: index.componentGroups.map((g) => ({
      componentShapeKey: g.key,
      componentShapeSignature: g.signature,
      templateSourceIds: g.templateSourceIds.slice(),
      nodeCount: g.nodeCount,
      staticWeights: { ...g.staticWeights },
    })),
    tagGroups: index.tagGroups.map((g) => ({
      tagShapeKey: g.key,
      templateSourceIds: g.templateSourceIds.slice(),
      nodeCount: g.nodeCount,
      staticWeights: { ...g.staticWeights },
    })),
  };
}

function unsupportedMarkupTagsOf(text) {
  const tags = [];
  const re = /<(svg|table|style|script|canvas)\b/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const tag = m[1].toLowerCase();
    if (!tags.includes(tag)) tags.push(tag);
  }
  return tags.sort(codeUnitCompare);
}

export function matchRuntimeMarkupToIndex(markup, index) {
  const text = typeof markup === 'string' ? markup : (markup && typeof markup.text === 'string' ? markup.text : null);
  if (!markup || typeof markup !== 'object') {
    return { status: 'unparseable', reason: 'invalidRecord', match: { tier: 'unparseable' } };
  }
  if (markup.textOmitted === true) {
    return { status: 'unparseable', reason: 'textOmitted', match: { tier: 'unparseable' } };
  }
  if (markup.truncated === true) {
    return { status: 'unparseable', reason: 'truncated', match: { tier: 'unparseable' } };
  }
  if (typeof markup.text !== 'string') {
    return { status: 'unparseable', reason: 'invalidTextType', match: { tier: 'unparseable' } };
  }
  if (text === null || text.length === 0 || /^\s+$/.test(text)) {
    return { status: 'unparseable', reason: 'emptyClear', match: { tier: 'unparseable' } };
  }
  let runtime;
  try {
    runtime = analyzeRuntimeMarkup(text);
  } catch (err) {
    return {
      status: 'unparseable',
      reason: 'parseError',
      parseError: String(err && err.message ? err.message : err).slice(0, 200),
      match: { tier: 'unparseable' },
    };
  }
  if (runtime.elementCount <= 0) {
    return {
      status: 'unparseable',
      reason: 'textOnly',
      runtime,
      match: { tier: 'unparseable' },
    };
  }

  const base = {
    status: 'parsed',
    runtime,
    match: {
      tier: 'unmatched',
      templateSourceIds: [],
      templateGroupKey: null,
      expansions: 0,
      expandedNodes: 0,
      matchedGroups: [],
    },
  };

  const exactComp = index && index.byComponentShapeKey ? index.byComponentShapeKey.get(runtime.componentShapeKey) : null;
  if (exactComp) {
    base.match = {
      tier: 'exactComponent',
      templateSourceIds: exactComp.templateSourceIds.slice(),
      templateGroupKey: exactComp.key,
      expansions: 0,
      expandedNodes: 0,
      matchedGroups: [exactComp.key],
    };
    return base;
  }

  if (index && Array.isArray(index.componentGroups)) {
    const extensionMatches = [];
    for (const group of index.componentGroups) {
      if (!group.tree) continue;
      const res = matchShapeTrees(runtime.shapeTree, group.tree, { allowExpansion: true });
      if (res.matched) {
        extensionMatches.push({ group, expansions: res.expansions, expandedNodes: res.expandedNodes, insertions: res.insertions });
      }
    }
    if (extensionMatches.length > 0) {
      const chosen = pickBestExtensionMatch(extensionMatches);
      base.match = {
        tier: 'componentExtension',
        templateSourceIds: chosen.group.templateSourceIds.slice(),
        templateGroupKey: chosen.group.key,
        expansions: chosen.expansions,
        expandedNodes: chosen.expandedNodes,
        insertions: chosen.insertions,
        matchedGroups: extensionMatches.map((m) => m.group.key).sort(codeUnitCompare),
      };
      return base;
    }
  }

  const exactTag = index && index.byTagShapeKey ? index.byTagShapeKey.get(runtime.tagShapeKey) : null;
  if (exactTag) {
    base.match = {
      tier: 'exactTag',
      templateSourceIds: exactTag.templateSourceIds.slice(),
      templateGroupKey: exactTag.key,
      expansions: 0,
      expandedNodes: 0,
      matchedGroups: [exactTag.key],
    };
    return base;
  }

  if (index && Array.isArray(index.tagGroups)) {
    const tagExtensionMatches = [];
    for (const group of index.tagGroups) {
      if (!group.tree) continue;
      const res = matchShapeTrees(runtime.shapeTree, group.tree, { allowExpansion: true, ignoreClasses: true });
      if (res.matched) {
        tagExtensionMatches.push({ group, expansions: res.expansions, expandedNodes: res.expandedNodes, insertions: res.insertions });
      }
    }
    if (tagExtensionMatches.length > 0) {
      const chosen = pickBestExtensionMatch(tagExtensionMatches);
      base.match = {
        tier: 'tagExtension',
        templateSourceIds: chosen.group.templateSourceIds.slice(),
        templateGroupKey: chosen.group.key,
        expansions: chosen.expansions,
        expandedNodes: chosen.expandedNodes,
        insertions: chosen.insertions,
        matchedGroups: tagExtensionMatches.map((m) => m.group.key).sort(codeUnitCompare),
      };
      return base;
    }
  }

  return base;
}

function emptyTierAccumulator() {
  return {
    writes: 0,
    nodes: 0,
    templateSourceIdInstances: {},
  };
}

function topEntriesFromMap(map, limit) {
  return Object.entries(map)
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => (b.count - a.count) || codeUnitCompare(a.key, b.key))
    .slice(0, limit);
}

export function attributeRuntime(snapshot, m0aIndex, options = {}) {
  const ring = snapshot && snapshot.ring && typeof snapshot.ring === 'object' ? snapshot.ring : {};
  const rawRecords = Array.isArray(ring.records) ? ring.records : [];
  const counters = snapshot && snapshot.counters && typeof snapshot.counters === 'object' ? snapshot.counters : {};
  const innerCallsCounter = asCount(counters.innerHTML && counters.innerHTML.calls);
  const adjacentCallsCounter = asCount(counters.insertAdjacentHTML && counters.insertAdjacentHTML.calls);
  const markupRecords = rawRecords.filter((rec) => rec && (rec.kind === 'innerHTML' || rec.kind === 'insertAdjacentHTML'));
  const innerInRing = markupRecords.filter((rec) => rec.kind === 'innerHTML').length;
  const adjacentInRing = markupRecords.filter((rec) => rec.kind === 'insertAdjacentHTML').length;
  const capturedAllMarkupCalls = innerInRing === innerCallsCounter && adjacentInRing === adjacentCallsCounter;

  const tierCounts = {};
  for (const tier of MATCH_TIERS) tierCounts[tier] = emptyTierAccumulator();
  const unparseableByReason = {};
  for (const reason of UNPARSEABLE_REASONS) unparseableByReason[reason] = 0;

  const shapeMap = new Map();
  const templateGroupStats = new Map();
  const tagGroupStats = new Map();
  const recordAttribution = [];

  if (m0aIndex) {
    for (const g of m0aIndex.componentGroups) {
      templateGroupStats.set(g.key, {
        componentShapeKey: g.key,
        componentShapeSignature: g.signature,
        skeletonElementCount: g.templates[0] ? g.templates[0].skeletonElementCount : null,
        templateSourceIds: g.templateSourceIds.slice(),
        staticWeights: { ...g.staticWeights },
        runtimeInstances: 0,
        runtimeNodes: 0,
        runtimeInstancesByTier: { exactComponent: 0, componentExtension: 0 },
        runtimeNodesByTier: { exactComponent: 0, componentExtension: 0 },
      });
    }
    for (const g of m0aIndex.tagGroups) {
      tagGroupStats.set(g.key, {
        tagShapeKey: g.key,
        templateSourceIds: g.templateSourceIds.slice(),
        staticWeights: { ...g.staticWeights },
        runtimeInstances: 0,
        runtimeNodes: 0,
        runtimeInstancesByTier: { exactTag: 0, tagExtension: 0 },
        runtimeNodesByTier: { exactTag: 0, tagExtension: 0 },
      });
    }
  }

  let capturedMarkupWrites = 0;
  let parseableWrites = 0;
  let unparseableWrites = 0;
  let parsedElementNodes = 0;

  for (const rec of markupRecords) {
    capturedMarkupWrites += 1;
    const targetKey = rec && rec.target && typeof rec.target === 'object'
      ? String(rec.target.key || rec.target.tag || '#unknown')
      : '#unknown';
    let result;
    try {
      result = matchRuntimeMarkupToIndex(rec, m0aIndex);
    } catch (err) {
      result = {
        status: 'unparseable',
        reason: 'parseError',
        parseError: String(err && err.message ? err.message : err).slice(0, 200),
        match: { tier: 'unparseable' },
      };
    }

    if (result.status !== 'parsed') {
      unparseableWrites += 1;
      const reason = UNPARSEABLE_REASONS.includes(result.reason) ? result.reason : 'parseError';
      unparseableByReason[reason] += 1;
      recordAttribution.push({
        seq: Number.isFinite(Number(rec.seq)) ? Number(rec.seq) : null,
        t: Number.isFinite(Number(rec.t)) ? Number(rec.t) : null,
        kind: rec.kind,
        targetKey,
        status: 'unparseable',
        reason,
        tier: 'unparseable',
        changed: rec.changed !== false,
        elementCount: 0,
        componentShapeKey: null,
        tagShapeKey: null,
        templateSourceIds: [],
        unsupportedTags: [],
      });
      continue;
    }

    parseableWrites += 1;
    const rt = result.runtime;
    parsedElementNodes += Number(rt.elementCount) || 0;
    const tier = result.match.tier;
    if (!tierCounts[tier]) tierCounts[tier] = emptyTierAccumulator();
    tierCounts[tier].writes += 1;
    tierCounts[tier].nodes += Number(rt.elementCount) || 0;
    for (const id of result.match.templateSourceIds || []) {
      tierCounts[tier].templateSourceIdInstances[id] = (tierCounts[tier].templateSourceIdInstances[id] || 0) + 1;
    }

    let shape = shapeMap.get(rt.componentShapeKey);
    if (!shape) {
      shape = {
        componentShapeKey: rt.componentShapeKey,
        componentShapeSignature: rt.componentShapeSignature,
        tagShapeKey: rt.tagShapeKey,
        tagShapeSignature: rt.tagShapeSignature,
        elementCount: Number(rt.elementCount) || 0,
        instances: 0,
        nodes: 0,
        firstT: null,
        lastT: null,
        targets: {},
        matchTierInstances: {},
        matchedTemplateSourceIds: {},
        sampleStackTop: null,
      };
      shapeMap.set(rt.componentShapeKey, shape);
    }
    shape.instances += 1;
    shape.nodes += Number(rt.elementCount) || 0;
    if (typeof rec.t === 'number' && Number.isFinite(rec.t)) {
      if (shape.firstT === null || rec.t < shape.firstT) shape.firstT = rec.t;
      if (shape.lastT === null || rec.t > shape.lastT) shape.lastT = rec.t;
    }
    shape.targets[targetKey] = (shape.targets[targetKey] || 0) + 1;
    shape.matchTierInstances[tier] = (shape.matchTierInstances[tier] || 0) + 1;
    for (const id of result.match.templateSourceIds || []) {
      shape.matchedTemplateSourceIds[id] = (shape.matchedTemplateSourceIds[id] || 0) + 1;
    }
    if (!shape.sampleStackTop && Array.isArray(rec.stack) && rec.stack.length > 0) {
      shape.sampleStackTop = String(rec.stack[0]).slice(0, 220);
    }

    if (tier === 'exactComponent' || tier === 'componentExtension') {
      const group = m0aIndex && m0aIndex.byComponentShapeKey ? m0aIndex.byComponentShapeKey.get(result.match.templateGroupKey) : null;
      if (group) {
        const stats = templateGroupStats.get(group.key);
        stats.runtimeInstances += 1;
        stats.runtimeNodes += Number(rt.elementCount) || 0;
        stats.runtimeInstancesByTier[tier] = (stats.runtimeInstancesByTier[tier] || 0) + 1;
        stats.runtimeNodesByTier[tier] = (stats.runtimeNodesByTier[tier] || 0) + (Number(rt.elementCount) || 0);
      }
    } else if (tier === 'exactTag' || tier === 'tagExtension') {
      const group = m0aIndex && m0aIndex.byTagShapeKey ? m0aIndex.byTagShapeKey.get(result.match.templateGroupKey) : null;
      if (group) {
        const stats = tagGroupStats.get(group.key);
        stats.runtimeInstances += 1;
        stats.runtimeNodes += Number(rt.elementCount) || 0;
        stats.runtimeInstancesByTier[tier] = (stats.runtimeInstancesByTier[tier] || 0) + 1;
        stats.runtimeNodesByTier[tier] = (stats.runtimeNodesByTier[tier] || 0) + (Number(rt.elementCount) || 0);
      }
    }

    recordAttribution.push({
      seq: Number.isFinite(Number(rec.seq)) ? Number(rec.seq) : null,
      t: Number.isFinite(Number(rec.t)) ? Number(rec.t) : null,
      kind: rec.kind,
      targetKey,
      status: 'parsed',
      reason: null,
      tier,
      changed: rec.changed !== false,
      elementCount: Number(rt.elementCount) || 0,
      componentShapeKey: rt.componentShapeKey,
      tagShapeKey: rt.tagShapeKey,
      templateSourceIds: (result.match.templateSourceIds || []).slice(),
      expansions: Number.isFinite(Number(result.match.expansions)) ? Number(result.match.expansions) : 0,
      expandedNodes: Number.isFinite(Number(result.match.expandedNodes)) ? Number(result.match.expandedNodes) : 0,
      insertions: Number.isFinite(Number(result.match.insertions)) ? Number(result.match.insertions) : 0,
      unsupportedTags: unsupportedMarkupTagsOf(typeof rec.text === 'string' ? rec.text : ''),
    });
  }

  const runtimeShapes = Array.from(shapeMap.values())
    .map((shape) => ({
      componentShapeKey: shape.componentShapeKey,
      componentShapeSignature: shape.componentShapeSignature,
      tagShapeKey: shape.tagShapeKey,
      tagShapeSignature: shape.tagShapeSignature,
      elementCount: shape.elementCount,
      instances: shape.instances,
      nodes: shape.nodes,
      firstT: shape.firstT,
      lastT: shape.lastT,
      targets: topEntriesFromMap(shape.targets, 8),
      matchTierInstances: { ...shape.matchTierInstances },
      matchedTemplateSourceIds: topEntriesFromMap(shape.matchedTemplateSourceIds, 8),
      sampleStackTop: shape.sampleStackTop,
    }))
    .sort((a, b) => (b.nodes - a.nodes) || (b.instances - a.instances) || codeUnitCompare(a.componentShapeKey, b.componentShapeKey));

  const templateGroups = Array.from(templateGroupStats.values())
    .map((g) => ({
      ...g,
      runtimeWriteShareOfCaptured: safeRatio(g.runtimeInstances, capturedMarkupWrites),
      runtimeNodeShareOfParsed: safeRatio(g.runtimeNodes, parsedElementNodes),
    }))
    .sort((a, b) => (b.runtimeNodes - a.runtimeNodes) || (b.staticWeights.estimatedNodes - a.staticWeights.estimatedNodes) || codeUnitCompare(a.componentShapeKey, b.componentShapeKey));

  const tagGroups = Array.from(tagGroupStats.values())
    .map((g) => ({
      ...g,
      runtimeWriteShareOfCaptured: safeRatio(g.runtimeInstances, capturedMarkupWrites),
      runtimeNodeShareOfParsed: safeRatio(g.runtimeNodes, parsedElementNodes),
    }))
    .sort((a, b) => (b.runtimeNodes - a.runtimeNodes) || codeUnitCompare(a.tagShapeKey, b.tagShapeKey));

  const tierSummary = {};
  for (const tier of MATCH_TIERS) {
    tierSummary[tier] = {
      writes: tierCounts[tier].writes,
      nodes: tierCounts[tier].nodes,
      writeShareOfCaptured: safeRatio(tierCounts[tier].writes, capturedMarkupWrites),
      nodeShareOfParsed: safeRatio(tierCounts[tier].nodes, parsedElementNodes),
      templateSourceIdInstances: Object.fromEntries(
        Object.entries(tierCounts[tier].templateSourceIdInstances).sort((a, b) => codeUnitCompare(a[0], b[0])),
      ),
    };
  }

  const exactComponentWrites = tierSummary.exactComponent.writes;
  const exactComponentNodes = tierSummary.exactComponent.nodes;
  const componentExtensionWrites = tierSummary.componentExtension.writes;
  const componentExtensionNodes = tierSummary.componentExtension.nodes;
  const exactTagWrites = tierSummary.exactTag.writes;
  const exactTagNodes = tierSummary.exactTag.nodes;
  const tagExtensionWrites = tierSummary.tagExtension.writes;
  const tagExtensionNodes = tierSummary.tagExtension.nodes;
  const unmatched = tierSummary.unmatched;

  const componentMatched = {
    writes: exactComponentWrites + componentExtensionWrites,
    nodes: exactComponentNodes + componentExtensionNodes,
  };
  const anyMatched = {
    writes: componentMatched.writes + exactTagWrites + tagExtensionWrites,
    nodes: componentMatched.nodes + exactTagNodes + tagExtensionNodes,
  };

  const coverage = {
    denominators: {
      writes: 'capturedMarkupWrites (innerHTML + insertAdjacentHTML records retained in probe ring)',
      nodes: 'parsedElementNodes (sum of parsed element counts of parseable markup writes)',
    },
    exactComponent: {
      writes: exactComponentWrites,
      nodes: exactComponentNodes,
      writeShare: safeRatio(exactComponentWrites, capturedMarkupWrites),
      nodeShare: safeRatio(exactComponentNodes, parsedElementNodes),
    },
    componentMatched: {
      writes: componentMatched.writes,
      nodes: componentMatched.nodes,
      writeShare: safeRatio(componentMatched.writes, capturedMarkupWrites),
      nodeShare: safeRatio(componentMatched.nodes, parsedElementNodes),
    },
    anyTemplateMatched: {
      writes: anyMatched.writes,
      nodes: anyMatched.nodes,
      writeShare: safeRatio(anyMatched.writes, capturedMarkupWrites),
      nodeShare: safeRatio(anyMatched.nodes, parsedElementNodes),
    },
    unmatched: {
      writes: unmatched.writes,
      nodes: unmatched.nodes,
      writeShare: safeRatio(unmatched.writes, capturedMarkupWrites),
      nodeShare: safeRatio(unmatched.nodes, parsedElementNodes),
    },
    unparseable: {
      writes: unparseableWrites,
      writeShare: safeRatio(unparseableWrites, capturedMarkupWrites),
    },
  };

  const ringCoverage = {
    markupRecordsInRing: capturedMarkupWrites,
    innerHtmlRecordsInRing: innerInRing,
    insertAdjacentRecordsInRing: adjacentInRing,
    countersInnerHtmlCalls: innerCallsCounter,
    countersInsertAdjacentCalls: adjacentCallsCounter,
    totalMarkupCalls: innerCallsCounter + adjacentCallsCounter,
    ringCapacity: asCount(ring.capacity),
    ringOverwritten: asCount(ring.overwritten),
    ringTextOmitted: asCount(ring.textOmitted),
    capturedAllMarkupCalls,
    note: capturedAllMarkupCalls
      ? 'all wrapped innerHTML/insertAdjacentHTML calls are retained in the probe ring'
      : 'probe ring did not retain every wrapped markup call; coverage is computed over retained records only',
  };

  const runtimeCaptureMeta = options.runtimeCaptureMeta || null;

  return {
    schemaVersion: ATTRIBUTION_SCHEMA,
    m0aIndexGameId: m0aIndex ? m0aIndex.gameId : null,
    m0aIndexComplete: m0aIndex ? Boolean(m0aIndex.indexComplete) : false,
    m0aIndexWarnings: m0aIndex ? m0aIndex.warnings.slice() : [],
    runtimeCaptureMeta,
    ringCoverage,
    totals: {
      capturedMarkupWrites,
      parseableWrites,
      unparseableWrites,
      parsedElementNodes,
      parseableWriteShare: safeRatio(parseableWrites, capturedMarkupWrites),
      unparseableWriteShare: safeRatio(unparseableWrites, capturedMarkupWrites),
    },
    unparseableByReason: Object.fromEntries(
      UNPARSEABLE_REASONS.map((reason) => [reason, unparseableByReason[reason] || 0]),
    ),
    tierCounts: tierSummary,
    coverage,
    runtimeShapes,
    templateGroups,
    tagGroups,
    recordAttribution,
  };
}
