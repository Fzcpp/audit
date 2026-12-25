import { KNOWN_GAME_IDS, validateOptInConfig } from '../../src/opt-in/config.mjs';
import { deriveRuntimeTemplateId, planOptInConfig } from './planner-core.mjs';

export const GAME_PLAN_VERSION = 'opt-in-game-plan-v1';
export const GAME_PLAN_STATIC_ONLY_STATEMENT = '本计划仅基于只读 reports/m0a 与 reports/m0b 静态数据生成 opt-in 配置，未在任何真游戏页面与 Chrome 原版同源码双跑，不代表 M2 P0 行为对拍 100%、windowValid 性能计时或 9 款游戏 pageerror=0 硬门通过';

const PLANNER_TEMPLATE_FIELDS = Object.freeze([
  'templates',
  'templateDescriptors',
  'descriptors',
  'air1Manifest',
  'air1Descriptors',
  'manifest',
]);

function compareCodeUnit(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyTrimmed(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim();
}

function toNonNegNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function hasAbsolutePathLike(value) {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (/^[A-Za-z]:[\\/]/.test(v) || /^file:\/\//i.test(v) || v.startsWith('/') || v.startsWith('\\')) return true;
  return /:(?:[A-Za-z]:)?[\\/]/.test(v) || /:\/\//.test(v);
}

function assertGameId(gameId) {
  if (typeof gameId !== 'string' || gameId.trim() === '') {
    throw new Error(`缺少 gameId：游戏级 opt-in 计划必须指定 KNOWN_GAME_IDS 中的 gameId（${KNOWN_GAME_IDS.join(', ')}）`);
  }
  if (!KNOWN_GAME_IDS.includes(gameId)) {
    throw new Error(`未知 gameId '${gameId}'，必须属于 KNOWN_GAME_IDS（${KNOWN_GAME_IDS.join(', ')}）`);
  }
}

function resolveM0aGame(m0aReport, gameId) {
  if (m0aReport === undefined || m0aReport === null) {
    throw new Error(`夹具缺失：未提供只读 M0a 报告（reports/m0a/m0a-results.json，m0aReport），无法为 '${gameId}' 生成游戏级 opt-in 静态计划`);
  }
  if (!isPlainObject(m0aReport) || !Array.isArray(m0aReport.games)) {
    throw new Error(`M0a 报告夹具格式非法：缺少 games 数组（reports/m0a/m0a-results.json）`);
  }
  const game = m0aReport.games.find((g) => isPlainObject(g) && (g.id === gameId || g.gameId === gameId));
  if (!game) {
    const available = m0aReport.games
      .map((g) => (isPlainObject(g) ? (typeof g.id === 'string' ? g.id : (typeof g.gameId === 'string' ? g.gameId : null)) : null))
      .filter((x) => typeof x === 'string')
      .sort(compareCodeUnit);
    throw new Error(`夹具缺失：M0a 报告缺少游戏 '${gameId}' 的数据（reports/m0a/m0a-results.json；现有游戏: ${available.join(', ') || '无'}），拒绝臆造组件`);
  }
  return game;
}

function resolveM0bReports(input, options, gameId) {
  let raw = options.m0bReports !== undefined ? options.m0bReports : input.m0bReports;
  if (raw === undefined && input.m0bReport !== undefined) raw = [input.m0bReport];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`夹具缺失：未提供只读 M0b 运行时采样报告（reports/m0b/runtime-${gameId}.json，m0bReports），无法为 '${gameId}' 生成游戏级 opt-in 静态计划`);
  }
  const matched = [];
  const seenGames = [];
  for (const report of raw) {
    if (!isPlainObject(report)) {
      throw new Error(`M0b 报告夹具格式非法：报告不是普通对象（reports/m0b/runtime-${gameId}.json）`);
    }
    const gid = typeof report.game === 'string'
      ? report.game
      : (isPlainObject(report.attribution) && typeof report.attribution.m0aIndexGameId === 'string' ? report.attribution.m0aIndexGameId : undefined);
    if (typeof gid === 'string') seenGames.push(gid);
    if (gid === gameId) matched.push(report);
  }
  if (matched.length === 0) {
    throw new Error(`夹具缺失：M0b 报告中没有游戏 '${gameId}' 的运行时采样（reports/m0b/runtime-${gameId}.json；已提供报告游戏: ${Array.from(new Set(seenGames)).sort(compareCodeUnit).join(', ') || '未知'}），拒绝臆造运行时组件`);
  }
  for (const report of matched) {
    if (!isPlainObject(report.attribution) || !Array.isArray(report.attribution.templateGroups)) {
      throw new Error(`M0b 报告夹具格式非法：attribution.templateGroups 缺失或不是数组（reports/m0b/runtime-${gameId}.json）`);
    }
  }
  return matched;
}

function canonicalGroupKey(group) {
  if (!isPlainObject(group)) return '';
  return JSON.stringify([
    typeof group.componentShapeKey === 'string' ? group.componentShapeKey : '',
    Array.isArray(group.templateSourceIds) ? group.templateSourceIds.map((x) => String(x)) : [],
    group.runtimeNodes,
    group.runtimeInstances,
    group.runtimeInstancesByTier,
  ]);
}

function collectM0bEvidence(reports) {
  const bySource = new Map();
  let templateGroupCount = 0;
  let observedTemplateGroupCount = 0;
  let allFlowOk = reports.length > 0;
  let caveatCount = 0;

  for (const report of reports) {
    if (!isPlainObject(report.samplingScope) || report.samplingScope.flowOk !== true) allFlowOk = false;
    if (isPlainObject(report.samplingScope) && Array.isArray(report.samplingScope.caveats)) caveatCount += report.samplingScope.caveats.length;
    const groups = report.attribution.templateGroups
      .filter((g) => isPlainObject(g))
      .slice()
      .sort((a, b) => compareCodeUnit(canonicalGroupKey(a), canonicalGroupKey(b)));
    for (const group of groups) {
      templateGroupCount += 1;
      const nodes = toNonNegNumber(group.runtimeNodes);
      const instances = toNonNegNumber(group.runtimeInstances);
      if (nodes > 0 || instances > 0) observedTemplateGroupCount += 1;
      const shapeKey = isNonEmptyTrimmed(group.componentShapeKey) ? group.componentShapeKey : null;
      const tiers = isPlainObject(group.runtimeInstancesByTier) ? group.runtimeInstancesByTier : {};
      const exact = toNonNegNumber(tiers.exactComponent);
      const ext = toNonNegNumber(tiers.componentExtension);
      const rawIds = Array.isArray(group.templateSourceIds) ? group.templateSourceIds : [];
      const sourceIds = Array.from(new Set(rawIds.filter((id) => isNonEmptyTrimmed(id)))).sort(compareCodeUnit);
      for (const sid of sourceIds) {
        if (hasAbsolutePathLike(sid)) {
          throw new TypeError(`M0b 报告 templateSourceId 含绝对路径样式文本（${sid}），拒绝写入游戏级计划`);
        }
        const cur = bySource.get(sid) || {
          templateSourceId: sid,
          runtimeNodes: 0,
          runtimeInstances: 0,
          exactComponentInstances: 0,
          componentExtensionInstances: 0,
          shapeKeys: [],
        };
        cur.runtimeNodes += nodes;
        cur.runtimeInstances += instances;
        cur.exactComponentInstances += exact;
        cur.componentExtensionInstances += ext;
        if (shapeKey && !cur.shapeKeys.includes(shapeKey)) cur.shapeKeys.push(shapeKey);
        bySource.set(sid, cur);
      }
    }
  }
  for (const entry of bySource.values()) entry.shapeKeys.sort(compareCodeUnit);
  return { bySource, templateGroupCount, observedTemplateGroupCount, allFlowOk, caveatCount };
}

function collectM0aStatic(game) {
  const bySource = new Map();
  const lists = [];
  if (Array.isArray(game.topTemplates)) lists.push(game.topTemplates);
  if (Array.isArray(game.childTemplates)) lists.push(game.childTemplates);
  for (const list of lists) {
    for (const t of list) {
      if (!isPlainObject(t) || !isNonEmptyTrimmed(t.templateSourceId)) continue;
      if (hasAbsolutePathLike(t.templateSourceId)) {
        throw new TypeError(`M0a 报告 templateSourceId 含绝对路径样式文本（${t.templateSourceId}），拒绝写入游戏级计划`);
      }
      const cur = bySource.get(t.templateSourceId) || {
        templateSourceId: t.templateSourceId,
        estimatedNodes: 0,
        estimatedInstances: 0,
        slotTotal: 0,
        shapeKeys: [],
      };
      cur.estimatedNodes = Math.max(cur.estimatedNodes, toNonNegNumber(t.estimatedNodes));
      cur.estimatedInstances = Math.max(cur.estimatedInstances, toNonNegNumber(t.estimatedInstances));
      cur.slotTotal = Math.max(cur.slotTotal, toNonNegNumber(t.slotTotal));
      if (isNonEmptyTrimmed(t.componentShapeKey) && !cur.shapeKeys.includes(t.componentShapeKey)) {
        cur.shapeKeys.push(t.componentShapeKey);
      }
      bySource.set(t.templateSourceId, cur);
    }
  }
  for (const entry of bySource.values()) entry.shapeKeys.sort(compareCodeUnit);
  return {
    bySource,
    topTemplateCount: Array.isArray(game.topTemplates) ? game.topTemplates.length : 0,
    childTemplateCount: Array.isArray(game.childTemplates) ? game.childTemplates.length : 0,
  };
}

function isDescriptorLike(value) {
  return isPlainObject(value) && isNonEmptyTrimmed(value.templateSourceId);
}

function collectDescriptorRecords(value, gameId, out, seen, depth = 0) {
  if (value === null || typeof value !== 'object' || depth > 8) return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectDescriptorRecords(item, gameId, out, seen, depth + 1);
    return;
  }
  if (!isPlainObject(value)) return;
  if (isDescriptorLike(value)) {
    const recGame = typeof value.gameId === 'string' ? value.gameId : undefined;
    if (recGame === undefined || recGame === gameId) out.push(value);
    return;
  }
  if (Array.isArray(value.templates)) collectDescriptorRecords(value.templates, gameId, out, seen, depth + 1);
  if (Array.isArray(value.descriptors)) collectDescriptorRecords(value.descriptors, gameId, out, seen, depth + 1);
  if (Array.isArray(value.games)) {
    for (const g of value.games) {
      if (!isPlainObject(g)) continue;
      const gid = typeof g.gameId === 'string' ? g.gameId : (typeof g.id === 'string' ? g.id : undefined);
      if (gid === undefined || gid === gameId) {
        if (Array.isArray(g.templates)) collectDescriptorRecords(g.templates, gameId, out, seen, depth + 1);
        if (Array.isArray(g.descriptors)) collectDescriptorRecords(g.descriptors, gameId, out, seen, depth + 1);
      }
    }
  }
  for (const key of Object.keys(value).sort(compareCodeUnit)) {
    if (key === 'templates' || key === 'descriptors' || key === 'games' || key === 'slots'
      || key === 'variationEvidence' || key === 'defaultBytes' || key === 'states' || key === 'bridgeOptions') continue;
    const item = value[key];
    if (KNOWN_GAME_IDS.includes(key)) {
      if (key === gameId) collectDescriptorRecords(item, gameId, out, seen, depth + 1);
      continue;
    }
    if (Array.isArray(item) || isPlainObject(item)) collectDescriptorRecords(item, gameId, out, seen, depth + 1);
  }
}

function pickPreferredVariant(candidate, current) {
  const candDefault = candidate.variantKey === 'default' ? 0 : 1;
  const curDefault = current.variantKey === 'default' ? 0 : 1;
  if (candDefault !== curDefault) return candDefault < curDefault;
  return compareCodeUnit(candidate.runtimeTemplateId, current.runtimeTemplateId) < 0;
}

function buildDescriptorLookup(input, options, gameId) {
  const records = [];
  const seen = new Set();
  for (const field of PLANNER_TEMPLATE_FIELDS) {
    const value = options[field] !== undefined ? options[field] : input[field];
    if (value !== undefined && value !== null) collectDescriptorRecords(value, gameId, records, seen, 0);
  }
  const lookup = new Map();
  for (const rec of records) {
    const sourceId = rec.templateSourceId;
    const variantKey = isNonEmptyTrimmed(rec.variantKey) ? rec.variantKey : null;
    const runtimeTemplateId = deriveRuntimeTemplateId(rec);
    if (typeof runtimeTemplateId !== 'string' || runtimeTemplateId.trim() === '') {
      throw new TypeError(`模板描述符缺少可派生的 templateId（templateSourceId='${String(sourceId)}'）`);
    }
    if (hasAbsolutePathLike(runtimeTemplateId)) {
      throw new TypeError(`模板描述符 templateId 含绝对路径样式文本（${runtimeTemplateId}），拒绝写入游戏级计划`);
    }
    const entry = { templateSourceId: sourceId, variantKey, runtimeTemplateId };
    const prev = lookup.get(sourceId);
    if (!prev || pickPreferredVariant(entry, prev)) lookup.set(sourceId, entry);
  }
  return lookup;
}

function slugify(sourceId) {
  const slug = sourceId.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return slug.length > 0 ? slug : 'tpl';
}

function buildPlannerInput(input, options, gameId, matchedM0bReports, candidates) {
  const plannerInput = {
    gameId,
    candidates,
    m0aReport: options.m0aReport !== undefined ? options.m0aReport : input.m0aReport,
    m0bReports: matchedM0bReports,
  };
  for (const field of PLANNER_TEMPLATE_FIELDS) {
    const value = options[field] !== undefined ? options[field] : input[field];
    if (value !== undefined) plannerInput[field] = value;
  }
  for (const field of ['budget', 'enabled', 'enabledGames']) {
    const value = options[field] !== undefined ? options[field] : input[field];
    if (value !== undefined) plannerInput[field] = value;
  }
  return plannerInput;
}

export function planGameOptInConfig(input, options = {}) {
  const rootInput = isPlainObject(input) ? input : {};
  const opts = isPlainObject(options) ? options : {};
  const gameId = opts.gameId !== undefined ? opts.gameId : rootInput.gameId;
  assertGameId(gameId);

  const m0aGame = resolveM0aGame(opts.m0aReport !== undefined ? opts.m0aReport : rootInput.m0aReport, gameId);
  const matchedM0bReports = resolveM0bReports(rootInput, opts, gameId);

  const m0bEvidence = collectM0bEvidence(matchedM0bReports);
  const m0aStatic = collectM0aStatic(m0aGame);
  const descriptorLookup = buildDescriptorLookup(rootInput, opts, gameId);
  const descriptorsAvailable = descriptorLookup.size > 0;

  const allSources = Array.from(m0bEvidence.bySource.keys()).sort(compareCodeUnit);
  if (allSources.length === 0) {
    throw new Error(`组件缺失：游戏 '${gameId}' 的 M0b 报告 templateGroups 未提供任何组件模板源（templateSourceIds 为空），拒绝生成空配置`);
  }

  const observedSources = allSources.filter((sid) => {
    const ev = m0bEvidence.bySource.get(sid);
    return ev.runtimeNodes > 0 || ev.runtimeInstances > 0;
  });
  const pool = observedSources.length > 0 ? observedSources : allSources;
  const rankedSources = pool.slice().sort((a, b) => {
    const ea = m0bEvidence.bySource.get(a);
    const eb = m0bEvidence.bySource.get(b);
    const sa = m0aStatic.bySource.get(a) || { estimatedNodes: 0, slotTotal: 0 };
    const sb = m0aStatic.bySource.get(b) || { estimatedNodes: 0, slotTotal: 0 };
    return (eb.runtimeNodes - ea.runtimeNodes)
      || (eb.runtimeInstances - ea.runtimeInstances)
      || (sb.estimatedNodes - sa.estimatedNodes)
      || (sb.slotTotal - sa.slotTotal)
      || compareCodeUnit(a, b);
  });

  const rawMax = opts.maxComponents !== undefined ? opts.maxComponents : rootInput.maxComponents;
  let maxComponents = null;
  if (rawMax !== undefined && rawMax !== null) {
    if (!Number.isInteger(rawMax) || rawMax <= 0) throw new RangeError('maxComponents 必须是正整数');
    maxComponents = rawMax;
  }
  const selectedSources = maxComponents !== null ? rankedSources.slice(0, maxComponents) : rankedSources;

  const gameSlug = gameId.replace(/-/g, '_');
  const usedKeys = new Set();
  const candidates = [];
  const metaByKey = new Map();
  for (const sid of selectedSources) {
    const ev = m0bEvidence.bySource.get(sid);
    const stat = m0aStatic.bySource.get(sid) || { estimatedNodes: 0, estimatedInstances: 0, slotTotal: 0, shapeKeys: [] };
    const desc = descriptorLookup.get(sid) || null;
    const baseKey = `comp_${gameSlug}_${slugify(sid)}`;
    let componentKey = baseKey;
    let suffix = 2;
    while (usedKeys.has(componentKey)) {
      componentKey = `${baseKey}_${suffix}`;
      suffix += 1;
    }
    usedKeys.add(componentKey);
    const shapeKeys = Array.from(new Set([...stat.shapeKeys, ...ev.shapeKeys])).sort(compareCodeUnit);
    const candidate = desc
      ? { componentKey, gameId, templateId: desc.runtimeTemplateId, mode: 'auto' }
      : { componentKey, gameId, templateId: `m0a:${sid}`, mode: 'auto' };
    candidates.push(candidate);
    metaByKey.set(componentKey, {
      componentKey,
      templateSourceId: sid,
      componentShapeKey: shapeKeys[0] || null,
      runtimeNodes: ev.runtimeNodes,
      runtimeInstances: ev.runtimeInstances,
      exactComponentInstances: ev.exactComponentInstances,
      componentExtensionInstances: ev.componentExtensionInstances,
      estimatedNodes: stat.estimatedNodes,
      estimatedInstances: stat.estimatedInstances,
      m0aSlotTotal: stat.slotTotal,
      hasTemplateDescriptor: Boolean(desc),
    });
  }

  const probe = planOptInConfig(buildPlannerInput(rootInput, opts, gameId, matchedM0bReports, candidates), { gameId });
  const probeMappedByKey = new Map(probe.report.components.map((c) => [c.componentKey, c.mappedSlotCount]));

  let finalPlan = probe;
  let usableCandidates = candidates.slice();
  const skippedComponents = [];
  if (descriptorsAvailable) {
    usableCandidates = [];
    for (const cand of candidates) {
      const mapped = probeMappedByKey.get(cand.componentKey) || 0;
      if (mapped > 0) {
        usableCandidates.push(cand);
        continue;
      }
      const meta = metaByKey.get(cand.componentKey);
      skippedComponents.push({
        componentKey: cand.componentKey,
        templateSourceId: meta.templateSourceId,
        componentShapeKey: meta.componentShapeKey,
        runtimeNodes: meta.runtimeNodes,
        runtimeInstances: meta.runtimeInstances,
        mappedSlotCount: mapped,
        reasonCode: meta.hasTemplateDescriptor ? 'zero-mapped-slots' : 'template-descriptor-missing',
        reason: meta.hasTemplateDescriptor
          ? `模板描述符存在但没有任何槽位通过 AIR1 bridge 映射（mappedSlotCount=${mapped}），不写入 config.components`
          : `模板源 '${meta.templateSourceId}' 没有可用的模板描述符，无法映射真实槽位，不写入 config.components`,
      });
    }
    if (usableCandidates.length === 0) {
      throw new Error(`组件缺失：游戏 '${gameId}' 的 M0a/M0b 报告组件均无法映射到模板描述符槽位（mappedSlotCount=0），拒绝生成空壳组件配置`);
    }
    if (usableCandidates.length !== candidates.length) {
      finalPlan = planOptInConfig(buildPlannerInput(rootInput, opts, gameId, matchedM0bReports, usableCandidates), { gameId });
    }
  }
  skippedComponents.sort((a, b) => compareCodeUnit(a.componentKey, b.componentKey));

  const finalComponents = new Map(finalPlan.report.components.map((c) => [c.componentKey, c]));
  const ranking = usableCandidates.map((cand, index) => {
    const meta = metaByKey.get(cand.componentKey);
    const compReport = finalComponents.get(cand.componentKey) || null;
    const entry = finalPlan.config.components[cand.componentKey];
    return {
      rank: index + 1,
      componentKey: cand.componentKey,
      templateSourceId: meta.templateSourceId,
      componentShapeKey: meta.componentShapeKey,
      templateId: compReport ? compReport.templateId : null,
      templateResolvedBy: compReport ? compReport.templateResolvedBy : null,
      runtimeNodes: meta.runtimeNodes,
      runtimeInstances: meta.runtimeInstances,
      exactComponentInstances: meta.exactComponentInstances,
      componentExtensionInstances: meta.componentExtensionInstances,
      estimatedNodes: meta.estimatedNodes,
      estimatedInstances: meta.estimatedInstances,
      m0aSlotTotal: meta.m0aSlotTotal,
      observedAtRuntime: meta.runtimeNodes > 0 || meta.runtimeInstances > 0,
      mappedSlotCount: compReport ? compReport.mappedSlotCount : 0,
      mode: entry ? entry.mode : (compReport ? compReport.mode : null),
      l1Allowed: entry ? Boolean(entry.l1Allowed) : false,
    };
  });

  const resolvedSourceIds = usableCandidates
    .filter((c) => metaByKey.get(c.componentKey).hasTemplateDescriptor)
    .map((c) => metaByKey.get(c.componentKey).templateSourceId)
    .sort(compareCodeUnit);
  const unresolvedSourceIds = usableCandidates
    .filter((c) => !metaByKey.get(c.componentKey).hasTemplateDescriptor)
    .map((c) => metaByKey.get(c.componentKey).templateSourceId)
    .sort(compareCodeUnit);

  const evidenceScope = {
    kind: 'static-plan-only',
    staticPlanOnly: true,
    realGameChromeDualRun: false,
    browserVerified: false,
    hardGateEvaluated: false,
    hardGateClaim: 'none',
    statement: GAME_PLAN_STATIC_ONLY_STATEMENT,
    milestoneGateNote: 'M2 真游戏 opt-in 硬门（原版 Chrome 同源码 P0 100%、windowValid=true 冷卡组计时、9 款 pageerror=0）未在本计划中评估，静态计划不得作为硬门通过证据',
  };

  const gamePlan = {
    version: GAME_PLAN_VERSION,
    mode: 'static-game-level',
    sources: {
      m0a: {
        topTemplateCount: m0aStatic.topTemplateCount,
        childTemplateCount: m0aStatic.childTemplateCount,
        templateSourceIdCount: m0aStatic.bySource.size,
      },
      m0b: {
        reportCount: matchedM0bReports.length,
        templateGroupCount: m0bEvidence.templateGroupCount,
        observedTemplateGroupCount: m0bEvidence.observedTemplateGroupCount,
        componentTemplateSourceIdCount: m0bEvidence.bySource.size,
        allFlowOk: m0bEvidence.allFlowOk,
        caveatCount: m0bEvidence.caveatCount,
      },
      templateDescriptors: {
        available: descriptorsAvailable,
        descriptorSourceCount: descriptorLookup.size,
        resolvedTemplateSourceIds: resolvedSourceIds,
        unresolvedTemplateSourceIds: unresolvedSourceIds,
      },
    },
    selection: {
      strategy: observedSources.length > 0 ? 'm0b-runtime-observed' : 'm0b-template-groups-fallback',
      candidateSourceCount: allSources.length,
      observedSourceCount: observedSources.length,
      selectedCandidateCount: selectedSources.length,
      plannedComponentCount: usableCandidates.length,
      skippedComponentCount: skippedComponents.length,
      maxComponents,
      templateMapping: descriptorsAvailable ? 'template-descriptors' : 'm0a-derived-template-ids',
    },
    ranking,
    skippedComponents,
  };

  const result = {
    config: finalPlan.config,
    report: {
      ...finalPlan.report,
      evidenceScope,
      gamePlan,
    },
  };
  const cloned = JSON.parse(JSON.stringify(result));
  validateOptInConfig(cloned.config);
  return cloned;
}
