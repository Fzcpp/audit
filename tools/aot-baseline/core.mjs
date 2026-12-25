// CSS computed-style AOT baseline audit — pure core (no builtin-module imports).
// Static-audit classifier: pure data in, deterministic report out. No IO here;
// the thin CLI (audit.mjs) owns file access. Reuses frozen proof surfaces by
// read-only import: AIR1 descriptor flags (src/ir-loader load-template) and
// the template-matcher L1 admission predicate semantics (src/template-matcher
// selector checkL1Admission via createTemplateSelector).

export const AOT_BASELINE_SCHEMA_VERSION = 'aot-baseline-1';
export const CLASSIFICATIONS = Object.freeze(['CLONE_READY', 'NEEDS_DYNAMIC_SLOTS', 'DYNAMIC_ONLY']);
export const TEXT_SLOT_KINDS = Object.freeze(['text', 'TextSlot']);
export const DYNAMIC_SLOT_KINDS = Object.freeze(['state', 'visibility', 'listOrFragment', 'FragmentSlot', 'ClassSlot', 'progress', 'StyleSlot', 'builtinPseudoDraw']);

const SLOT_TYPES = ['TextSlot', 'AttrSlot', 'ClassSlot', 'StyleSlot', 'FragmentSlot'];
const DEFAULT_GAMES = ['clash-royale', 'boxhead', 'brick-breaker', 'sheep-sheep'];
const STATIC_ONLY_DISCLAIMER = '静态审计口径 != 浏览器运行时等价证明；M1 仍须完整 mountIR 像素/盒门（盒容差 ≤0.5px、像素四件套）后方可宣称可烘焙。';

function isObjectLike(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortStrings(list) {
  return Array.from(list).sort(codeUnitCompare);
}

function normalizeLf(text) {
  return String(text).replace(/\r\n?/g, '\n');
}

export function normalizeAuditText(text) {
  return normalizeLf(text);
}

function nonNegativeInt(value, label) {
  if (value === undefined || value === null) return 0;
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`aot-baseline: invalid ${label}=${value} (expected non-negative integer)`);
  }
  return value;
}

function slotCountOf(entry, key) {
  if (!isObjectLike(entry.slotCounts)) return 0;
  return nonNegativeInt(entry.slotCounts[key], `slotCounts.${key} for ${entry.templateSourceId || entry.templateId || 'unknown'}`);
}

function evidenceOf(entry) {
  return Array.isArray(entry.variationEvidence) ? entry.variationEvidence.filter(isObjectLike) : [];
}

function hasDynamicTextExpr(entry, counts) {
  if (counts.TextSlot > 0) return true;
  return evidenceOf(entry).some((e) => e.slotType === 'TextSlot');
}

function hasDynamicClass(entry, counts) {
  if (counts.ClassSlot > 0) return true;
  return evidenceOf(entry).some((e) => e.slotType === 'ClassSlot');
}

function hasDynamicStyle(entry, counts) {
  if (counts.StyleSlot > 0) return true;
  return evidenceOf(entry).some((e) => e.slotType === 'StyleSlot');
}

function hasDynamicFragment(entry, counts) {
  if (counts.FragmentSlot > 0) return true;
  return evidenceOf(entry).some((e) => e.slotType === 'FragmentSlot');
}

function hasDynamicAttr(entry, counts) {
  if (counts.AttrSlot > 0) return true;
  return evidenceOf(entry).some((e) => e.slotType === 'AttrSlot');
}

function exprKindReasons(entry) {
  const reasons = [];
  for (const e of evidenceOf(entry)) {
    const kind = typeof e.exprKind === 'string' ? e.exprKind : '';
    const slot = typeof e.slotType === 'string' ? e.slotType : 'Slot';
    if (kind) reasons.push(`${slot}:${kind}`);
  }
  return sortStrings(new Set(reasons));
}

function externalDepsOf(entry) {
  const deps = isObjectLike(entry.externalDeps) ? entry.externalDeps : {};
  return {
    matchedRuleCount: nonNegativeInt(deps.matchedRuleCount, 'externalDeps.matchedRuleCount'),
    externalAncestorClasses: Array.isArray(deps.externalAncestorClasses) ? deps.externalAncestorClasses.filter((x) => typeof x === 'string') : [],
    rootStateClasses: Array.isArray(deps.rootStateClasses) ? deps.rootStateClasses.filter((x) => typeof x === 'string') : [],
    nthChildSelectors: Array.isArray(deps.nthChildSelectors) ? deps.nthChildSelectors.filter((x) => typeof x === 'string') : [],
    cssVarsUsed: Array.isArray(deps.cssVarsUsed) ? deps.cssVarsUsed.filter((x) => typeof x === 'string') : [],
  };
}

function classifyTemplate(entry, air1Info, l1Probe) {
  const counts = {};
  for (const k of SLOT_TYPES) counts[k] = slotCountOf(entry, k);
  const slotTotal = nonNegativeInt(
    entry.slotTotal !== undefined ? entry.slotTotal : SLOT_TYPES.reduce((s, k) => s + counts[k], 0),
    'slotTotal',
  );
  const dynText = hasDynamicTextExpr(entry, counts);
  const dynClass = hasDynamicClass(entry, counts);
  const dynStyle = hasDynamicStyle(entry, counts);
  const dynFrag = hasDynamicFragment(entry, counts);
  const dynAttr = hasDynamicAttr(entry, counts);
  const structuralDynamic = dynClass || dynStyle || dynFrag;

  let classification;
  const reasons = [];
  if (structuralDynamic) {
    classification = 'DYNAMIC_ONLY';
    if (dynClass) reasons.push('dynamic-class-slot');
    if (dynStyle) reasons.push('dynamic-style-slot');
    if (dynFrag) reasons.push('dynamic-fragment-slot');
    if (dynText) reasons.push('dynamic-text-slot');
    if (dynAttr) reasons.push('dynamic-attr-slot');
  } else if (dynText || dynAttr) {
    classification = 'NEEDS_DYNAMIC_SLOTS';
    if (dynText) reasons.push('dynamic-text-slot');
    if (dynAttr) reasons.push('dynamic-attr-slot');
  } else {
    classification = 'CLONE_READY';
    reasons.push('static-clone-only');
  }
  for (const r of exprKindReasons(entry)) {
    if (!reasons.includes(r)) reasons.push(r);
  }
  reasons.sort(codeUnitCompare);

  const deps = externalDepsOf(entry);
  const isolationTextSlot = air1Info ? air1Info.textSlotCount > 0 && air1Info.allTextSlotsIsolated : false;
  const isolationState = !air1Info
    ? 'not-compiled'
    : air1Info.textSlotCount === 0
      ? 'no-text-slots'
      : air1Info.allTextSlotsIsolated
        ? 'isolated'
        : 'not-isolated';

  let l1Admission = 'not-probed';
  let l1Tier = null;
  if (l1Probe && typeof l1Probe === 'object') {
    l1Admission = l1Probe.admitted === true ? 'admitted' : l1Probe.admitted === false ? 'rejected' : 'not-probed';
    l1Tier = typeof l1Probe.tier === 'number' ? l1Probe.tier : null;
  }

  return {
    templateSourceId: typeof entry.templateSourceId === 'string' ? entry.templateSourceId : null,
    templateId: entry.templateId !== undefined ? entry.templateId : null,
    componentShapeKey: typeof entry.componentShapeKey === 'string' ? entry.componentShapeKey : null,
    componentShapeSignature: typeof entry.componentShapeSignature === 'string' ? entry.componentShapeSignature : null,
    fragmentKind: typeof entry.fragmentKind === 'string' ? entry.fragmentKind : null,
    skeletonElementCount: nonNegativeInt(entry.skeletonElementCount, 'skeletonElementCount'),
    slotCounts: counts,
    slotTotal,
    hasDynamicText: dynText,
    hasDynamicClass: dynClass,
    hasDynamicStyle: dynStyle,
    hasDynamicFragment: dynFrag,
    hasDynamicAttr: dynAttr,
    externalDepsCount: nonNegativeInt(entry.externalDepsCount, 'externalDepsCount'),
    externalDeps: {
      matchedRuleCount: deps.matchedRuleCount,
      externalAncestorClassCount: deps.externalAncestorClasses.length,
      rootStateClassCount: deps.rootStateClasses.length,
      nthChildSelectorCount: deps.nthChildSelectors.length,
      cssVarCount: deps.cssVarsUsed.length,
    },
    pseudoElementCount: nonNegativeInt(entry.pseudoElementCount, 'pseudoElementCount'),
    intrinsicWidthIsolation: {
      state: isolationState,
      textSlotCount: air1Info ? air1Info.textSlotCount : 0,
      isolatedTextSlotCount: air1Info ? air1Info.isolatedTextSlotCount : 0,
      allTextSlotsIsolated: isolationTextSlot,
      source: air1Info ? 'air1-descriptor' : 'm0a-only',
    },
    l1Admission,
    l1Tier,
    classification,
    reasons,
  };
}

function summarizeTemplates(templates) {
  const byClass = { CLONE_READY: 0, NEEDS_DYNAMIC_SLOTS: 0, DYNAMIC_ONLY: 0 };
  const slotTotals = { TextSlot: 0, AttrSlot: 0, ClassSlot: 0, StyleSlot: 0, FragmentSlot: 0 };
  let staticCloneNodes = 0;
  let totalNodes = 0;
  for (const t of templates) {
    byClass[t.classification] = (byClass[t.classification] || 0) + 1;
    for (const k of SLOT_TYPES) slotTotals[k] += t.slotCounts[k] || 0;
    totalNodes += t.skeletonElementCount;
    if (t.classification === 'CLONE_READY') staticCloneNodes += t.skeletonElementCount;
  }
  return {
    templateCount: templates.length,
    byClassification: byClass,
    slotTotals,
    skeletonNodeTotal: totalNodes,
    cloneReadySkeletonNodes: staticCloneNodes,
    cloneReadyShare: totalNodes > 0 ? Math.round((staticCloneNodes / totalNodes) * 1e6) / 1e6 : 0,
  };
}

function indexAir1BySourceId(air1DescriptorsByGame) {
  const index = new Map();
  if (!isObjectLike(air1DescriptorsByGame)) return index;
  for (const [gameId, descriptors] of Object.entries(air1DescriptorsByGame)) {
    if (!Array.isArray(descriptors)) continue;
    for (const d of descriptors) {
      if (!isObjectLike(d) || typeof d.templateSourceId !== 'string') continue;
      const slots = Array.isArray(d.slots) ? d.slots : [];
      const textSlots = slots.filter((s) => s && (s.type === 'text' || s.type === 'TextSlot' || s.kind === 'text'));
      const isolated = textSlots.filter((s) => s && s.intrinsicWidthIsolation === true).length;
      index.set(`${gameId}\n${d.templateSourceId}`, {
        nodeCount: nonNegativeInt(d.nodeCount, 'air1.nodeCount'),
        slotCount: slots.length,
        textSlotCount: textSlots.length,
        isolatedTextSlotCount: isolated,
        allTextSlotsIsolated: textSlots.length > 0 && isolated === textSlots.length,
        slotKinds: sortStrings(new Set(slots.map((s) => (s && typeof s.type === 'string' ? s.type : null)).filter(Boolean))),
      });
    }
  }
  return index;
}

function indexL1Probes(l1ProbesByGame) {
  const index = new Map();
  if (!isObjectLike(l1ProbesByGame)) return index;
  for (const [gameId, probes] of Object.entries(l1ProbesByGame)) {
    if (!isObjectLike(probes)) continue;
    for (const [sourceId, probe] of Object.entries(probes)) {
      index.set(`${gameId}\n${sourceId}`, probe);
    }
  }
  return index;
}

export function validateM0aReport(report, label) {
  const where = label || 'm0a report';
  if (!isObjectLike(report)) throw new TypeError(`aot-baseline: ${where} must be a JSON object`);
  if (!Array.isArray(report.games)) throw new TypeError(`aot-baseline: ${where} missing games[] array`);
  for (const g of report.games) {
    if (!isObjectLike(g) || typeof g.id !== 'string' || !g.id) {
      throw new TypeError(`aot-baseline: ${where} games[] entry missing string id`);
    }
    if (!Array.isArray(g.topTemplates)) {
      throw new TypeError(`aot-baseline: ${where} game ${g.id} missing topTemplates[] array`);
    }
    for (const t of g.topTemplates) {
      if (!isObjectLike(t) || typeof t.templateSourceId !== 'string' || !t.templateSourceId) {
        throw new TypeError(`aot-baseline: ${where} game ${g.id} has template without templateSourceId`);
      }
    }
  }
  return report;
}

export function validateCompiledIrManifest(manifest, label) {
  const where = label || 'compiled-ir manifest';
  if (!isObjectLike(manifest)) throw new TypeError(`aot-baseline: ${where} must be a JSON object`);
  if (!Array.isArray(manifest.games)) throw new TypeError(`aot-baseline: ${where} missing games[] array`);
  return manifest;
}

export function parseJsonInput(text, label) {
  const cleaned = normalizeAuditText(text);
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    throw new SyntaxError(`aot-baseline: invalid JSON in ${label || 'input'}: ${err.message}`);
  }
}

export function auditM0aReport(report, options) {
  const opts = isObjectLike(options) ? options : {};
  validateM0aReport(report, opts.label || 'm0a report');
  const air1Index = indexAir1BySourceId(opts.air1DescriptorsByGame);
  const l1Index = indexL1Probes(opts.l1ProbesByGame);
  const gamesRoot = typeof opts.gamesRoot === 'string' ? opts.gamesRoot : null;
  const siteMissing = isObjectLike(opts.siteMissingByGame) ? opts.siteMissingByGame : {};

  const games = [];
  const allTemplates = [];
  const requested = new Set(DEFAULT_GAMES);
  for (const g of report.games) {
    const gameId = g.id;
    const templates = g.topTemplates.map((entry) => {
      const key = `${gameId}\n${entry.templateSourceId}`;
      const air1Info = air1Index.get(key) || null;
      const l1Probe = l1Index.get(key) || null;
      return classifyTemplate(entry, air1Info, l1Probe);
    });
    templates.sort((a, b) => codeUnitCompare(String(a.templateSourceId), String(b.templateSourceId)));
    for (const t of templates) allTemplates.push({ gameId, ...t });
    const summary = summarizeTemplates(templates);
    games.push({
      gameId,
      requested: requested.has(gameId),
      artifactStatus: siteMissing[gameId] === true ? 'pending-missing-artifact' : 'present',
      gitCommit: typeof g.gitCommit === 'string' ? g.gitCommit : null,
      topTemplatesTotalAvailable: nonNegativeInt(g.topTemplatesTotalAvailable, 'topTemplatesTotalAvailable'),
      templatesAudited: templates.length,
      summary,
      templates,
    });
  }
  games.sort((a, b) => codeUnitCompare(a.gameId, b.gameId));
  allTemplates.sort((a, b) => codeUnitCompare(`${a.gameId}\n${a.templateSourceId}`, `${b.gameId}\n${b.templateSourceId}`));

  const totals = summarizeTemplates(allTemplates);
  return {
    schemaVersion: AOT_BASELINE_SCHEMA_VERSION,
    generatedAt: typeof opts.generatedAt === 'string' ? opts.generatedAt : 'deterministic',
    gamesRoot,
    inputs: {
      m0aReport: opts.m0aLabel || 'reports/m0a/m0a-results.json',
      compiledIrManifest: opts.manifestLabel || 'reports/compiled-ir/manifest.json',
      air1: opts.air1Label || 'reports/compiled-ir/bin/*.air1 (read-only descriptors)',
    },
    method: {
      classificationRules: [
        'DYNAMIC_ONLY: ClassSlot>0 或 StyleSlot>0 或 FragmentSlot>0（结构动态，纯克隆静态块无法表达）',
        'NEEDS_DYNAMIC_SLOTS: 仅 TextSlot/AttrSlot 动态（数据槽可表达，但非纯静态克隆）',
        'CLONE_READY: 五类槽均为 0（纯静态节点 + 外部 CSS 依赖计数，仅静态归纳口径）',
      ],
      intrinsicWidthIsolationSource: 'AIR1 descriptor slotFlags&0x01 via src/ir-loader load-template.mjs openTemplateDescriptors；无 AIR1 时记 not-compiled，不自创判定',
      l1AdmissionSource: 'src/template-matcher/selector.mjs createTemplateSelector checkL1Admission（entry.intrinsicWidthIsolation===true）只读探针结果',
      disclaimer: STATIC_ONLY_DISCLAIMER,
    },
    totals,
    games,
  };
}

function mdCell(value) {
  return String(value == null ? '' : value).replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

export function renderMarkdownReport(result) {
  if (!isObjectLike(result) || result.schemaVersion !== AOT_BASELINE_SCHEMA_VERSION) {
    throw new TypeError('aot-baseline: renderMarkdownReport expects an aot-baseline-1 result');
  }
  const lines = [];
  lines.push('# CSS computed-style AOT 基线审计（M127）');
  lines.push('');
  lines.push(`> 审计口径：${STATIC_ONLY_DISCLAIMER}`);
  lines.push(`> 数字由 \`tools/aot-baseline/audit.mjs\` 实时计算（确定性排序，禁止手改）。输入：M0a \`topTemplates\` + compiled-ir manifest + AIR1 描述符（只读）。`);
  lines.push('');
  lines.push(`- schema: \`${result.schemaVersion}\`；gamesRoot: \`${result.gamesRoot || '(none)'}\``);
  const t = result.totals;
  lines.push(`- 总模板: ${t.templateCount}；CLONE_READY ${t.byClassification.CLONE_READY}；NEEDS_DYNAMIC_SLOTS ${t.byClassification.NEEDS_DYNAMIC_SLOTS}；DYNAMIC_ONLY ${t.byClassification.DYNAMIC_ONLY}`);
  lines.push(`- 骨架节点: ${t.skeletonNodeTotal}（CLONE_READY 节点 ${t.cloneReadySkeletonNodes}，占比 ${t.cloneReadyShare}）`);
  lines.push(`- 槽合计: TextSlot ${t.slotTotals.TextSlot} / AttrSlot ${t.slotTotals.AttrSlot} / ClassSlot ${t.slotTotals.ClassSlot} / StyleSlot ${t.slotTotals.StyleSlot} / FragmentSlot ${t.slotTotals.FragmentSlot}`);
  lines.push('');
  lines.push('## 逐游戏汇总');
  lines.push('');
  lines.push('| 游戏 | 模板数 | CLONE_READY | NEEDS_DYNAMIC_SLOTS | DYNAMIC_ONLY | 标记 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | --- |');
  for (const g of result.games) {
    lines.push(`| ${mdCell(g.gameId)} | ${g.summary.templateCount} | ${g.summary.byClassification.CLONE_READY} | ${g.summary.byClassification.NEEDS_DYNAMIC_SLOTS} | ${g.summary.byClassification.DYNAMIC_ONLY} | ${mdCell(g.artifactStatus)} |`);
  }
  lines.push('');
  lines.push('## 逐模板明细');
  lines.push('');
  lines.push('| 游戏 | templateSourceId | 节点 | 槽 (T/A/C/S/F) | 分类 | intrinsicWidthIsolation | L1 | 外部依赖 |');
  lines.push('| --- | --- | ---: | --- | --- | --- | --- | ---: |');
  for (const g of result.games) {
    for (const tpl of g.templates) {
      const sc = tpl.slotCounts;
      lines.push(`| ${mdCell(g.gameId)} | ${mdCell(tpl.templateSourceId)} | ${tpl.skeletonElementCount} | ${sc.TextSlot}/${sc.AttrSlot}/${sc.ClassSlot}/${sc.StyleSlot}/${sc.FragmentSlot} | ${tpl.classification} | ${tpl.intrinsicWidthIsolation.state} | ${tpl.l1Admission} | ${tpl.externalDepsCount} |`);
    }
  }
  lines.push('');
  lines.push('## 分类规则');
  lines.push('');
  for (const r of result.method.classificationRules) lines.push(`- ${r}`);
  lines.push(`- intrinsicWidthIsolation 来源: ${result.method.intrinsicWidthIsolationSource}`);
  lines.push(`- L1 准入来源: ${result.method.l1AdmissionSource}`);
  lines.push('');
  lines.push(`结论边界: ${STATIC_ONLY_DISCLAIMER}`);
  lines.push('');
  return normalizeAuditText(lines.join('\n')) + '\n';
}

export function stableJsonStringify(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}
