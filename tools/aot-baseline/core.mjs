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
const M0A_SCHEMA_VERSION = 'm0a-static-1';
const MANIFEST_SCHEMA_VERSION = 'compiled-ir-manifest-1';
const GIT_COMMIT_RE = /^[0-9a-f]{40}$/;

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
  const label = `slotCounts.${key} for ${entry.templateSourceId || entry.templateId || 'unknown'}`;
  if (!isObjectLike(entry.slotCounts)) throw new TypeError(`aot-baseline: ${label} missing slotCounts object`);
  if (entry.slotCounts[key] === undefined || entry.slotCounts[key] === null) {
    throw new TypeError(`aot-baseline: ${label} is missing (expected non-negative integer)`);
  }
  return nonNegativeInt(entry.slotCounts[key], label);
}

function evidenceOf(entry) {
  const label = `variationEvidence for ${entry.templateSourceId || entry.templateId || 'unknown'}`;
  if (!Array.isArray(entry.variationEvidence)) throw new TypeError(`aot-baseline: ${label} must be an array`);
  for (const e of entry.variationEvidence) {
    if (!isObjectLike(e)) throw new TypeError(`aot-baseline: ${label} entry must be an object`);
    if (typeof e.slotType !== 'string' || !e.slotType) throw new TypeError(`aot-baseline: ${label} entry missing slotType`);
    if (!SLOT_TYPES.includes(e.slotType)) throw new TypeError(`aot-baseline: unknown variationEvidence slotType=${e.slotType} for ${entry.templateSourceId || 'unknown'}`);
  }
  return entry.variationEvidence;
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

function requiredCount(value, label) {
  if (value === undefined || value === null) throw new TypeError(`aot-baseline: ${label} is missing (expected non-negative integer)`);
  return nonNegativeInt(value, label);
}

function requiredStringArray(value, label) {
  if (!Array.isArray(value)) throw new TypeError(`aot-baseline: ${label} must be an array`);
  for (const x of value) {
    if (typeof x !== 'string') throw new TypeError(`aot-baseline: ${label} entries must be strings`);
  }
  return value;
}

function externalDepsOf(entry) {
  const at = entry.templateSourceId || entry.templateId || 'unknown';
  if (!isObjectLike(entry.externalDeps)) throw new TypeError(`aot-baseline: externalDeps missing for ${at}`);
  const deps = entry.externalDeps;
  return {
    matchedRuleCount: requiredCount(deps.matchedRuleCount, `externalDeps.matchedRuleCount for ${at}`),
    externalAncestorClasses: requiredStringArray(deps.externalAncestorClasses, `externalDeps.externalAncestorClasses for ${at}`),
    rootStateClasses: requiredStringArray(deps.rootStateClasses, `externalDeps.rootStateClasses for ${at}`),
    nthChildSelectors: requiredStringArray(deps.nthChildSelectors, `externalDeps.nthChildSelectors for ${at}`),
    cssVarsUsed: requiredStringArray(deps.cssVarsUsed, `externalDeps.cssVarsUsed for ${at}`),
  };
}

function classifyTemplate(entry, air1Info, l1Probe) {
  const counts = {};
  for (const k of SLOT_TYPES) counts[k] = slotCountOf(entry, k);
  const slotSum = SLOT_TYPES.reduce((s, k) => s + counts[k], 0);
  const slotTotal = requiredCount(entry.slotTotal, `slotTotal for ${entry.templateSourceId || 'unknown'}`);
  if (slotTotal !== slotSum) {
    throw new TypeError(`aot-baseline: slotTotal=${slotTotal} inconsistent with slotCounts sum=${slotSum} for ${entry.templateSourceId || 'unknown'}`);
  }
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
    skeletonElementCount: requiredCount(entry.skeletonElementCount, `skeletonElementCount for ${entry.templateSourceId || 'unknown'}`),
    slotCounts: counts,
    slotTotal,
    hasDynamicText: dynText,
    hasDynamicClass: dynClass,
    hasDynamicStyle: dynStyle,
    hasDynamicFragment: dynFrag,
    hasDynamicAttr: dynAttr,
    externalDepsCount: requiredCount(entry.externalDepsCount, `externalDepsCount for ${entry.templateSourceId || 'unknown'}`),
    externalDeps: {
      matchedRuleCount: deps.matchedRuleCount,
      externalAncestorClassCount: deps.externalAncestorClasses.length,
      rootStateClassCount: deps.rootStateClasses.length,
      nthChildSelectorCount: deps.nthChildSelectors.length,
      cssVarCount: deps.cssVarsUsed.length,
    },
    pseudoElementCount: requiredCount(entry.pseudoElementCount, `pseudoElementCount for ${entry.templateSourceId || 'unknown'}`),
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
      // AIR1 descriptors expose type as the SLOT_KIND_NAMES string ('text')
      // and kind as the numeric code (1 = text, src/ir-loader/format.mjs).
      const textSlots = slots.filter((s) => s && (s.type === 'text' || s.type === 'TextSlot' || s.kind === 1 || s.slotKind === 1));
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
  if (typeof report.schemaVersion !== 'string' || report.schemaVersion !== M0A_SCHEMA_VERSION) {
    throw new TypeError(`aot-baseline: ${where} schemaVersion=${report.schemaVersion} (expected ${M0A_SCHEMA_VERSION})`);
  }
  if (!Array.isArray(report.games) || report.games.length === 0) {
    throw new TypeError(`aot-baseline: ${where} missing games[] array`);
  }
  const seenGames = new Set();
  for (const g of report.games) {
    if (!isObjectLike(g) || typeof g.id !== 'string' || !g.id.trim()) {
      throw new TypeError(`aot-baseline: ${where} games[] entry missing string id`);
    }
    if (seenGames.has(g.id)) throw new TypeError(`aot-baseline: ${where} duplicate game id ${g.id}`);
    seenGames.add(g.id);
    if (!Array.isArray(g.topTemplates)) {
      throw new TypeError(`aot-baseline: ${where} game ${g.id} missing topTemplates[] array`);
    }
    if (typeof g.gitCommit !== 'string' || !GIT_COMMIT_RE.test(g.gitCommit)) {
      throw new TypeError(`aot-baseline: ${where} game ${g.id} gitCommit=${g.gitCommit} (expected 40-hex snapshot commit)`);
    }
    if (!Number.isInteger(g.topTemplatesTotalAvailable) || g.topTemplatesTotalAvailable < g.topTemplates.length) {
      throw new TypeError(`aot-baseline: ${where} game ${g.id} topTemplatesTotalAvailable=${g.topTemplatesTotalAvailable} (expected integer >= topTemplates.length ${g.topTemplates.length})`);
    }
    const seenTemplates = new Set();
    for (const t of g.topTemplates) {
      if (!isObjectLike(t) || typeof t.templateSourceId !== 'string' || !t.templateSourceId.trim()) {
        throw new TypeError(`aot-baseline: ${where} game ${g.id} has template without templateSourceId`);
      }
      if (seenTemplates.has(t.templateSourceId)) {
        throw new TypeError(`aot-baseline: ${where} game ${g.id} duplicate templateSourceId ${t.templateSourceId}`);
      }
      seenTemplates.add(t.templateSourceId);
    }
  }
  return report;
}

export function validateCompiledIrManifest(manifest, label) {
  const where = label || 'compiled-ir manifest';
  if (!isObjectLike(manifest)) throw new TypeError(`aot-baseline: ${where} must be a JSON object`);
  if (typeof manifest.schemaVersion !== 'string' || manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    throw new TypeError(`aot-baseline: ${where} schemaVersion=${manifest.schemaVersion} (expected ${MANIFEST_SCHEMA_VERSION})`);
  }
  if (!Array.isArray(manifest.games)) throw new TypeError(`aot-baseline: ${where} missing games[] array`);
  const seen = new Set();
  for (const g of manifest.games) {
    if (!isObjectLike(g) || typeof g.gameId !== 'string' || !g.gameId.trim()) {
      throw new TypeError(`aot-baseline: ${where} games[] entry missing string gameId`);
    }
    if (seen.has(g.gameId)) throw new TypeError(`aot-baseline: ${where} duplicate gameId ${g.gameId}`);
    seen.add(g.gameId);
  }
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
  const m0aGeneratedAt = typeof report.generatedAt === 'string' && report.generatedAt ? report.generatedAt : null;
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
    sourceGeneratedAt: m0aGeneratedAt,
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
  return String(value == null ? '' : value).replace(/\|/g, '\\|').replace(/[\r\n]/g, ' ');
}

function compareRecomputed(problems, label, actual, expected) {
  if (actual !== expected) problems.push(`${label}=${actual} vs recomputed=${expected}`);
}

const DYNAMIC_FLAGS = [
  { flag: 'hasDynamicText', slot: 'TextSlot', reason: 'dynamic-text-slot' },
  { flag: 'hasDynamicAttr', slot: 'AttrSlot', reason: 'dynamic-attr-slot' },
  { flag: 'hasDynamicClass', slot: 'ClassSlot', reason: 'dynamic-class-slot' },
  { flag: 'hasDynamicStyle', slot: 'StyleSlot', reason: 'dynamic-style-slot' },
  { flag: 'hasDynamicFragment', slot: 'FragmentSlot', reason: 'dynamic-fragment-slot' },
];
const ISOLATION_STATES = ['not-compiled', 'no-text-slots', 'isolated', 'not-isolated'];
const L1_ADMISSIONS = ['not-probed', 'admitted', 'rejected'];

// Row-internal cross-checks: a tamper that moves the detail row, the per-game
// summary and the totals together still has to keep each row's own fields
// mutually consistent (classification vs dynamic flags, slotTotal vs the five
// slot counts, isolation state vs its counts, reasons vs classification).
// Fields without an independent in-row derivation (externalDepsCount vs its
// sub-counts — the landed snapshot predates that subsum) are only
// shape-checked, never recomputed.
function checkRowConsistency(problems, gid, t) {
  const at = `game ${gid} template ${t.templateSourceId}`;
  const countsOk = isObjectLike(t.slotCounts)
    && SLOT_TYPES.every((k) => Number.isInteger(t.slotCounts[k]) && t.slotCounts[k] >= 0);
  if (countsOk) {
    for (const d of DYNAMIC_FLAGS) {
      if (t[d.flag] !== true && t[d.flag] !== false) {
        problems.push(`${at} ${d.flag}=${t[d.flag]} (expected boolean)`);
      } else if (t.slotCounts[d.slot] > 0 && t[d.flag] !== true) {
        problems.push(`${at} ${d.flag}=${t[d.flag]} but slotCounts.${d.slot}=${t.slotCounts[d.slot]} (expected true)`);
      }
    }
    if (CLASSIFICATIONS.includes(t.classification)
      && DYNAMIC_FLAGS.every((d) => t[d.flag] === true || t[d.flag] === false)) {
      const expectedClass = (t.hasDynamicClass || t.hasDynamicStyle || t.hasDynamicFragment)
        ? 'DYNAMIC_ONLY'
        : (t.hasDynamicText || t.hasDynamicAttr)
          ? 'NEEDS_DYNAMIC_SLOTS'
          : 'CLONE_READY';
      compareRecomputed(problems, `${at} classification`, t.classification, expectedClass);
    }
    const slotSum = SLOT_TYPES.reduce((s, k) => s + t.slotCounts[k], 0);
    if (!Number.isInteger(t.slotTotal) || t.slotTotal < 0) {
      problems.push(`${at} slotTotal=${t.slotTotal} (expected non-negative integer)`);
    } else {
      compareRecomputed(problems, `${at} slotTotal`, t.slotTotal, slotSum);
    }
  }
  if (!Number.isInteger(t.externalDepsCount) || t.externalDepsCount < 0) {
    problems.push(`${at} externalDepsCount=${t.externalDepsCount} (expected non-negative integer)`);
  }
  if (!Number.isInteger(t.pseudoElementCount) || t.pseudoElementCount < 0) {
    problems.push(`${at} pseudoElementCount=${t.pseudoElementCount} (expected non-negative integer)`);
  }
  if (CLASSIFICATIONS.includes(t.classification) && countsOk
    && DYNAMIC_FLAGS.every((d) => t[d.flag] === true || t[d.flag] === false)) {
    if (!Array.isArray(t.reasons) || t.reasons.some((r) => typeof r !== 'string')) {
      problems.push(`${at} reasons must be an array of strings`);
    } else {
      const required = t.classification === 'CLONE_READY'
        ? ['static-clone-only']
        : DYNAMIC_FLAGS.filter((d) => t[d.flag] === true).map((d) => d.reason);
      for (const r of required) {
        if (!t.reasons.includes(r)) problems.push(`${at} reasons=${JSON.stringify(t.reasons)} missing ${r}`);
      }
      if (t.classification !== 'CLONE_READY' && t.reasons.includes('static-clone-only')) {
        problems.push(`${at} reasons=${JSON.stringify(t.reasons)} contains static-clone-only for ${t.classification}`);
      }
      const sorted = [...t.reasons].sort(codeUnitCompare);
      if (JSON.stringify(t.reasons) !== JSON.stringify(sorted)) {
        problems.push(`${at} reasons=${JSON.stringify(t.reasons)} not sorted`);
      }
      if (new Set(t.reasons).size !== t.reasons.length) {
        problems.push(`${at} reasons=${JSON.stringify(t.reasons)} has duplicates`);
      }
    }
  }
  const iso = t.intrinsicWidthIsolation;
  if (!isObjectLike(iso) || !ISOLATION_STATES.includes(iso.state)) {
    problems.push(`${at} intrinsicWidthIsolation.state=${iso?.state} (expected one of ${ISOLATION_STATES.join(', ')})`);
  } else {
    if (!Number.isInteger(iso.textSlotCount) || iso.textSlotCount < 0
      || !Number.isInteger(iso.isolatedTextSlotCount) || iso.isolatedTextSlotCount < 0
      || iso.isolatedTextSlotCount > iso.textSlotCount
      || typeof iso.allTextSlotsIsolated !== 'boolean') {
      problems.push(`${at} intrinsicWidthIsolation counts inconsistent (textSlotCount=${iso.textSlotCount} isolatedTextSlotCount=${iso.isolatedTextSlotCount} allTextSlotsIsolated=${iso.allTextSlotsIsolated})`);
    }
    const expectedState = iso.source === 'm0a-only' && iso.textSlotCount === 0
      ? 'not-compiled'
      : iso.textSlotCount === 0
        ? 'no-text-slots'
        : (iso.allTextSlotsIsolated === true && iso.isolatedTextSlotCount === iso.textSlotCount)
          ? 'isolated'
          : 'not-isolated';
    compareRecomputed(problems, `${at} intrinsicWidthIsolation.state`, iso.state, expectedState);
  }
  if (!L1_ADMISSIONS.includes(t.l1Admission)) {
    problems.push(`${at} l1Admission=${t.l1Admission} (expected one of ${L1_ADMISSIONS.join(', ')})`);
  }
  if (t.l1Tier !== null && !(Number.isInteger(t.l1Tier) && t.l1Tier >= 0)) {
    problems.push(`${at} l1Tier=${t.l1Tier} (expected null or non-negative integer)`);
  }
  if (t.l1Admission === 'admitted' && t.l1Tier !== 1) {
    problems.push(`${at} l1Admission=admitted but l1Tier=${t.l1Tier} (expected 1)`);
  }
  if (t.l1Admission === 'not-probed' && t.l1Tier !== null) {
    problems.push(`${at} l1Admission=not-probed but l1Tier=${t.l1Tier} (expected null)`);
  }
}

function checkSummaryKeys(problems, label, byClassification, slotTotals) {
  if (isObjectLike(byClassification)) {
    for (const k of Object.keys(byClassification)) {
      if (!CLASSIFICATIONS.includes(k)) problems.push(`${label}.byClassification unexpected key ${k}`);
    }
  }
  if (isObjectLike(slotTotals)) {
    for (const k of Object.keys(slotTotals)) {
      if (!SLOT_TYPES.includes(k)) problems.push(`${label}.slotTotals unexpected key ${k}`);
    }
  }
}

function checkResultConsistency(result) {
  // Recompute every summary from the detail rows and compare against both
  // the per-game summary and the top-level totals. Comparing totals only
  // against summaries would let a consistently hand-edited summary+totals
  // pair (or a forged snapshot commit) render as authoritative markdown.
  const problems = [];
  const seenGames = new Set();
  const allRows = [];
  for (const g of result.games) {
    if (!isObjectLike(g)) { problems.push('games[] entry must be an object'); continue; }
    const gid = g.gameId;
    if (typeof gid !== 'string' || !gid.trim()) problems.push(`game ${gid} missing string gameId`);
    else if (seenGames.has(gid)) problems.push(`duplicate gameId ${gid}`);
    else seenGames.add(gid);
    if (typeof g.gitCommit !== 'string' || !GIT_COMMIT_RE.test(g.gitCommit)) {
      problems.push(`game ${gid} gitCommit=${g.gitCommit} (expected 40-hex snapshot commit)`);
    }
    if (g.artifactStatus !== undefined && g.artifactStatus !== 'present' && g.artifactStatus !== 'pending-missing-artifact') {
      problems.push(`game ${gid} artifactStatus=${g.artifactStatus} (expected present or pending-missing-artifact)`);
    }
    if (g.topTemplatesTotalAvailable !== undefined
      && (!Number.isInteger(g.topTemplatesTotalAvailable) || g.topTemplatesTotalAvailable < 0
        || (Array.isArray(g.templates) && g.topTemplatesTotalAvailable < g.templates.length))) {
      problems.push(`game ${gid} topTemplatesTotalAvailable=${g.topTemplatesTotalAvailable} (expected integer >= templates.length)`);
    }
    if (!Array.isArray(g.templates)) {
      problems.push(`game ${gid} templates must be an array`);
      continue;
    }
    if (g.templatesAudited !== undefined && g.templatesAudited !== g.templates.length) {
      problems.push(`game ${gid} templatesAudited=${g.templatesAudited} vs templates.length=${g.templates.length}`);
    }
    const seenTemplates = new Set();
    const validRows = [];
    for (const t of g.templates) {
      if (!isObjectLike(t)) { problems.push(`game ${gid} template row must be an object`); continue; }
      const sid = t.templateSourceId;
      if (typeof sid !== 'string' || !sid.trim()) problems.push(`game ${gid} template row missing templateSourceId`);
      else if (seenTemplates.has(sid)) problems.push(`game ${gid} duplicate templateSourceId ${sid}`);
      else seenTemplates.add(sid);
      let rowOk = true;
      if (!CLASSIFICATIONS.includes(t.classification)) {
        problems.push(`game ${gid} template ${sid} classification=${t.classification} (expected one of ${CLASSIFICATIONS.join(', ')})`);
        rowOk = false;
      }
      if (!isObjectLike(t.slotCounts)) {
        problems.push(`game ${gid} template ${sid} slotCounts must be an object`);
        rowOk = false;
      } else {
        for (const k of SLOT_TYPES) {
          if (!Number.isInteger(t.slotCounts[k]) || t.slotCounts[k] < 0) {
            problems.push(`game ${gid} template ${sid} slotCounts.${k}=${t.slotCounts[k]} (expected non-negative integer)`);
            rowOk = false;
          }
        }
      }
      if (!Number.isInteger(t.skeletonElementCount) || t.skeletonElementCount < 0) {
        problems.push(`game ${gid} template ${sid} skeletonElementCount=${t.skeletonElementCount} (expected non-negative integer)`);
        rowOk = false;
      }
      checkRowConsistency(problems, gid, t);
      if (rowOk) { validRows.push(t); allRows.push(t); }
    }
    const s = g.summary;
    if (!isObjectLike(s)) { problems.push(`game ${gid} missing summary`); continue; }
    const recomputed = summarizeTemplates(validRows);
    compareRecomputed(problems, `game ${gid} summary.templateCount`, s.templateCount, recomputed.templateCount);
    for (const k of CLASSIFICATIONS) {
      compareRecomputed(problems, `game ${gid} summary.byClassification.${k}`, s.byClassification?.[k], recomputed.byClassification[k]);
    }
    for (const k of SLOT_TYPES) {
      compareRecomputed(problems, `game ${gid} summary.slotTotals.${k}`, s.slotTotals?.[k], recomputed.slotTotals[k]);
    }
    compareRecomputed(problems, `game ${gid} summary.skeletonNodeTotal`, s.skeletonNodeTotal, recomputed.skeletonNodeTotal);
    compareRecomputed(problems, `game ${gid} summary.cloneReadySkeletonNodes`, s.cloneReadySkeletonNodes, recomputed.cloneReadySkeletonNodes);
    compareRecomputed(problems, `game ${gid} summary.cloneReadyShare`, s.cloneReadyShare, recomputed.cloneReadyShare);
    checkSummaryKeys(problems, `game ${gid} summary`, s.byClassification, s.slotTotals);
  }
  const totals = result.totals;
  const recomputedTotals = summarizeTemplates(allRows);
  compareRecomputed(problems, 'totals.templateCount', totals.templateCount, recomputedTotals.templateCount);
  for (const k of CLASSIFICATIONS) {
    compareRecomputed(problems, `totals.byClassification.${k}`, totals.byClassification?.[k], recomputedTotals.byClassification[k]);
  }
  for (const k of SLOT_TYPES) {
    compareRecomputed(problems, `totals.slotTotals.${k}`, totals.slotTotals?.[k], recomputedTotals.slotTotals[k]);
  }
  compareRecomputed(problems, 'totals.skeletonNodeTotal', totals.skeletonNodeTotal, recomputedTotals.skeletonNodeTotal);
  compareRecomputed(problems, 'totals.cloneReadySkeletonNodes', totals.cloneReadySkeletonNodes, recomputedTotals.cloneReadySkeletonNodes);
  compareRecomputed(problems, 'totals.cloneReadyShare', totals.cloneReadyShare, recomputedTotals.cloneReadyShare);
  checkSummaryKeys(problems, 'totals', totals.byClassification, totals.slotTotals);
  return problems;
}

export function renderMarkdownReport(result) {
  if (!isObjectLike(result) || result.schemaVersion !== AOT_BASELINE_SCHEMA_VERSION) {
    throw new TypeError('aot-baseline: renderMarkdownReport expects an aot-baseline-1 result');
  }
  if (!Array.isArray(result.games) || !isObjectLike(result.totals) || !isObjectLike(result.method)) {
    throw new TypeError('aot-baseline: renderMarkdownReport result must carry games[], totals and method');
  }
  const problems = checkResultConsistency(result);
  if (problems.length > 0) {
    throw new TypeError(`aot-baseline: renderMarkdownReport totals consistency check failed: ${problems.join('; ')}`);
  }
  const lines = [];
  lines.push('# CSS computed-style AOT 基线审计（M127）');
  lines.push('');
  lines.push(`> 审计口径：${STATIC_ONLY_DISCLAIMER}`);
  lines.push(`> 数字由 \`tools/aot-baseline/audit.mjs\` 实时计算（确定性排序，禁止手改）。输入：M0a \`topTemplates\` + compiled-ir manifest + AIR1 描述符（只读）。`);
  lines.push('');
  lines.push(`- schema: \`${result.schemaVersion}\`；gamesRoot: \`${result.gamesRoot || '(none)'}\``);
  lines.push(`- 快照时点: generatedAt=\`${result.generatedAt || 'deterministic'}\`；输入 M0a generatedAt=\`${result.sourceGeneratedAt ?? '(none)'}\`（历史快照口径：输入生成后代码变化不会自动刷新本基线，引用数字必须同时引用本行时点与下表逐游戏输入 commit，不得写成当前主干结论）`);
  const t = result.totals;
  lines.push(`- 总模板: ${t.templateCount}；CLONE_READY ${t.byClassification.CLONE_READY}；NEEDS_DYNAMIC_SLOTS ${t.byClassification.NEEDS_DYNAMIC_SLOTS}；DYNAMIC_ONLY ${t.byClassification.DYNAMIC_ONLY}`);
  lines.push(`- 骨架节点: ${t.skeletonNodeTotal}（CLONE_READY 节点 ${t.cloneReadySkeletonNodes}，占比 ${t.cloneReadyShare}）`);
  lines.push(`- 槽合计: TextSlot ${t.slotTotals.TextSlot} / AttrSlot ${t.slotTotals.AttrSlot} / ClassSlot ${t.slotTotals.ClassSlot} / StyleSlot ${t.slotTotals.StyleSlot} / FragmentSlot ${t.slotTotals.FragmentSlot}`);
  lines.push('');
  lines.push('## 逐游戏汇总');
  lines.push('');
  lines.push('| 游戏 | 模板数 | CLONE_READY | NEEDS_DYNAMIC_SLOTS | DYNAMIC_ONLY | 标记 | 输入 commit |');
  lines.push('| --- | ---: | ---: | ---: | ---: | --- | --- |');
  for (const g of result.games) {
    lines.push(`| ${mdCell(g.gameId)} | ${g.summary.templateCount} | ${g.summary.byClassification.CLONE_READY} | ${g.summary.byClassification.NEEDS_DYNAMIC_SLOTS} | ${g.summary.byClassification.DYNAMIC_ONLY} | ${mdCell(g.artifactStatus)} | ${mdCell(g.gitCommit)} |`);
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
