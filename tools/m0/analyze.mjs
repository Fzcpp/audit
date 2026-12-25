import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { DEFAULT_GAMES, AUDIT_DIR, resolveGamesRoot, readGameSourceManifest, toPosix } from './paths.mjs';
import { scanProject } from './template-scanner.mjs';
import { analyzeSkeleton } from './skeleton.mjs';
import { computeGameCssDependencies } from './css-deps.mjs';

export { DEFAULT_GAMES };

export const DEFAULT_TOP_CUTOFFS = [10, 20, 50];
export const DEFAULT_TOP_LIST_SIZE = 30;
export const WEIGHT_SCHEMES = ['estimated', 'occurrence', 'lowerBound'];
export const KEY_TYPES = ['templateSourceId', 'componentShapeKey', 'tagShapeKey'];

export const WEIGHT_SCHEME_INFO = {
  estimated: {
    label: '主估算实例数权重',
    tag: '【估算】',
    formula: 'weight = skeletonElementCount × estimatedInstances；estimatedInstances = loopBoundEstimate !== null ? max(1, loopBoundEstimate) : staticOccurrenceCount',
  },
  occurrence: {
    label: '静态出现次数（不加循环外推）',
    tag: '【估算】',
    formula: 'weight = skeletonElementCount × staticOccurrenceCount（每处静态 sink/引用出现计一次，不乘循环次数）',
  },
  lowerBound: {
    label: '保守循环下界=1',
    tag: '【估算】',
    formula: 'weight = skeletonElementCount × 1（每个源码模板片段只按 1 个实例计，循环下界保守取 1，不外推）',
  },
};

const DEFAULT_OUT_DIR = path.join(AUDIT_DIR, 'reports', 'm0a');

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function localDateStamp(d = new Date()) {
  if (!(d instanceof Date) || !Number.isFinite(d.getTime())) {
    throw new TypeError('localDateStamp requires a valid Date');
  }
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parsePositiveInts(text) {
  const parts = String(text).split(',').map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`Invalid --top value: ${text}`);
    out.push(n);
  }
  return out;
}

function assertValidGameId(id) {
  if (typeof id !== 'string' || !id.trim() || id !== id.trim()
    || id.includes('/') || id.includes('\\') || id === '.' || id === '..'
    || path.isAbsolute(id)) {
    throw new Error(`Invalid game id: ${JSON.stringify(id)}`);
  }
  return id;
}

function dedupePreserveOrder(list) {
  return Array.from(new Set(list));
}

export function parseArgs(argv = []) {
  const opts = {
    games: DEFAULT_GAMES.slice(),
    gamesRoot: undefined,
    out: DEFAULT_OUT_DIR,
    topCutoffs: DEFAULT_TOP_CUTOFFS.slice(),
    topListSize: DEFAULT_TOP_LIST_SIZE,
    generatedAt: undefined,
    help: false,
  };

  const args = Array.from(argv);
  const readValue = (i, inlineVal) => {
    if (inlineVal !== undefined) return { value: inlineVal, nextIdx: i };
    if (i + 1 >= args.length) throw new Error(`Missing value for CLI option at index ${i}`);
    return { value: args[i + 1], nextIdx: i + 1 };
  };

  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
      continue;
    }
    if (!raw.startsWith('--')) throw new Error(`Unknown CLI argument: ${raw}`);
    const eq = raw.indexOf('=');
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inlineVal = eq === -1 ? undefined : raw.slice(eq + 1);

    if (flag === '--games') {
      const r = readValue(i, inlineVal);
      const list = r.value.split(',').map((s) => s.trim()).filter(Boolean);
      if (!list.length) throw new Error('--games must contain at least one game id');
      opts.games = dedupePreserveOrder(list.map(assertValidGameId));
      i = r.nextIdx;
    } else if (flag === '--games-root') {
      const r = readValue(i, inlineVal);
      if (!String(r.value).trim()) throw new Error('--games-root must be a non-empty directory');
      opts.gamesRoot = r.value;
      i = r.nextIdx;
    } else if (flag === '--out') {
      const r = readValue(i, inlineVal);
      if (!String(r.value).trim()) throw new Error('--out must be a non-empty directory');
      opts.out = path.resolve(r.value);
      i = r.nextIdx;
    } else if (flag === '--top') {
      const r = readValue(i, inlineVal);
      const nums = parsePositiveInts(r.value);
      if (!nums.length) throw new Error(`Invalid --top value: ${r.value}`);
      opts.topCutoffs = Array.from(new Set([...DEFAULT_TOP_CUTOFFS, ...nums])).sort((a, b) => a - b);
      i = r.nextIdx;
    } else if (flag === '--top-list') {
      const r = readValue(i, inlineVal);
      const n = Number(r.value);
      if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`Invalid --top-list value: ${r.value}`);
      opts.topListSize = n;
      i = r.nextIdx;
    } else if (flag === '--generated-at') {
      const r = readValue(i, inlineVal);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r.value).trim())) throw new Error(`Invalid --generated-at value: ${r.value} (expected YYYY-MM-DD)`);
      opts.generatedAt = r.value;
      i = r.nextIdx;
    } else {
      throw new Error(`Unsupported CLI option: ${flag}`);
    }
  }

  return opts;
}

export function verdictForCoverage(coverage) {
  if (typeof coverage !== 'number' || !Number.isFinite(coverage) || coverage < 0 || coverage > 1) {
    throw new RangeError(`coverage must be a finite number in [0, 1], got ${JSON.stringify(coverage)}`);
  }
  const thresholds = {
    continueComponentIr: '>= 0.60',
    grayZone: '0.50 <= coverage < 0.60',
    shrinkToReconcileBatching: '< 0.50',
  };
  if (coverage >= 0.6) {
    return { code: 'continue-component-ir', verdict: '静态支持继续组件 IR（待 M0b 运行时验证）', coverage, thresholds };
  }
  if (coverage < 0.5) {
    return { code: 'shrink-to-reconcile-batching', verdict: '建议收缩为 reconcile+实例合批轻量路线', coverage, thresholds };
  }
  return { code: 'gray-zone', verdict: '灰区需权衡', coverage, thresholds };
}

function fragmentWeights(frag, skeletonElementCount) {
  const occ = frag.staticOccurrenceCount;
  const estimatedInstances = frag.loopBoundEstimate !== null && frag.loopBoundEstimate !== undefined
    ? Math.max(1, frag.loopBoundEstimate)
    : occ;
  return {
    estimated: skeletonElementCount * estimatedInstances,
    occurrence: skeletonElementCount * occ,
    lowerBound: skeletonElementCount * 1,
    estimatedInstances,
  };
}

function groupAndRankItems(items, keySelector, scheme) {
  const map = new Map();
  for (const item of items) {
    const key = keySelector(item);
    const w = item.weights[scheme];
    if (!map.has(key)) map.set(key, { key, weight: 0, itemCount: 0, templateSourceIds: [] });
    const g = map.get(key);
    g.weight += w;
    g.itemCount += 1;
    if (!g.templateSourceIds.includes(item.frag.templateSourceId)) g.templateSourceIds.push(item.frag.templateSourceId);
  }
  const groups = Array.from(map.values());
  for (const g of groups) g.templateSourceIds.sort(codeUnitCompare);
  groups.sort((a, b) => (b.weight - a.weight) || codeUnitCompare(a.key, b.key));
  return groups;
}

function computeKeyCoverage(items, keySelector, cutoffs) {
  const result = {};
  for (const scheme of WEIGHT_SCHEMES) {
    const groups = groupAndRankItems(items, keySelector, scheme);
    const totalWeight = groups.reduce((s, g) => s + g.weight, 0);
    const coverage = {};
    for (const n of cutoffs) {
      const take = Math.min(n, groups.length);
      let topWeight = 0;
      for (let i = 0; i < take; i++) topWeight += groups[i].weight;
      coverage[String(n)] = totalWeight > 0 ? topWeight / totalWeight : 0;
    }

    let cum = 0;
    let nToCover60 = 0;
    let nToCover80 = 0;
    for (let i = 0; i < groups.length; i++) {
      cum += groups[i].weight;
      const share = totalWeight > 0 ? cum / totalWeight : 1;
      if (!nToCover60 && share >= 0.6) nToCover60 = i + 1;
      if (!nToCover80 && share >= 0.8) nToCover80 = i + 1;
    }
    if (groups.length && !nToCover60) nToCover60 = groups.length;
    if (groups.length && !nToCover80) nToCover80 = groups.length;

    result[scheme] = {
      groupCount: groups.length,
      totalWeight,
      coverage,
      concentration: {
        groupCount: groups.length,
        top1Share: totalWeight > 0 && groups.length ? groups[0].weight / totalWeight : 0,
        top5Share: totalWeight > 0 ? groups.slice(0, 5).reduce((s, g) => s + g.weight, 0) / totalWeight : 0,
        nToCover60,
        nToCover80,
      },
      topGroupsPreview: groups.slice(0, 10).map((g, idx) => ({
        rank: idx + 1,
        key: g.key.length > 120 ? `${g.key.slice(0, 117)}...` : g.key,
        weight: g.weight,
        itemCount: g.itemCount,
      })),
    };
  }
  return result;
}

function buildCoverageBundle(items, keyMap, cutoffs) {
  const byKey = {};
  for (const kt of KEY_TYPES) byKey[kt] = computeKeyCoverage(items, keyMap[kt], cutoffs);
  return byKey;
}

function computeGateConclusion(coverageBundle, label) {
  const tsCov = coverageBundle.templateSourceId;
  const perSchemeTop50 = {
    estimated: tsCov.estimated.coverage['50'],
    occurrence: tsCov.occurrence.coverage['50'],
    lowerBound: tsCov.lowerBound.coverage['50'],
  };
  const values = Object.values(perSchemeTop50);
  const minCoverage = Math.min(...values);
  const minSchemes = WEIGHT_SCHEMES.filter((s) => perSchemeTop50[s] === minCoverage);
  const gate = verdictForCoverage(minCoverage);
  const minTop10 = Math.min(tsCov.estimated.coverage['10'], tsCov.occurrence.coverage['10'], tsCov.lowerBound.coverage['10']);
  const minTop20 = Math.min(tsCov.estimated.coverage['20'], tsCov.occurrence.coverage['20'], tsCov.lowerBound.coverage['20']);

  const csCov = coverageBundle.componentShapeKey;
  const csMinTop50 = Math.min(csCov.estimated.coverage['50'], csCov.occurrence.coverage['50'], csCov.lowerBound.coverage['50']);
  const csCompareVerdict = verdictForCoverage(csMinTop50);

  const saturations = {
    templateSourceIdTop50Saturated: tsCov.estimated.groupCount <= 50,
    componentShapeKeyTop50Saturated: csCov.estimated.groupCount <= 50,
    templateSourceIdGroupCount: tsCov.estimated.groupCount,
    componentShapeKeyGroupCount: csCov.estimated.groupCount,
  };

  const caveatParts = [];
  if (saturations.templateSourceIdTop50Saturated) {
    caveatParts.push(`templateSourceId 组数仅 ${tsCov.estimated.groupCount}（≤50），Top-50 已包含全部源码模板组，故 Top-50 覆盖率机械等于 100%，不能据此推断少数模板覆盖运行时全部 DOM`);
  }
  caveatParts.push('静态权重不含运行时界面打开频次、条件分支命中率与未知循环实际迭代数；统一门结果仅为静态预判，须由 M0b 运行时 MutationObserver/调用栈采样验证');

  return {
    scopeLabel: label,
    gateRule: '统一门：最保守权重口径（三组权重方案中 Top-50 templateSourceId 覆盖率最小值）≥60% 判支持组件 IR，<50% 判收缩为 reconcile+实例合批，50–60% 判灰区需权衡',
    weightSchemeTop50TemplateSourceId: perSchemeTop50,
    minWeightSchemes: minSchemes,
    mostConservativeTop50TemplateSourceId: minCoverage,
    mostConservativeTop10TemplateSourceId: minTop10,
    mostConservativeTop20TemplateSourceId: minTop20,
    verdictCode: gate.code,
    verdict: gate.verdict,
    thresholds: gate.thresholds,
    componentShapeKeyComparison: {
      weightSchemeTop50: {
        estimated: csCov.estimated.coverage['50'],
        occurrence: csCov.occurrence.coverage['50'],
        lowerBound: csCov.lowerBound.coverage['50'],
      },
      mostConservativeTop50: csMinTop50,
      referenceVerdictIfAppliedSameThresholds: csCompareVerdict.verdict,
      note: 'componentShapeKey 为对照口径；统一门以 templateSourceId 最保守 Top-50 为准',
    },
    nonSaturatedReference: {
      templateSourceId: tsCov.lowerBound.concentration,
      componentShapeKey: csCov.lowerBound.concentration,
      note: '当 Top-50 因组数≤50 饱和时，参考 Top-1/Top-5 占比与达到 60%/80% 所需最少组数（保守下界权重）',
    },
    saturation: saturations,
    honestCaveats: caveatParts,
  };
}

function compactLoopEvidence(evidence) {
  if (!Array.isArray(evidence)) return null;
  return evidence.map((e) => ({
    kind: e.kind,
    value: e.value ?? null,
    upperBound: e.upperBound ?? null,
    file: e.file,
    line: e.line,
    detail: e.detail,
  }));
}

function buildTopListItem(item, rank, gameId) {
  const { frag, sk, cssDeps, weights } = item;
  const nb = cssDeps.nonBaseline;
  return {
    rank,
    gameId,
    templateSourceId: frag.templateSourceId,
    file: frag.file,
    startLine: frag.startLine,
    startColumn: frag.startColumn,
    location: { file: frag.file, line: frag.startLine, column: frag.startColumn },
    fragmentKind: frag.fragmentKind,
    skeletonElementCount: sk.elementCount,
    estimatedInstances: weights.estimatedInstances,
    estimatedNodes: weights.estimated,
    occurrenceNodes: weights.occurrence,
    lowerBoundNodes: weights.lowerBound,
    instanceEstimateBasis: frag.instanceEstimateBasis,
    weightTag: '【估算】',
    slotCounts: { ...sk.slots },
    slotTotal: sk.slotTotal,
    externalDepsCount: nb.externalDepCount,
    externalDeps: {
      matchedRuleCount: nb.matchedRuleCount,
      externalAncestorClasses: nb.externalAncestorClasses.slice(),
      rootStateClasses: nb.rootStateClasses.slice(),
      nthChildSelectors: nb.nthChildSelectors.slice(),
      cssVarsUsed: nb.cssVarsUsed.slice(),
    },
    pseudoElementCount: nb.pseudoElements.length,
    pseudoElements: nb.pseudoElements.slice(),
    loopBoundEstimate: frag.loopBoundEstimate,
    loopBoundSource: frag.loopBoundSource,
    loopBoundEvidence: compactLoopEvidence(frag.loopBoundEvidence),
    loopBoundRange: { ...frag.loopBoundRange },
    isChildTemplate: frag.isChildTemplate,
    loopKind: frag.loopKind,
    loopSourceText: frag.loopSourceText,
    hostContexts: frag.hostContexts.map((h) => ({ tag: h.tag, staticClasses: h.staticClasses.slice(), possibleClasses: h.possibleClasses.slice() })),
    tagShapeKey: sk.tagShapeKey,
    componentShapeKey: sk.componentShapeKey,
    componentShapeSignature: sk.componentShapeSignature,
    parentTemplateSourceId: frag.parentTemplateSourceId,
    variationEvidence: sk.variationEvidence.slice(0, 6),
  };
}

function buildComponentShapeSummaries(items) {
  const byShape = new Map();
  for (const item of items) {
    const key = item.sk.componentShapeKey;
    if (!byShape.has(key)) byShape.set(key, []);
    byShape.get(key).push(item);
  }

  const out = [];
  for (const [key, members] of byShape.entries()) {
    const sorted = members.slice().sort((a, b) => codeUnitCompare(a.frag.templateSourceId, b.frag.templateSourceId));
    const rep = sorted[0];
    const slotTotals = Array.from(new Set(sorted.map((m) => m.sk.slotTotal))).sort((a, b) => a - b);
    const tagKeys = Array.from(new Set(sorted.map((m) => m.sk.tagShapeKey))).sort(codeUnitCompare);
    const ids = sorted.map((m) => m.frag.templateSourceId);
    const variationMerged = [];
    const seenExpr = new Set();
    for (const m of sorted) {
      for (const v of m.sk.variationEvidence) {
        const k = `${v.slotType}:${v.expr}`;
        if (seenExpr.has(k)) continue;
        seenExpr.add(k);
        variationMerged.push(v);
      }
    }
    out.push({
      componentShapeKey: key,
      componentShapeSignature: rep.sk.componentShapeSignature,
      slots: { ...rep.sk.slots },
      slotTotal: rep.sk.slotTotal,
      slotTotalVariantsAcrossMembers: slotTotals,
      fragmentCount: sorted.length,
      templateSourceIds: ids,
      tagShapeKeys: tagKeys,
      variationEvidence: variationMerged.slice(0, 20),
    });
  }
  out.sort((a, b) => codeUnitCompare(a.componentShapeKey, b.componentShapeKey));
  return out;
}

function readSourceDirtyState(gameDir, sourceDirs) {
  try {
    const out = execFileSync('git', ['-C', gameDir, 'status', '--porcelain', '--', ...sourceDirs], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const lines = out ? out.split(/\r?\n/).filter(Boolean) : [];
    return { sourceTreeDirty: lines.length > 0, dirtySourceEntries: lines.slice(0, 20) };
  } catch {
    return { sourceTreeDirty: null, dirtySourceEntries: [] };
  }
}

export function analyzeGameInternal({ gameId, gameDir, topCutoffs = DEFAULT_TOP_CUTOFFS, topListSize = DEFAULT_TOP_LIST_SIZE }) {
  const manifest = readGameSourceManifest(gameDir);
  const dirty = readSourceDirtyState(gameDir, manifest.sourceDirs);

  const fileEntries = manifest.candidateFiles.map((rel) => ({
    file: rel,
    source: fs.readFileSync(path.join(gameDir, rel), 'utf8'),
  }));
  for (const sc of manifest.inlineScripts) {
    fileEntries.push({
      file: `${sc.file}#script-${sc.index}`,
      source: sc.code,
      lineOffset: sc.line - 1,
    });
  }

  const scan = scanProject(fileEntries);
  const skById = new Map();
  for (const frag of scan.fragments) skById.set(frag.templateSourceId, analyzeSkeleton(frag));

  const css = computeGameCssDependencies({
    gameDir,
    manifest,
    fragments: scan.fragments,
    skeletonForFragment: (frag) => skById.get(frag.templateSourceId),
  });

  const items = scan.fragments.map((frag) => {
    const sk = skById.get(frag.templateSourceId);
    return {
      gameId,
      frag,
      sk,
      cssDeps: css.byTemplateSourceId[frag.templateSourceId],
      weights: fragmentWeights(frag, sk.elementCount),
    };
  });
  items.sort((a, b) => codeUnitCompare(a.frag.templateSourceId, b.frag.templateSourceId));

  const cutoffs = Array.from(new Set([...DEFAULT_TOP_CUTOFFS, ...topCutoffs])).sort((a, b) => a - b);
  const localKeyMap = {
    templateSourceId: (it) => it.frag.templateSourceId,
    componentShapeKey: (it) => it.sk.componentShapeKey,
    tagShapeKey: (it) => it.sk.tagShapeKey,
  };
  const coverageByKey = buildCoverageBundle(items, localKeyMap, cutoffs);

  const sortedByEstimated = items.slice().sort((a, b) =>
    (b.weights.estimated - a.weights.estimated) || codeUnitCompare(a.frag.templateSourceId, b.frag.templateSourceId));

  const topTemplates = sortedByEstimated.slice(0, topListSize).map((it, idx) => buildTopListItem(it, idx + 1, gameId));

  const childTemplates = items
    .filter((it) => it.frag.isChildTemplate)
    .map((it) => ({
      templateSourceId: it.frag.templateSourceId,
      file: it.frag.file,
      startLine: it.frag.startLine,
      loopKind: it.frag.loopKind,
      loopSourceText: it.frag.loopSourceText,
      loopBoundEstimate: it.frag.loopBoundEstimate,
      loopBoundRange: { ...it.frag.loopBoundRange },
      loopBoundSource: it.frag.loopBoundSource,
      loopBoundEvidence: compactLoopEvidence(it.frag.loopBoundEvidence),
      skeletonElementCount: it.sk.elementCount,
      estimatedInstances: it.weights.estimatedInstances,
    }))
    .sort((a, b) => codeUnitCompare(a.templateSourceId, b.templateSourceId));

  const t = scan.totals;
  const nonLiteralSites = scan.innerHtmlSites
    .filter((s) => s.status === 'non-literal')
    .map((s) => ({ file: s.file, line: s.line, column: s.column, targetExpr: s.targetExpr, operator: s.operator, rhsText: s.rhsText, status: s.status }));

  const nonClearSites = scan.innerHtmlSites
    .filter((s) => !s.isEmptyClear)
    .map((s) => ({
      file: s.file,
      line: s.line,
      column: s.column,
      targetExpr: s.targetExpr,
      operator: s.operator,
      status: s.status,
      linkedTemplateIds: s.linkedTemplateIds.slice(),
      resolvedVia: s.resolvedVia.slice(),
      rhsText: s.rhsText,
    }));

  const sourceTextBytes = fileEntries.reduce((s, f) => s + f.source.length, 0);

  const publicResult = {
    id: gameId,
    entry: manifest.entry,
    htmlEntry: manifest.htmlEntry,
    htmlFilesRead: manifest.htmlFilesRead,
    primaryBuildEntry: manifest.primaryBuildEntry,
    buildEntries: manifest.buildEntries.map((b) => ({ entry: b.entry, outfile: b.outfile, entryExists: b.entryExists })),
    scriptMappings: manifest.scriptMappings.map((m) => ({
      htmlFile: m.htmlFile,
      htmlSrc: m.htmlSrc,
      scriptType: m.scriptType,
      kind: m.kind,
      bundleOutfile: m.bundleOutfile,
      sourceFiles: m.sourceFiles,
      note: m.note,
    })),
    sourceDirs: manifest.sourceDirs,
    candidateFilesCount: manifest.candidateFiles.length,
    candidateFiles: manifest.candidateFiles.slice(),
    excludedTopLevelDirs: manifest.excludedTopLevelDirs,
    productionEntryInTopDemo: manifest.productionEntryInTopDemo,
    cssFiles: manifest.cssFiles,
    manifestNotes: manifest.notes,
    gitCommit: manifest.gitCommit,
    gitCommitError: manifest.gitCommitError,
    sourceTreeDirty: dirty.sourceTreeDirty,
    dirtySourceEntries: dirty.dirtySourceEntries,
    contextStats: {
      sourceTextBytes,
      createElementCount: t.createElementCount,
      createElementNSCount: t.createElementNSCount,
      staticHtmlElementCounts: manifest.staticHtmlElementCounts,
      inlineScriptCount: manifest.inlineScripts.length,
    },
    innerHtmlStats: {
      innerHtmlAssignmentCount: t.innerHtmlAssignmentCount,
      innerHtmlEmptyClearCount: t.innerHtmlEmptyClearCount,
      innerHtmlNonEmptyCount: t.innerHtmlNonEmptyCount,
      innerHtmlExtractedCount: t.innerHtmlExtractedCount,
      innerHtmlNonLiteralCount: t.innerHtmlNonLiteralCount,
      nonLiteralShareOfNonEmpty: t.innerHtmlNonEmptyCount > 0 ? t.innerHtmlNonLiteralCount / t.innerHtmlNonEmptyCount : 0,
      nonLiteralShareOfTotal: t.innerHtmlAssignmentCount > 0 ? t.innerHtmlNonLiteralCount / t.innerHtmlAssignmentCount : 0,
      htmlFragmentCount: t.htmlFragmentCount,
      childTemplateCount: t.childTemplateCount,
      innerHtmlLinkedFragmentCount: t.innerHtmlLinkedFragmentCount,
      helperHtmlCallSiteCount: t.helperHtmlCallSiteCount,
      helperAllCallCount: t.helperAllCallCount,
      htmlHelpers: scan.htmlHelpers.slice().sort((a, b) => codeUnitCompare(`${a.file}:${a.line}:${a.key}`, `${b.file}:${b.line}:${b.key}`)),
      nonLiteralSites,
      nonClearSites,
    },
    childTemplates,
    loopBoundSummary: {
      childTemplateCount: childTemplates.length,
      withStaticLoopBoundCount: childTemplates.filter((c) => c.loopBoundEstimate !== null).length,
      unknownLoopBoundCount: childTemplates.filter((c) => c.loopBoundEstimate === null).length,
    },
    coverageCutoffs: cutoffs,
    coverageByKey,
    topListLimit: topListSize,
    topTemplatesTotalAvailable: items.length,
    topTemplates,
    componentShapes: buildComponentShapeSummaries(items),
    cssSummary: css.summary,
    cssSources: css.sources,
    m0aConclusion: computeGateConclusion(coverageByKey, gameId),
  };

  const pooledItems = items.map((it) => ({ ...it, pooledId: `${gameId}/${it.frag.templateSourceId}` }));
  return { publicResult, items: pooledItems };
}

export function runAnalysis(options = {}) {
  const rawGames = Array.isArray(options.games) && options.games.length ? options.games.slice() : DEFAULT_GAMES.slice();
  const games = dedupePreserveOrder(rawGames.map(assertValidGameId));
  if (!games.length) throw new Error('runAnalysis requires at least one game id');
  const auditDir = options.auditDir ? path.resolve(options.auditDir) : AUDIT_DIR;
  const gamesRoot = resolveGamesRoot(options.gamesRoot, { requiredGames: games, auditDir });
  const generatedAt = options.generatedAt || localDateStamp();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(generatedAt))) throw new Error(`Invalid generatedAt: ${JSON.stringify(generatedAt)} (expected YYYY-MM-DD)`);
  const topCutoffs = Array.from(new Set([...DEFAULT_TOP_CUTOFFS, ...(options.topCutoffs || DEFAULT_TOP_CUTOFFS)])).sort((a, b) => a - b);
  const topListSize = Number.isSafeInteger(options.topListSize) && options.topListSize > 0 ? options.topListSize : DEFAULT_TOP_LIST_SIZE;

  const gameResults = [];
  const pooledItems = [];
  for (const gameId of games) {
    const gameDir = path.join(gamesRoot, gameId);
    const { publicResult, items } = analyzeGameInternal({ gameId, gameDir, topCutoffs, topListSize });
    gameResults.push(publicResult);
    pooledItems.push(...items);
  }

  const pooledCutoffs = topCutoffs.slice();
  const pooledKeyMap = {
    templateSourceId: (it) => it.pooledId,
    componentShapeKey: (it) => it.sk.componentShapeKey,
    tagShapeKey: (it) => it.sk.tagShapeKey,
  };
  const pooledCoverage = buildCoverageBundle(pooledItems, pooledKeyMap, pooledCutoffs);
  const pooledConclusion = computeGateConclusion(pooledCoverage, '全部所选游戏合并池（templateSourceId 加 gameId 前缀避免跨游戏同文件碰撞）');

  const sumField = (fn) => gameResults.reduce((s, g) => s + fn(g), 0);
  const totalInnerHtml = sumField((g) => g.innerHtmlStats.innerHtmlAssignmentCount);
  const totalClear = sumField((g) => g.innerHtmlStats.innerHtmlEmptyClearCount);
  const totalNonEmpty = sumField((g) => g.innerHtmlStats.innerHtmlNonEmptyCount);
  const totalExtractedSites = sumField((g) => g.innerHtmlStats.innerHtmlExtractedCount);
  const totalNonLiteral = sumField((g) => g.innerHtmlStats.innerHtmlNonLiteralCount);

  const verdictCounts = { 'continue-component-ir': 0, 'shrink-to-reconcile-batching': 0, 'gray-zone': 0 };
  for (const g of gameResults) verdictCounts[g.m0aConclusion.verdictCode] += 1;
  pooledConclusion.perGameVerdictCounts = verdictCounts;
  pooledConclusion.perGameVerdicts = gameResults.map((g) => ({
    gameId: g.id,
    gateCoverage: g.m0aConclusion.mostConservativeTop50TemplateSourceId,
    verdictCode: g.m0aConclusion.verdictCode,
    verdict: g.m0aConclusion.verdict,
    templateSourceIdGroups: g.m0aConclusion.saturation.templateSourceIdGroupCount,
  }));

  return {
    schemaVersion: 'm0a-static-1',
    generatedAt,
    generatedAtPolicy: '默认取运行本地日期 YYYY-MM-DD（同日重复运行 JSON 与 MD 字节完全一致；也可通过 --generated-at 固定）',
    gamesRoot: toPosix(gamesRoot),
    gamesRequested: games,
    methodSummary: '纯静态源码词法/模板扫描 + 容错 HTML 骨架解析 + 保守 CSS 规则匹配；仅使用 Node 内置模块，未运行浏览器、未使用动态代码执行、未访问网络',
    methodology: {
      productionSource: '优先 CLI --games-root > AUDIT_GAMES_ROOT > auditDir/../games（clash-royale 等标记目录非空）> git --git-common-dir 推主仓根/games；排除 node_modules/site/dist/build/out/demo（顶层 demo 打包输出；若生产入口位于 src/demo 则保留并注明），解析 lowpoly.json/package.json/game.html/index.html 与 esbuild outfile 映射真实入口。',
      innerHtmlAccounting: 'innerHtmlAssignmentCount = innerHtmlEmptyClearCount + innerHtmlExtractedCount + innerHtmlNonLiteralCount（只统计 .innerHTML = / += 赋值点，不含读取；BH.el 等把参数转交给 innerHTML 的辅助函数在 sink 处计为 non-literal 参数转发，其 HTML 调用点另以 html-helper 提取并标注）。',
      templateSourceId: '<相对源码文件 POSIX 路径>:<1-based startLine>:<1-based startColumn>（模板字面量起点、+ 拼接首 token 起点或 HTML 字符串字面量起点）；嵌套在 ${expr} 或拼接操作数内的子模板独立成片并记录 parentTemplateSourceId，避免与外层占位重复计数元素。',
      shapeKeys: 'tagShapeKey = 纯 tag 层级递归序列化（忽略 class/attr/文本，仅作旧口径虚高对照）；componentShapeKey = cs_ 前缀 sha256 哈希，输入为 componentShapeSignature（每个元素 tag + 排序后的静态 class 集合，含占位符的 ClassSlot 类 token 排除，纯静态类如 card、rarity-common 保留，层级与同级顺序保留）；同时给出可读 componentShapeSignature。',
      slots: 'TextSlot（文本上下文 text 插值）/ AttrSlot（src、href、其他属性值与属性名插值）/ ClassSlot（class 属性插值）/ StyleSlot（style 属性插值）/ FragmentSlot（HTML 片段上下文插值）。',
      weights: WEIGHT_SCHEME_INFO,
      coverage: '对同一 key 的所有片段先求组内权重和，再按权重降序（key 码元升序破平局）排序，Top-N 权重和 / 全部权重和。三组权重方案均为静态【估算】权重（occurrence 与 lowerBound 为未做循环外推的敏感性区间）。',
      loopBoundEstimate: '若片段在循环体内且所有外层循环源均可静态解析为字面量数组或常量数组 length（支持跨文件 import 与 BH.xxx 属性数组，附证据文件与行号；不含被 push 动态修改的数组），取长度乘积（实例外推下限取 max(1, length)），否则 loopBoundEstimate = null，并给保守范围 lower=1 与可证 upper（或 null）与证据行。',
      cssDeps: 'CSS 规则剥离注释（保留行号）并跳过 @keyframes 内部百分比帧；记录 @media mediaQuery。保守匹配按骨架内元素 tag/静态 class 可能匹配判断，并将已知宿主（createElement/className 或 BH.el tag/cls）作为父上下文。主口径排除仅含 * 或 *::before/*::after 的全局重置选择器（rawConservative 另给未排除值）。externalDepCount = externalAncestorClasses + rootStateClasses + nthChildSelectors + pseudoElements + cssVarsUsed 的项数之和。',
      gate: '统一门按最保守权重口径（三组权重中 Top-50 templateSourceId 覆盖率最小者）判定：≥0.60 支持组件 IR（待 M0b 验证），<0.50 建议收缩为 reconcile+实例合批，0.50–0.60 灰区需权衡；阈值比较用未四舍五入的精确比值。',
      limitations: [
        '静态解析不能替代 M0b 运行时 MutationObserver 与调用栈采样；源码静态出现次数不等于界面实际打开频次与驻留时长。',
        'Top-50 在组数 ≤50 时必然饱和为 100%，必须结合 Top-10/Top-20、Top-1/Top-5 与 nToCover60/80 以及非 innerHTML DOM 占比解读。',
        'innerHTML 仅覆盖 DOM 来源的一部分；大量界面由入口 HTML 静态元素或 createElement/className/textContent 构建（见各游戏 contextStats）。',
        'HTML 非字面量拼接或跨函数动态变量拼接占比高的游戏，静态还原存在盲区，须重点在 M0b 实测。',
        'CSS 匹配是保守可能匹配而非 computed-style 精确命中；动态 class、伪类状态与外部挂载链需运行时验证。',
      ],
    },
    overall: {
      innerHtmlTotals: {
        innerHtmlAssignmentCount: totalInnerHtml,
        innerHtmlEmptyClearCount: totalClear,
        innerHtmlNonEmptyCount: totalNonEmpty,
        innerHtmlExtractedCount: totalExtractedSites,
        innerHtmlNonLiteralCount: totalNonLiteral,
        nonLiteralShareOfNonEmpty: totalNonEmpty > 0 ? totalNonLiteral / totalNonEmpty : 0,
        htmlFragmentCount: sumField((g) => g.innerHtmlStats.htmlFragmentCount),
        childTemplateCount: sumField((g) => g.innerHtmlStats.childTemplateCount),
      },
      coverageCutoffs: pooledCutoffs,
      coverageByKey: pooledCoverage,
      m0aConclusion: pooledConclusion,
    },
    games: gameResults,
  };
}

function pct(ratio) {
  return `${(ratio * 100).toFixed(2)}%`;
}

function escCell(v) {
  return String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function shortList(arr, max = 6) {
  if (!arr || !arr.length) return '—';
  const head = arr.slice(0, max).map((x) => `\`${escCell(x)}\``).join('、');
  return arr.length > max ? `${head} 等 ${arr.length} 项` : head;
}

function slotsText(s) {
  return `T${s.TextSlot}/A${s.AttrSlot}/C${s.ClassSlot}/S${s.StyleSlot}/F${s.FragmentSlot}（共 ${s.TextSlot + s.AttrSlot + s.ClassSlot + s.StyleSlot + s.FragmentSlot}）`;
}

function loopBoundBrief(item) {
  const lb = item.loopBoundEstimate === null || item.loopBoundEstimate === undefined ? 'null' : String(item.loopBoundEstimate);
  let evText = '';
  if (Array.isArray(item.loopBoundEvidence) && item.loopBoundEvidence.length) {
    const ev = item.loopBoundEvidence[item.loopBoundEvidence.length - 1];
    evText = `，证据 \`${escCell(ev.file)}:${ev.line}\``;
  }
  const src = item.loopSourceText ? `源 \`${escCell(String(item.loopSourceText).replace(/\s+/g, ' ').slice(0, 40))}\`` : '不在静态循环体内';
  return `${lb}（${src}${evText}）`;
}

export function buildMarkdownReport(results) {
  const L = [];
  L.push('# M0a 组件模板源码静态审计报告');
  L.push('');
  L.push(`- 生成日期：\`${results.generatedAt}\`（${results.generatedAtPolicy}）`);
  L.push(`- 分析游戏（${results.gamesRequested.length}）：${results.gamesRequested.map((g) => `\`${g}\``).join('、')}`);
  L.push(`- 外部游戏根目录（只读解析，未写入游戏源码）：\`${results.gamesRoot}\``);
  L.push(`- 方法：${results.methodSummary}`);
  L.push('');
  L.push('> 所有带 **【估算】** 的节点数、实例数与覆盖率均为静态源码权重外推，不是运行时实测节点数；统一门结论仅为静态预判，须由 M0b 运行时验证。');
  L.push('');

  L.push('## 0. 各游戏源码入口、构建映射与版本（只读事实）');
  L.push('');
  L.push('| 游戏 | lowpoly entry / HTML | 生产源码入口（映射后） | esbuild build 入口 -> 产物 | 扫描源码目录 / 文件数 | 生产 CSS | Git HEAD commit | 源码目录工作区状态 |');
  L.push('|---|---|---|---|---|---|---|---|');
  for (const g of results.games) {
    const bTxt = g.buildEntries.map((b) => `\`${b.entry}\` -> \`${b.outfile || '(outdir)'}\``).join('<br>') || '—';
    const scriptSrc = g.scriptMappings.map((m) => `\`${m.htmlSrc}\`→\`${m.sourceFiles.join(',') || m.kind}\``).join('；');
    const sha = g.gitCommit ? `\`${g.gitCommit}\`` : `null（非 git 或不可用）`;
    const dirtyTxt = g.sourceTreeDirty === null ? '非 git 工作区' : (g.sourceTreeDirty ? `有未提交源码改动（${g.dirtySourceEntries.length} 项）` : '干净（等于 HEAD）');
    L.push(`| \`${g.id}\` | \`${g.entry}\`（HTML \`${g.htmlEntry}\`；脚本：${escCell(scriptSrc)}） | \`${g.primaryBuildEntry}\` | ${bTxt} | ${g.sourceDirs.map((d) => `\`${d}\``).join(', ')} / ${g.candidateFilesCount} | ${g.cssFiles.map((c) => `\`${c}\``).join(', ') || '无'} | ${sha} | ${dirtyTxt} |`);
  }
  L.push('');
  for (const g of results.games) {
    if (g.manifestNotes.length) {
      L.push(`- **${g.id} 入口与目录说明**：`);
      for (const n of g.manifestNotes) L.push(`  - ${n}`);
    }
  }
  L.push('');

  L.push('## 1. 生产 innerHTML 赋值点与可静态还原情况（①）');
  L.push('');
  L.push('口径说明：只统计生产源码候选文件中的 `.innerHTML =` / `+=` 赋值点（不含读取比较）。恒等式：`总赋值点 = 空串清空 + 可静态还原 HTML 赋值点 + 非字面量无法静态还原赋值点`。`BH.el(tag, cls, html)` 这类在函数体内把形参写进 `innerHTML` 的辅助函数，其内部 sink 计为 1 处参数转发非字面量点，其调用处传入的 HTML 字符串另以 `html-helper` 提取模板（单列，不重复计入 innerHTML 赋值点总数）。');
  L.push('');
  L.push('| 游戏 | innerHTML 赋值点总数 | 空串清空 | 非空赋值 | 可静态还原赋值点 | 非字面量无法静态还原 | 非字面量占非空比 | 提取 HTML 片段数（childTemplate） | BH.el 类 helper HTML 调用点 | 背景：createElement / 入口静态元素 |');
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const g of results.games) {
    const s = g.innerHtmlStats;
    const c = g.contextStats;
    const staticEls = Object.values(c.staticHtmlElementCounts).reduce((a, b) => a + b, 0);
    L.push(`| \`${g.id}\` | ${s.innerHtmlAssignmentCount} | ${s.innerHtmlEmptyClearCount} | ${s.innerHtmlNonEmptyCount} | ${s.innerHtmlExtractedCount} | ${s.innerHtmlNonLiteralCount} | ${pct(s.nonLiteralShareOfNonEmpty)}（占总 ${pct(s.nonLiteralShareOfTotal)}） | ${s.htmlFragmentCount}（${s.childTemplateCount}） | ${s.helperHtmlCallSiteCount} | ${c.createElementCount} 次 / ${staticEls} 个 |`);
  }
  const ot = results.overall.innerHtmlTotals;
  L.push(`| **合计** | **${ot.innerHtmlAssignmentCount}** | **${ot.innerHtmlEmptyClearCount}** | **${ot.innerHtmlNonEmptyCount}** | **${ot.innerHtmlExtractedCount}** | **${ot.innerHtmlNonLiteralCount}** | **${pct(ot.nonLiteralShareOfNonEmpty)}** | **${ot.htmlFragmentCount}（${ot.childTemplateCount}）** | — | — |`);
  L.push('');
  L.push('非字面量无法静态还原赋值点明细与背景解释：');
  L.push('');
  for (const g of results.games) {
    const nl = g.innerHtmlStats.nonLiteralSites;
    if (!nl.length) {
      L.push(`- \`${g.id}\`：无非空非字面量未还原点（另有空串清空 ${g.innerHtmlStats.innerHtmlEmptyClearCount} 处，静态上还原为 0 个子节点）。`);
    } else {
      L.push(`- \`${g.id}\`：共 ${nl.length} 处非字面量未直接还原点：`);
      for (const s of nl) {
        L.push(`  - \`${escCell(s.file)}:${s.line}:${s.column}\` \`${escCell(s.targetExpr)} ${s.operator} ${escCell(s.rhsText)}\``);
      }
    }
    if (g.innerHtmlStats.htmlHelpers.length) {
      for (const h of g.innerHtmlStats.htmlHelpers) {
        L.push(`  - 已识别 HTML 辅助函数 \`${h.key}\`（形参 \`${h.paramName}\` 第 ${h.paramIndex + 1} 参，定义于 \`${h.file}:${h.line}\`，内部 innerHTML sink \`${h.sinkLocation}\`）；全项目调用 ${g.innerHtmlStats.helperAllCallCount} 次，其中参数含静态 HTML 模板 ${g.innerHtmlStats.helperHtmlCallSiteCount} 处，已提取对应模板并标注 \`html-helper\`。`);
      }
    }
  }
  L.push('');
  L.push('静态循环长度（loopBound）可证情况：');
  L.push('');
  for (const g of results.games) {
    const l = g.loopBoundSummary;
    L.push(`- \`${g.id}\`：childTemplate ${l.childTemplateCount} 个，其中静态可证循环长度 ${l.withStaticLoopBoundCount} 个（如常量数组 length 或数值 for 上界，均附证据文件与行号），不可静态确定 ${l.unknownLoopBoundCount} 个（\`loopBoundEstimate=null\`，给保守范围 \`lower=1\` 与可证上界或 null）。`);
  }
  L.push('');

  L.push('## 2. 三种统计口径 × 三组权重的 Top-10/20/50 覆盖率（②，全部【估算】）');
  L.push('');
  L.push('权重公式（骨架元素数 × 实例数；所有方案都是静态【估算】权重）：');
  for (const s of ['estimated', 'occurrence', 'lowerBound']) {
    L.push(`- **${results.methodology.weights[s].label}【估算】**：\`${results.methodology.weights[s].formula}\``);
  }
  L.push('');
  L.push('`tagShapeKey` 只含 tag 序列、忽略静态 class，仅作旧口径虚高对照。实证例：皇战 `<span class="rarity">` 与 `<span class="key">` 的 `tagShapeKey` 都是 `root(span())`，而 `componentShapeKey` 不同（`span.rarity` vs `span.key`）；`<div class="detail-stat">` 与 `<div class="result-stat">` 同为 `root(div(span(),b()))`，`componentShapeKey` 也不同。');
  L.push('');

  const renderCoverageTable = (title, coverageByKey) => {
    L.push(`### ${title}`);
    L.push('');
    L.push('| 统计口径 | 组数 | 主估算【估算】 Top-10 / Top-20 / Top-50 | 静态出现次数不加循环外推【估算】 Top-10 / Top-20 / Top-50 | 保守循环下界=1【估算】 Top-10 / Top-20 / Top-50 |');
    L.push('|---|---:|---|---|---|');
    for (const kt of ['templateSourceId', 'componentShapeKey', 'tagShapeKey']) {
      const c = coverageByKey[kt];
      const tagNote = kt === 'templateSourceId' ? '（统一门口径）' : kt === 'tagShapeKey' ? '（旧口径虚高对照）' : '（组件形态对照）';
      L.push(`| \`${kt}\`${tagNote} | ${c.estimated.groupCount} | ${pct(c.estimated.coverage['10'])} / ${pct(c.estimated.coverage['20'])} / **${pct(c.estimated.coverage['50'])}** | ${pct(c.occurrence.coverage['10'])} / ${pct(c.occurrence.coverage['20'])} / ${pct(c.occurrence.coverage['50'])} | ${pct(c.lowerBound.coverage['10'])} / ${pct(c.lowerBound.coverage['20'])} / ${pct(c.lowerBound.coverage['50'])} |`);
    }
    L.push('');
  };

  for (const g of results.games) renderCoverageTable(`\`${g.id}\` 三种口径覆盖率【估算】`, g.coverageByKey);
  renderCoverageTable('合并池（templateSourceId 跨游戏加 gameId 前缀）【估算】', results.overall.coverageByKey);

  L.push('### 非饱和集中度对照（避免 Top-50 组数不足时误读）');
  L.push('');
  L.push('当某口径组数 ≤50 时，Top-50 覆盖率机械等于 100%。下表用保守下界权重【估算】展示 Top-1/Top-5 组占比与覆盖 60%/80% 权重所需的最少组数：');
  L.push('');
  L.push('| 游戏 | 口径 | 组数 | Top-1 占比【估算】 | Top-5 占比【估算】 | 覆盖 60% 需组数【估算】 | 覆盖 80% 需组数【估算】 |');
  L.push('|---|---|---:|---:|---:|---:|---:|');
  for (const g of results.games) {
    for (const kt of ['templateSourceId', 'componentShapeKey']) {
      const c = g.coverageByKey[kt].lowerBound.concentration;
      L.push(`| \`${g.id}\` | \`${kt}\` | ${c.groupCount} | ${pct(c.top1Share)} | ${pct(c.top5Share)} | ${c.nToCover60} | ${c.nToCover80} |`);
    }
  }
  L.push('');

  L.push('## 3. CSS 外部依赖与回退规则实证');
  L.push('');
  L.push(`主口径：${results.methodology.cssDeps}`);
  L.push('');
  L.push('| 游戏 | CSS 规则数（@media 内 / 总规则） | @keyframes 数（跳过帧块） | 平均外部依赖项数（主口径 / 原始含*重置） | 含伪元素占比（主口径 / 原始） | 含 nth-child 占比 | 含外部祖先类占比 | 含 body.*/html.* 根状态类占比 | 有保守匹配 CSS 规则占比 |');
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const g of results.games) {
    const s = g.cssSummary;
    L.push(`| \`${g.id}\` | ${s.totalRules}（${s.mediaRuleCount}） | ${s.keyframesCount}（${s.keyframeFrameBlocksSkipped} 帧块） | ${s.avgExternalDepsPerTemplate} / ${s.rawConservative.avgExternalDepsPerTemplate} | ${pct(s.withPseudoElementRatio)} / ${pct(s.rawConservative.withPseudoElementRatio)} | ${pct(s.withNthChildRatio)} | ${pct(s.withExternalAncestorRatio)} | ${pct(s.withRootStateClassRatio)} | ${pct(s.withMatchedCssRuleRatio)} |`);
  }
  L.push('');
  L.push('`+`/`~` 兄弟选择器与 `:has(` 实证计数（基于剥离注释后的选择器解析；`2n+1` 与 `calc(100% + ...)` 不算兄弟组合器）：');
  L.push('');
  L.push('| 游戏 | `+` 相邻兄弟组合器次数（规则数） | `~` 一般兄弟组合器次数（规则数） | `:has(` 出现次数（规则数 / 选择器数） | 实际例子 |');
  L.push('|---|---:|---:|---:|---|');
  for (const g of results.games) {
    const ss = g.cssSummary.siblingSelectors;
    const hs = g.cssSummary.hasSelector;
    const ex = [...ss.plusExamples.slice(0, 2), ...ss.tildeExamples.slice(0, 2), ...hs.examples.slice(0, 2)];
    L.push(`| \`${g.id}\` | ${ss.adjacentPlusCount}（${ss.plusRuleCount}） | ${ss.generalTildeCount}（${ss.tildeRuleCount}） | ${hs.occurrences}（${hs.ruleCount} / ${hs.selectorCount}） | ${ex.length ? ex.map((e) => `\`${escCell(e)}\``).join('<br>') : '无'} |`);
  }
  L.push('');
  L.push('回退规则含义：若组件 IR 采用单实例快照或拍平节点方案，`+`/`~` 兄弟组合器与 `:has()` 依赖节点间关系，不能简单靠单实例 class 还原。上述实证数字直接来自各游戏生产 CSS；即使计数为 0，也需结合 `:nth-child`、伪元素与外部祖先/状态类结论判断（注意：CSS 中部分 `:nth-child` 作用于宿主根 class，如 `.hand .card:nth-child(n)`，本报告通过 `hostContext` 做了保守纳入，但运行时是否真正命中仍须 M0b 验证）。外部祖先类占比在纯 tag 保守口径下偏高，原因是片段内部的裸 `<span>`/`<b>` 可匹配大量 `.外部容器 span` 后代选择器，属于「静态可能性上界」而非实际命中；实际外部祖先依赖应以 M0b 挂载点与 computed style 采样为准。');
  L.push('');

  L.push('## 4. Top 源码模板 ID 清单（③，默认 Top-30，按 templateSourceId 主估算权重排序）');
  L.push('');
  L.push('槽位缩写：`T`=TextSlot、`A`=AttrSlot、`C`=ClassSlot、`S`=StyleSlot、`F`=FragmentSlot。节点数与实例数均为【估算】；覆盖节点估算依次给出主估算 / 静态出现次数 / 保守循环下界=1 三档（对应敏感性区间）。');
  L.push('');
  for (const g of results.games) {
    L.push(`### \`${g.id}\`（共有 ${g.topTemplatesTotalAvailable} 个源码 HTML 模板片段，本表列出 ${g.topTemplates.length} 个${g.topTemplatesTotalAvailable > g.topListLimit ? `，前 ${g.topListLimit}` : '，不足 30 全部列出'}）`);
    L.push('');
    L.push('| 排名 | templateSourceId（位置） | 骨架元素数 | 估算实例数与依据【估算】 | 覆盖节点估算【估算】（主 / 出现次数 / 下界=1） | 槽位数（T/A/C/S/F） | 外部依赖数（非基线） | 伪元素数 | loopBound 与来源（含证据行） |');
    L.push('|---:|---|---:|---|---|---:|---:|---:|---|');
    for (const t of g.topTemplates) {
      L.push(`| ${t.rank} | \`${escCell(t.templateSourceId)}\` | ${t.skeletonElementCount} | ${t.estimatedInstances}（${escCell(t.instanceEstimateBasis.replace('【估算】', ''))}） | ${t.estimatedNodes} / ${t.occurrenceNodes} / ${t.lowerBoundNodes} | ${escCell(slotsText(t.slotCounts))} | ${t.externalDepsCount}（规则 ${t.externalDeps.matchedRuleCount}） | ${t.pseudoElementCount} | ${escCell(loopBoundBrief(t))} |`);
    }
    L.push('');

    const interestingVar = g.componentShapes
      .flatMap((cs) => cs.variationEvidence.map((v) => ({ cs, v })))
      .filter(({ v }) => v.arrayElementVariation.length || v.branchOrInlineLiterals.filter(Boolean).length)
      .slice(0, 6);
    if (interestingVar.length) {
      L.push(`\`${g.id}\` 第 k 个实例间分化字段的静态证据示例：`);
      for (const { cs, v } of interestingVar) {
        let detail = '';
        if (v.arrayElementVariation.length) {
          const ae = v.arrayElementVariation[0];
          detail = `数组元素取样 \`${escCell(ae.field)}\`：${ae.literalValueCount}/${ae.totalLoopElements} 个元素含字面值，${ae.distinctValueCount} 个不同值，样例 ${ae.sampleValues.map((s) => JSON.stringify(s)).join('、')}`;
        } else {
          detail = `内联字符串字面量（三元分支/默认值等）：${v.branchOrInlineLiterals.map((s) => JSON.stringify(s)).join('、')}`;
        }
        L.push(`- 形态 \`${cs.componentShapeSignature.slice(0, 80)}\` 槽位 \`${escCell(v.expr)}\`（${v.slotType}）：${escCell(detail)}`);
      }
      L.push('');
    }
  }

  L.push('## 5. M0a 静态预判结论（④，统一门）');
  L.push('');
  L.push('统一门规则：**最保守权重口径**（三组权重方案中 Top-50 `templateSourceId` 覆盖率的最小值）**≥60%** 判 `静态支持继续组件 IR（待 M0b 运行时验证）`，**<50%** 判 `建议收缩为 reconcile+实例合批轻量路线`，**50–60%** 判 `灰区需权衡`。阈值判断使用未四舍五入比值。同时给出 `componentShapeKey` 口径对照。');
  L.push('');
  L.push('| 游戏 / 范围 | Top-50 templateSourceId 三组权重覆盖率（主估算 / 出现次数 / 下界=1）【估算】 | 最保守 Top-50 覆盖率【估算】（达到最小的方案） | templateSourceId 统一门判定 | componentShapeKey 最保守 Top-50 对照【估算】（同阈值对照判定） |');
  L.push('|---|---|---|---|---|');

  const renderConclusionRow = (label, c) => {
    const w = c.weightSchemeTop50TemplateSourceId;
    const cc = c.componentShapeKeyComparison;
    L.push(`| ${label} | ${pct(w.estimated)} / ${pct(w.occurrence)} / ${pct(w.lowerBound)} | **${pct(c.mostConservativeTop50TemplateSourceId)}**（${c.minWeightSchemes.map((s) => `\`${s}\``).join(', ')}） | **${escCell(c.verdict)}**（\`${c.verdictCode}\`） | ${pct(cc.mostConservativeTop50)}（${escCell(cc.referenceVerdictIfAppliedSameThresholds)}） |`);
  };

  for (const g of results.games) renderConclusionRow(`\`${g.id}\``, g.m0aConclusion);
  renderConclusionRow('**合并池 overall**', results.overall.m0aConclusion);
  L.push('');

  L.push('### 诚实解读与逐游戏结论');
  L.push('');
  for (const g of results.games) {
    const c = g.m0aConclusion;
    const conc = c.nonSaturatedReference.templateSourceId;
    const nlRatio = pct(g.innerHtmlStats.nonLiteralShareOfNonEmpty);
    L.push(`- **\`${g.id}\`**：统一门机械判定为 **${c.verdict}**（最保守 Top-50 \`templateSourceId\` 覆盖率 ${pct(c.mostConservativeTop50TemplateSourceId)}）。但必须注意：该游戏 \`templateSourceId\` 源码模板组数只有 ${c.saturation.templateSourceIdGroupCount} 个${c.saturation.templateSourceIdTop50Saturated ? '（≤50，Top-50 已囊括全部源码模板组，故 Top-50=100% 属于组数饱和而非运行集中）' : ''}；非饱和对照下最保守 Top-10 / Top-20 覆盖率分别为 ${pct(c.mostConservativeTop10TemplateSourceId)} / ${pct(c.mostConservativeTop20TemplateSourceId)}【估算】，保守下界权重下 Top-1/Top-5 组占比分别为 ${pct(conc.top1Share)} / ${pct(conc.top5Share)}，覆盖 60% 权重最少需 ${conc.nToCover60} 个源码模板组、覆盖 80% 最少需 ${conc.nToCover80} 个。非空 innerHTML 中非字面量占比 ${nlRatio}，\`createElement\` 调用 ${g.contextStats.createElementCount} 处、入口 HTML 静态元素 ${Object.values(g.contextStats.staticHtmlElementCounts).reduce((a, b) => a + b, 0)} 个（后两者不在 innerHTML 分母内）。因此该机械判定**不构成单独推进组件 IR 的充分证据**，应与 Top-10/20、componentShapeKey 对照及 M0b 运行时全量 DOM 采样合并决策。`);
  }
  const oc = results.overall.m0aConclusion;
  L.push(`- **总体合并池**：统一门机械判定为 **${oc.verdict}**（最保守 Top-50 \`templateSourceId\` 覆盖率 ${pct(oc.mostConservativeTop50TemplateSourceId)}，组数 ${oc.saturation.templateSourceIdGroupCount}）；非饱和最保守 Top-10 / Top-20 覆盖率分别为 ${pct(oc.mostConservativeTop10TemplateSourceId)} / ${pct(oc.mostConservativeTop20TemplateSourceId)}【估算】；逐游戏分布：支持组件 IR ${oc.perGameVerdictCounts['continue-component-ir']} 款、灰区 ${oc.perGameVerdictCounts['gray-zone']} 款、建议收缩 ${oc.perGameVerdictCounts['shrink-to-reconcile-batching']} 款。合并池同样存在 Top-50 组数饱和度，且各游戏 innerHTML 覆盖的 DOM 份额与非字面量比例差异很大，建议按游戏分别决策并以 M0b 实测为最终门禁。`);
  L.push('');

  L.push('## 6. 方法局限说明（必读）');
  L.push('');
  for (const l of results.methodology.limitations) L.push(`- ${l}`);
  L.push('- **M0b 必测项**：用运行时 MutationObserver 记录真实插入/更新的 DOM 子树与节点数，用调用栈采样归因到源码模板位置（映射 sourcemap 或包装 innerHTML setter / insertAdjacentHTML / createElement），按界面真实路径（菜单、对局、结算、弹窗等）与多尺寸采样，得出真实实例数权重下的 Top-N 覆盖率；重点复核本报告标记的非字面量点（见第 1 节位置）与 `html-helper` 动态参数、跨文件 helper 模板复用（如一个卡片 innerHTML 模板同时服务手牌/收藏/卡组槽，静态未把各调用循环相乘而按静态出现次数保守计入）。');
  L.push('- **git 版本说明**：报告中的 commit 为只读 `git -C <gameDir> rev-parse HEAD` 输出；若「源码目录工作区状态」列显示有未提交改动，则分析源码包含工作区未提交内容，不完全等于该 SHA（本审计中 boxhead 若有 `M demo/game-demo.js` 属于已排除的打包产物，源码目录干净状态以表格列为准）。');
  L.push('');

  return L.join('\n');
}

export function writeReports(results, outDir) {
  const targetDir = path.resolve(outDir || DEFAULT_OUT_DIR);
  fs.mkdirSync(targetDir, { recursive: true });
  const jsonPath = path.join(targetDir, 'm0a-results.json');
  const mdPath = path.join(targetDir, 'M0A-REPORT.md');
  const jsonText = `${JSON.stringify(results, null, 2)}\n`;
  const mdText = `${buildMarkdownReport(results).replace(/\n{3,}/g, '\n\n')}\n`;
  fs.writeFileSync(jsonPath, jsonText, 'utf8');
  fs.writeFileSync(mdPath, mdText, 'utf8');
  return {
    jsonPath,
    mdPath,
    jsonBytes: Buffer.byteLength(jsonText, 'utf8'),
    mdBytes: Buffer.byteLength(mdText, 'utf8'),
  };
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log([
      'M0a 模板源码静态分析',
      '用法：node tools/m0/analyze.mjs [--games id1,id2] [--games-root <dir>] [--out <dir>] [--top 10,20,50] [--top-list 30]',
      `默认：--games ${DEFAULT_GAMES.join(',')}，--out ${DEFAULT_OUT_DIR}，--top 10,20,50（自动并入 10/20/50 供统一门），Top 明细默认 30 条（--top-list 可改）`,
    ].join('\n'));
    return null;
  }

  const results = runAnalysis({
    games: opts.games,
    gamesRoot: opts.gamesRoot,
    topCutoffs: opts.topCutoffs,
    topListSize: opts.topListSize,
    generatedAt: opts.generatedAt,
  });
  const written = writeReports(results, opts.out);

  console.log(`[M0a] gamesRoot = ${results.gamesRoot}`);
  console.log(`[M0a] generatedAt = ${results.generatedAt}（同日重复运行字节一致）`);
  for (const g of results.games) {
    const s = g.innerHtmlStats;
    const c = g.m0aConclusion;
    console.log(`[M0a] ${g.id}: innerHTML=${s.innerHtmlAssignmentCount}（清空 ${s.innerHtmlEmptyClearCount} / 可还原 ${s.innerHtmlExtractedCount} / 非字面量 ${s.innerHtmlNonLiteralCount}），模板片段=${s.htmlFragmentCount}，最保守 Top-50 templateSourceId=${(c.mostConservativeTop50TemplateSourceId * 100).toFixed(2)}% -> ${c.verdict}`);
  }
  console.log(`[M0a] 已写入：${written.jsonPath}（${written.jsonBytes} B）`);
  console.log(`[M0a] 已写入：${written.mdPath}（${written.mdBytes} B）`);
  return { results, written };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`[M0a] 分析失败：${err && err.message ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
