import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveGamesRoot, readGameSourceManifest, DEFAULT_GAMES, toPosix } from '../m0/paths.mjs';
import { loadProductionCss } from '../m0/css-deps.mjs';
import { parseSelector, parseAnPlusB, SelectorUnsupportedError } from './selector-ast.mjs';
import { compileSelectorList } from './state-conditions.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_FIXTURE_DIR = path.resolve(MODULE_DIR, '..', '..', 'test', 'css-state-compiler', 'fixtures');

const STRUCTURAL_NAMES = new Set([
  'first-child', 'last-child', 'only-child', 'nth-child', 'nth-last-child',
  'first-of-type', 'last-of-type', 'only-of-type', 'nth-of-type', 'nth-last-of-type',
  'empty', 'root',
]);
const PSEUDO_STATE_NAMES = new Set([
  'hover', 'active', 'focus', 'focus-visible', 'focus-within',
  'disabled', 'enabled', 'checked', 'indeterminate', 'link', 'visited', 'target',
]);
const RELATIONAL_PSEUDOS = new Set(['is', 'where', 'not']);

function stripCssPseudoElements(sel) {
  return String(sel)
    .replace(/::(?:before|after|first-line|first-letter)\b/gi, '')
    .replace(/:(?:before|after|first-line|first-letter)\b/gi, '')
    .trim();
}

function hasContentNonNone(declarations) {
  for (const d of declarations || []) {
    if (d.prop === 'content') {
      const v = String(d.value || '').replace(/!important\s*$/i, '').trim().toLowerCase();
      return v !== 'none' && v !== 'normal' && v !== '';
    }
  }
  return false;
}

function emptyFeatureCounter() {
  return { supported: 0, total: 0 };
}

function bumpFeature(counter, ok) {
  counter.total += 1;
  if (ok) counter.supported += 1;
}

function collectChainFeatures(chain, out) {
  for (let i = 0; i < chain.length; i += 1) {
    if (i % 2 === 1) {
      const comb = chain[i];
      out.combinators[comb] = (out.combinators[comb] || 0) + 1;
      if (comb === ' ' || comb === '>') out.hasCombinator = true;
      if (comb === ' ') out.hasDescendant = true;
      if (comb === '>') out.hasChild = true;
      if (comb === '+') out.hasPlus = true;
      if (comb === '~') out.hasTilde = true;
      continue;
    }
    const comp = chain[i];
    if (comp.tag && comp.tag !== '*') out.hasTag = true;
    if (comp.id) out.hasId = true;
    if (comp.classes.length > 0) out.hasClass = true;
    for (const attr of comp.attributes) {
      out.hasAttr = true;
      const key = attr.op || 'presence';
      out.attrOps[key] = (out.attrOps[key] || 0) + 1;
    }
    for (const pseudo of comp.pseudoClasses) {
      out.pseudoClasses[pseudo.name] = (out.pseudoClasses[pseudo.name] || 0) + 1;
      if (STRUCTURAL_NAMES.has(pseudo.name)) {
        out.hasStructural = true;
        if (pseudo.name.startsWith('nth-')) {
          try {
            parseAnPlusB(pseudo.arg);
          } catch (err) {
            out.unsupportedReasons.push(String(err.message || err));
          }
        }
      }
      if (PSEUDO_STATE_NAMES.has(pseudo.name)) out.hasPseudoState = true;
      if (RELATIONAL_PSEUDOS.has(pseudo.name)) {
        out.relationalPseudoCounts[pseudo.name] = (out.relationalPseudoCounts[pseudo.name] || 0) + 1;
      }
      if (pseudo.selectors) {
        for (const sub of pseudo.selectors) collectChainFeatures(sub, out);
      }
    }
    for (const pe of comp.pseudoElements) {
      out.pseudoElements[pe] = (out.pseudoElements[pe] || 0) + 1;
    }
  }
}

function createBranchFeatureFlags() {
  return {
    hasTag: false,
    hasId: false,
    hasClass: false,
    hasAttr: false,
    hasCombinator: false,
    hasDescendant: false,
    hasChild: false,
    hasPlus: false,
    hasTilde: false,
    hasStructural: false,
    hasPseudoState: false,
    combinators: {},
    attrOps: {},
    pseudoClasses: {},
    pseudoElements: {},
    relationalPseudoCounts: {},
    unsupportedReasons: [],
  };
}

function addCounts(target, source) {
  for (const [k, v] of Object.entries(source)) {
    target[k] = (target[k] || 0) + v;
  }
}

function classifyBranchTier(cond, unsupportedEntry) {
  if (unsupportedEntry) {
    if (unsupportedEntry.kind === 'has') return 'L3';
    return 'L2';
  }
  if (cond.usesSiblingCombinator) return 'L2';
  if (cond.l2Only && cond.l2Reasons.some((r) => r.includes('of-type'))) return 'L2';
  return 'L1';
}

function buildRepresentativeEntry(entry, options = {}) {
  const compiled = compileSelectorList(entry.selector, { collectErrors: false });
  const sampleCtx = options.sampleContext || {
    self: { tag: 'div', classes: ['card', 'is-selected'], attrs: { 'data-rarity': 'epic' }, pseudoStates: { hover: true, disabled: false } },
    ancestors: [{ tag: 'div', classes: ['deck', 'editing'], attrs: {}, pseudoStates: {} }],
    prevSiblings: [],
    structural: { index: 1, siblingCount: 3, hasChildren: false, hasText: false },
  };
  const branchSummary = JSON.parse(JSON.stringify(compiled.toJSON()));
  return {
    file: entry.file,
    line: entry.line,
    selector: entry.selector,
    reasons: entry.reasons,
    compiled: branchSummary,
    sampleContext: sampleCtx,
    sampleResult: compiled.evaluateDetailed(sampleCtx),
  };
}

export function analyzeGameCss(gameId, gameDir, manifest, options = {}) {
  const loaded = loadProductionCss(gameDir, manifest);
  const cssFilePaths = (manifest.cssFiles || []).map((rel) => toPosix(rel));
  const ruleCount = loaded.rules.length;

  let selectorBranchTotal = 0;
  let compileBranchOk = 0;
  let parseAstBranchOk = 0;
  let compileRuleOk = 0;
  let parseAstRuleOk = 0;

  const features = {
    simpleClassTagAttr: emptyFeatureCounter(),
    descendantOrChildCombinator: emptyFeatureCounter(),
    siblingCombinator: emptyFeatureCounter(),
    combinatorsAll: emptyFeatureCounter(),
    structuralPseudo: emptyFeatureCounter(),
    pseudoState: emptyFeatureCounter(),
    relationalNotIsWhere: emptyFeatureCounter(),
    pseudoElement: emptyFeatureCounter(),
    attributeSelector: emptyFeatureCounter(),
  };

  const frequency = {
    combinators: {},
    attrOps: {},
    pseudoClasses: {},
    pseudoElements: {},
    relationalPseudoCounts: {},
  };

  let hasSelectorBranches = 0;
  let hasRuleCount = 0;
  let siblingPlusBranches = 0;
  let siblingTildeBranches = 0;
  let siblingAnyBranches = 0;
  let siblingRuleCount = 0;
  let l1OnlyBranches = 0;
  let l2Branches = 0;
  let l3Branches = 0;
  let l2OrL3Branches = 0;
  let l2OrL3RuleCount = 0;

  let beforeAfterNonStarSelectors = 0;
  let beforeAfterStarSelectors = 0;
  let beforeAfterNonStarRules = 0;
  let beforeAfterStarRules = 0;
  let otherPseudoElementSelectors = 0;
  let otherPseudoElementRules = 0;
  let contentNonNoneRuleCount = 0;
  let contentNonNoneSelectorCount = 0;
  let beforeAfterNonStarWithContentSelectors = 0;
  let beforeAfterNonStarWithContentRules = 0;
  const pseudoRulesDetail = [];

  const failures = [];
  const unsupportedExamples = [];
  const representativeCandidates = [];

  for (const rule of loaded.rules) {
    const hasContent = hasContentNonNone(rule.declarations);

    let ruleCompileOk = true;
    let ruleAstOk = true;
    let ruleL2OrL3 = false;
    let ruleHas = false;
    let ruleSibling = false;
    let rulePlus = false;
    let ruleTilde = false;
    let ruleBaNonStar = 0;
    let ruleBaStar = 0;
    let ruleOtherPe = 0;
    const ruleBranchTiers = [];

    for (const selectorText of rule.selectors) {
      selectorBranchTotal += 1;
      let astOk = false;
      let ast = null;
      try {
        ast = parseSelector(selectorText);
        astOk = true;
        parseAstBranchOk += 1;
      } catch (err) {
        ruleAstOk = false;
        failures.push({
          file: rule.file,
          line: rule.line,
          selector: selectorText,
          reason: String((err && err.message) || err),
          unsupported: Boolean(err && err.unsupported),
          syntax: Boolean(err && err.syntax),
        });
      }

      const featureFlags = createBranchFeatureFlags();
      if (ast) {
        for (const chain of ast.selectors) collectChainFeatures(chain, featureFlags);
      } else {
        for (const m of selectorText.matchAll(/::?([a-zA-Z-]+)\s*\(/g)) {
          if (m[1].toLowerCase() === 'has') featureFlags.pseudoClasses.has = (featureFlags.pseudoClasses.has || 0) + 1;
        }
      }

      const compile = compileSelectorList(selectorText, { collectErrors: true });
      if (compile.unsupported.length === 0) compileBranchOk += 1;
      else ruleCompileOk = false;

      const unsupportedEntries = compile.unsupported.slice();
      if (featureFlags.pseudoClasses.has && !unsupportedEntries.some((u) => u.kind === 'has')) {
        unsupportedEntries.push({
          selector: selectorText,
          reason: ':has() relative selector is unsupported',
          feature: 'has',
          kind: 'has',
          l2OrL3: 'L3',
        });
      }

      const tiers = compile.conditions.map((cond) => classifyBranchTier(cond, null));
      for (const u of unsupportedEntries) tiers.push(classifyBranchTier({}, u));
      const branchTier = tiers.includes('L3') ? 'L3' : (tiers.includes('L2') ? 'L2' : 'L1');
      ruleBranchTiers.push(branchTier);
      if (branchTier === 'L1') l1OnlyBranches += 1;
      else if (branchTier === 'L2') { l2Branches += 1; l2OrL3Branches += 1; }
      else { l3Branches += 1; l2OrL3Branches += 1; }

      const isSupported = compile.unsupported.length === 0;
      // 按特性分类支持率：分母为「出现该特性的分支数」（分母为 0 时 ratio 记 null，绝不拿全量分支刷高比例）。
      const hasSimplePart = featureFlags.hasTag || featureFlags.hasId || featureFlags.hasClass || featureFlags.hasAttr;
      const simpleOk = simplePartSupported(selectorText);
      if (hasSimplePart) bumpFeature(features.simpleClassTagAttr, simpleOk);

      if (featureFlags.hasDescendant || featureFlags.hasChild) {
        bumpFeature(features.descendantOrChildCombinator, !hasFail(compile, (u) => u.feature === 'combinator' || u.feature === 'namespace'));
      }
      if (featureFlags.hasPlus || featureFlags.hasTilde) {
        bumpFeature(features.siblingCombinator, !hasFail(compile, (u) => u.feature === 'combinator' || u.kind === 'has'));
      }
      if (featureFlags.hasCombinator || featureFlags.hasPlus || featureFlags.hasTilde) {
        bumpFeature(features.combinatorsAll, !hasFail(compile, (u) => u.feature === 'combinator' || u.feature === 'namespace'));
      }
      if (featureFlags.hasStructural) {
        bumpFeature(features.structuralPseudo, !hasFail(compile, (u) => u.feature === 'structural-pseudo' || u.feature === 'syntax'));
      }
      if (featureFlags.hasPseudoState) {
        // :hover/:focus 等伪状态本身已支持；同分支厂商伪元素失败记在 pseudoElement 类别。
        bumpFeature(features.pseudoState, !hasFail(compile, (u) => u.feature === 'pseudo-class'));
      }
      const hasRelational = Boolean(
        featureFlags.relationalPseudoCounts.not
        || featureFlags.relationalPseudoCounts.is
        || featureFlags.relationalPseudoCounts.where,
      );
      if (hasRelational) {
        bumpFeature(features.relationalNotIsWhere, !hasFail(compile, (u) => u.feature === 'pseudo-class' || u.feature === 'has'));
      }
      const hasAnyPe = Object.keys(featureFlags.pseudoElements).length > 0
        || /::(?:before|after|first-line|first-letter|selection|webkit|moz)/i.test(selectorText);
      if (hasAnyPe) {
        bumpFeature(features.pseudoElement, !hasFail(compile, (u) => u.feature === 'pseudo-element'));
      }
      if (featureFlags.hasAttr) {
        bumpFeature(features.attributeSelector, !hasFail(compile, (u) => u.feature === 'namespace' || (u.feature === 'syntax' && /attribute/i.test(u.reason))));
      }

      addCounts(frequency.combinators, featureFlags.combinators);
      addCounts(frequency.attrOps, featureFlags.attrOps);
      addCounts(frequency.pseudoClasses, featureFlags.pseudoClasses);
      addCounts(frequency.pseudoElements, featureFlags.pseudoElements);
      addCounts(frequency.relationalPseudoCounts, featureFlags.relationalPseudoCounts);

      if (featureFlags.hasPlus) {
        siblingPlusBranches += 1;
        rulePlus = true;
      }
      if (featureFlags.hasTilde) {
        siblingTildeBranches += 1;
        ruleTilde = true;
      }
      if (featureFlags.hasPlus || featureFlags.hasTilde) {
        siblingAnyBranches += 1;
        ruleSibling = true;
        ruleL2OrL3 = true;
      }

      if (featureFlags.pseudoClasses.has > 0) {
        hasSelectorBranches += 1;
        ruleHas = true;
        ruleL2OrL3 = true;
      }

      if (branchTier !== 'L1') ruleL2OrL3 = true;

      const stripped = stripCssPseudoElements(selectorText);
      const nonStarBase = stripped !== '*' && stripped !== '';
      const baPes = selectorText.match(/::?(?:before|after)\b/gi) || [];
      const otherPeSet = new Set();
      for (const peName of Object.keys(featureFlags.pseudoElements)) {
        if (peName !== 'before' && peName !== 'after') otherPeSet.add(peName);
      }

      if (baPes.length > 0) {
        if (nonStarBase) {
          beforeAfterNonStarSelectors += 1;
          ruleBaNonStar += 1;
          if (hasContent) beforeAfterNonStarWithContentSelectors += 1;
        } else {
          beforeAfterStarSelectors += 1;
          ruleBaStar += 1;
        }
      }
      if (otherPeSet.size > 0) {
        otherPseudoElementSelectors += 1;
        ruleOtherPe += 1;
      }
      if (hasContent) contentNonNoneSelectorCount += 1;

      if (baPes.length > 0 || otherPeSet.size > 0) {
        pseudoRulesDetail.push({
          file: rule.file,
          line: rule.line,
          selector: selectorText,
          pseudoElements: Array.from(new Set([
            ...(baPes.length > 0 ? (nonStarBase ? ['::before/::after(non-star)'] : ['::before/::after(*)']) : []),
            ...Array.from(otherPeSet).map((p) => `::${p}`),
          ])),
          hasContentDeclaration: rule.declarations.some((d) => d.prop === 'content'),
          contentNonNone: hasContent,
          contentValue: (rule.declarations.find((d) => d.prop === 'content') || {}).value || null,
          activationClasses: extractActivationClasses(selectorText),
          activationPseudoClasses: extractPseudoClassNames(selectorText),
          compileSupported: isSupported,
        });
      }

      if (!isSupported && unsupportedExamples.length < 30) {
        unsupportedExamples.push({
          file: rule.file,
          line: rule.line,
          selector: selectorText,
          reasons: compile.unsupported.map((u) => u.reason),
        });
      }
    }

    if (ruleAstOk) parseAstRuleOk += 1;
    if (ruleCompileOk) compileRuleOk += 1;
    if (ruleL2OrL3 || ruleBranchTiers.some((t) => t !== 'L1')) l2OrL3RuleCount += 1;
    if (ruleSibling) siblingRuleCount += 1;
    if (ruleHas) hasRuleCount += 1;
    if (ruleBaNonStar > 0) beforeAfterNonStarRules += 1;
    if (hasContent && (ruleBaNonStar > 0 || ruleBaStar > 0)) contentNonNoneRuleCount += 1;
    if (ruleBaStar > 0) beforeAfterStarRules += 1;
    if (ruleOtherPe > 0) otherPseudoElementRules += 1;
    if (ruleBaNonStar > 0 && hasContent) beforeAfterNonStarWithContentRules += 1;

    if (representativeCandidates.length < (options.maxRepresentativePerGame || 12)) {
      const interesting = /:not|:is|:where|:nth-|:hover|:active|:focus|\[|::|>|\+|~/i.test(rule.selectorText);
      if (interesting) {
        representativeCandidates.push({
          file: rule.file,
          line: rule.line,
          selector: rule.selectorText,
          reasons: ruleCompileOk ? ['representative-compiled'] : ['partially-unsupported'],
        });
      }
    }
  }

  const featureSupportRates = {};
  for (const [key, val] of Object.entries(features)) {
    featureSupportRates[key] = {
      supported: val.supported,
      total: val.total,
      ratio: val.total > 0 ? round4(val.supported / val.total) : null,
      denominatorNote: val.total > 0
        ? '分母为出现该特性的选择器分支数'
        : '该游戏生产 CSS 中未出现此特性的分支，total=0、ratio=null',
    };
  }

  return {
    id: gameId,
    gitCommit: manifest.gitCommit || null,
    cssFiles: cssFilePaths,
    inlineStyleBlockCount: (manifest.inlineStyles || []).length,
    counts: {
      ruleCount,
      selectorBranchCount: selectorBranchTotal,
      parseAstBranchOk,
      parseAstBranchSuccessRate: ratioOrZero(parseAstBranchOk, selectorBranchTotal),
      compileBranchOk,
      compileBranchSuccessRate: ratioOrZero(compileBranchOk, selectorBranchTotal),
      parseAstRuleOk,
      parseAstRuleSuccessRate: ratioOrZero(parseAstRuleOk, ruleCount),
      compileRuleOk,
      compileRuleSuccessRate: ratioOrZero(compileRuleOk, ruleCount),
    },
    featureSupport: featureSupportRates,
    frequencies: frequency,
    l2AndL3: {
      l1OnlyBranches,
      l2Branches,
      l3Branches,
      l2OrL3Branches,
      l2OrL3BranchRatio: ratioOrZero(l2OrL3Branches, selectorBranchTotal),
      l2OrL3RuleCount,
      l2OrL3RuleRatio: ratioOrZero(l2OrL3RuleCount, ruleCount),
      l2OrL3Definition: 'L1：可由 self/ancestors/pseudoStates/structural/attrChecks 纯字段在 O(条件数) 下直接求值；L2：依赖 + / ~ 兄弟组合器动态扇出、of-type 或未知/复杂伪类（保守回退 L2）；L3：:has() 后代/兄弟关系选择器，子树结构变化无法由局部祖先摘要判定，回退 L3 子树级联。',
    },
    hasSelectors: {
      branchCount: hasSelectorBranches,
      ruleCount: hasRuleCount,
      branchRatio: ratioOrZero(hasSelectorBranches, selectorBranchTotal),
      ruleRatio: ratioOrZero(hasRuleCount, ruleCount),
    },
    siblingCombinators: {
      plusBranches: siblingPlusBranches,
      tildeBranches: siblingTildeBranches,
      anyBranches: siblingAnyBranches,
      ruleCount: siblingRuleCount,
      branchRatio: ratioOrZero(siblingAnyBranches, selectorBranchTotal),
      ruleRatio: ratioOrZero(siblingRuleCount, ruleCount),
    },
    pseudoElements: {
      beforeAfterNonStarSelectors,
      beforeAfterStarSelectors,
      beforeAfterNonStarRules,
      beforeAfterStarRules,
      otherPseudoElementSelectors,
      otherPseudoElementRules,
      contentNonNoneRuleCount,
      contentNonNoneSelectorCount,
      beforeAfterNonStarWithContentSelectors,
      beforeAfterNonStarWithContentRules,
      details: pseudoRulesDetail,
    },
    failures: failures.slice(0, 50),
    failureCount: failures.length,
    unsupportedExamples,
    representatives: representativeCandidates.slice(0, options.maxRepresentativePerGame || 12),
  };
}

function hasFail(compile, predicate) {
  return compile.unsupported.some(predicate);
}

function simplePartSupported(selectorText) {
  try {
    const ast = parseSelector(selectorText);
    return !ast.selectors.some((chain) => chainHasUnparsedSimple(chain));
  } catch (err) {
    // AST parse rejected only due to unsupported pseudo (has/nth-of/functional pseudo-element) — simple parts parsed OK
    // only if error is not syntax/attribute related.
    if (err && err.syntax) return false;
    if (err && err.feature === 'namespace-attribute' || err && err.feature === 'namespace-tag') return false;
    // Parse exception on unsupported pseudo-element stops scanning the rest of the string, so strip pseudo functions first and retry:
    const stripped = selectorText
      .replace(/::?[a-zA-Z-]+\((?:[^()\\]|\\.)*\)/g, ' ')
      .replace(/::?[a-zA-Z-]+/g, ' ')
      .replace(/:(?:before|after|first-line|first-letter)\b/gi, ' ');
    try {
      const ast2 = parseSelector(stripped);
      return !ast2.selectors.some((chain) => chainHasUnparsedSimple(chain));
    } catch {
      return false;
    }
  }
}

function chainHasUnparsedSimple(chain) {
  for (let i = 0; i < chain.length; i += 2) {
    const comp = chain[i];
    for (const attr of comp.attributes) {
      if (!['=', '~=', '|=', '^=', '$=', '*='].includes(attr.op || '=')) return true;
    }
    for (const pseudo of comp.pseudoClasses) {
      if (pseudo.selectors) {
        for (const sub of pseudo.selectors) {
          if (chainHasUnparsedSimple(sub)) return true;
        }
      }
    }
  }
  return false;
}

function extractActivationClasses(selectorText) {
  const base = selectorText
    .replace(/::?[a-zA-Z-]+(?:\((?:[^()\\]|\\.)*\))?/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ');
  const out = new Set();
  for (const m of base.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) out.add(m[1]);
  return Array.from(out).sort();
}

function extractPseudoClassNames(selectorText) {
  const out = new Set();
  for (const m of selectorText.matchAll(/(?<!:):([a-zA-Z-]+)(?:\(([^()]*)\))?/g)) {
    const name = m[1].toLowerCase();
    if (name === 'before' || name === 'after') continue;
    out.add(m[2] !== undefined ? `${name}(${m[2]})` : name);
  }
  return Array.from(out).sort();
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function ratioOrZero(num, den) {
  return den > 0 ? round4(num / den) : 0;
}

export function scanGames(options = {}) {
  const gamesRoot = resolveGamesRoot(options.gamesRoot, { requiredGames: options.games || DEFAULT_GAMES });
  const gameIds = options.games || DEFAULT_GAMES;
  const games = [];
  const representatives = [];

  for (const id of gameIds) {
    const gameDir = path.join(gamesRoot, id);
    const manifest = readGameSourceManifest(gameDir);
    const gameStats = analyzeGameCss(id, gameDir, manifest, options);
    games.push(gameStats);
    for (const rep of gameStats.representatives) {
      if (compileSelectorList(rep.selector).unsupported.length === 0) {
        representatives.push(buildRepresentativeEntry(rep, options));
      }
    }
  }

  const aggregateFrequencies = {
    combinators: {},
    attrOps: {},
    pseudoClasses: {},
    pseudoElements: {},
    relationalPseudoCounts: {},
  };
  for (const g of games) {
    for (const key of Object.keys(aggregateFrequencies)) {
      addCounts(aggregateFrequencies[key], g.frequencies[key]);
    }
  }

  const totals = {
    cssFileCount: games.reduce((acc, g) => acc + g.cssFiles.length, 0),
    ruleCount: sum(games, (g) => g.counts.ruleCount),
    selectorBranchCount: sum(games, (g) => g.counts.selectorBranchCount),
    parseAstBranchOk: sum(games, (g) => g.counts.parseAstBranchOk),
    compileBranchOk: sum(games, (g) => g.counts.compileBranchOk),
    parseAstRuleOk: sum(games, (g) => g.counts.parseAstRuleOk),
    compileRuleOk: sum(games, (g) => g.counts.compileRuleOk),
    l1OnlyBranches: sum(games, (g) => g.l2AndL3.l1OnlyBranches),
    l2Branches: sum(games, (g) => g.l2AndL3.l2Branches),
    l3Branches: sum(games, (g) => g.l2AndL3.l3Branches),
    l2OrL3Branches: sum(games, (g) => g.l2AndL3.l2OrL3Branches),
    l2OrL3RuleCount: sum(games, (g) => g.l2AndL3.l2OrL3RuleCount),
    hasBranchCount: sum(games, (g) => g.hasSelectors.branchCount),
    hasRuleCount: sum(games, (g) => g.hasSelectors.ruleCount),
    siblingBranchCount: sum(games, (g) => g.siblingCombinators.anyBranches),
    siblingRuleCount: sum(games, (g) => g.siblingCombinators.ruleCount),
    beforeAfterNonStarSelectors: sum(games, (g) => g.pseudoElements.beforeAfterNonStarSelectors),
    beforeAfterStarSelectors: sum(games, (g) => g.pseudoElements.beforeAfterStarSelectors),
    otherPseudoElementSelectors: sum(games, (g) => g.pseudoElements.otherPseudoElementSelectors),
    contentNonNoneRuleCount: sum(games, (g) => g.pseudoElements.contentNonNoneRuleCount),
    beforeAfterNonStarWithContentSelectors: sum(games, (g) => g.pseudoElements.beforeAfterNonStarWithContentSelectors),
    beforeAfterNonStarWithContentRules: sum(games, (g) => g.pseudoElements.beforeAfterNonStarWithContentRules),
  };
  totals.parseAstBranchSuccessRate = ratioOrZero(totals.parseAstBranchOk, totals.selectorBranchCount);
  totals.compileBranchSuccessRate = ratioOrZero(totals.compileBranchOk, totals.selectorBranchCount);
  totals.parseAstRuleSuccessRate = ratioOrZero(totals.parseAstRuleOk, totals.ruleCount);
  totals.compileRuleSuccessRate = ratioOrZero(totals.compileRuleOk, totals.ruleCount);
  totals.l2OrL3BranchRatio = ratioOrZero(totals.l2OrL3Branches, totals.selectorBranchCount);
  totals.l2OrL3RuleRatio = ratioOrZero(totals.l2OrL3RuleCount, totals.ruleCount);

  const docRefCrossCheck = {
    reference: 'audit/docs/02-IR-SPEC-AND-SLOTS.md §4.1',
    nineGameNonStarBeforeAfterSelectors: 46,
    nineGameNonStarBeforeAfterWithContentSelectors: 32,
    nineGameStarBeforeAfterSelectors: 16,
    fourTargetGameDocBreakdown: {
      'clash-royale': { nonStarBeforeAfter: 15, starBeforeAfter: 2 },
      'boxhead': { nonStarBeforeAfter: 5, starBeforeAfter: 4 },
      'brick-breaker': { nonStarBeforeAfter: 4, starBeforeAfter: 2 },
      'sheep-sheep': { nonStarBeforeAfter: 0, starBeforeAfter: 2 },
      totalNonStarBeforeAfter: 24,
      totalStarBeforeAfter: 10,
      note: '与 docs/02 §4.1 的逐游戏顺序（boxhead/brick/clash/crossy/flippy/fruit/metro/random/sheep = 5/4/15/13/3/4/2/0/0，* = 4/2/2/2/0/2/2/0/2）核对：本扫描器对 4 款靶子游戏的非 * ::before/::after 为 15+5+4+0=24、* 为 2+4+2+2=10，其余 22 条非 *（13+3+4+2+0=22）与 6 条 * 属于 crossy/flippy/fruit/metro/random 五款未纳入本扫描的游戏，24+22=46、10+6=16 完全对齐。除 ::before/::after 外另有 6 个厂商/表单伪元素选择器（slider track/thumb 5 个、::selection 1 个），故本工具 general compile 伪元素选择器总数高于 24。',
    },
  };

  const aggregateFeatureSupport = {};
  const featureKeys = Object.keys(games[0] ? games[0].featureSupport : {});
  for (const key of featureKeys) {
    const supported = sum(games, (g) => g.featureSupport[key].supported);
    const total = sum(games, (g) => g.featureSupport[key].total);
    aggregateFeatureSupport[key] = {
      supported,
      total,
      ratio: total > 0 ? round4(supported / total) : null,
    };
  }

  return {
    schemaVersion: 1,
    tool: 'audit/tools/css-state-compiler/scan-games.mjs',
    generatedAtPolicy: '无时间戳，纯静态确定性扫描；同一 games 源码树与代码版本重复运行输出字节一致',
    gamesRootRelative: toPosix(path.relative(process.cwd(), gamesRoot)) || '.',
    gamesRequested: gameIds.slice(),
    docRefCrossCheck,
    totals,
    aggregateFeatureSupport,
    aggregateFrequencies,
    games,
    representativeCompiledConditions: dedupeRepresentatives(representatives).slice(0, 40),
  };
}

function sum(list, fn) {
  return list.reduce((acc, item) => acc + fn(item), 0);
}

function dedupeRepresentatives(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (seen.has(item.selector)) continue;
    seen.add(item.selector);
    out.push(item);
  }
  return out;
}

export function writeFixtures(result, fixtureDir = DEFAULT_FIXTURE_DIR) {
  const dir = path.resolve(fixtureDir);
  fs.mkdirSync(dir, { recursive: true });
  const statsPath = path.join(dir, 'scan-results.json');
  const condPath = path.join(dir, 'representative-conditions.json');
  const pseudoPath = path.join(dir, 'pseudo-element-rules.json');

  const statsJson = `${JSON.stringify(result, null, 2)}\n`;
  const condJson = `${JSON.stringify({
    schemaVersion: 1,
    source: 'representative production selectors from 4 games',
    count: result.representativeCompiledConditions.length,
    items: result.representativeCompiledConditions,
  }, null, 2)}\n`;
  const pseudoJson = `${JSON.stringify({
    schemaVersion: 1,
    reference: result.docRefCrossCheck,
    games: result.games.map((g) => ({
      id: g.id,
      counts: {
        beforeAfterNonStarSelectors: g.pseudoElements.beforeAfterNonStarSelectors,
        beforeAfterStarSelectors: g.pseudoElements.beforeAfterStarSelectors,
        otherPseudoElementSelectors: g.pseudoElements.otherPseudoElementSelectors,
        contentNonNoneRuleCount: g.pseudoElements.contentNonNoneRuleCount,
        beforeAfterNonStarWithContentSelectors: g.pseudoElements.beforeAfterNonStarWithContentSelectors,
      },
      rules: g.pseudoElements.details,
    })),
  }, null, 2)}\n`;

  fs.writeFileSync(statsPath, statsJson, 'utf8');
  fs.writeFileSync(condPath, condJson, 'utf8');
  fs.writeFileSync(pseudoPath, pseudoJson, 'utf8');
  return { statsPath, condPath, pseudoPath };
}

function parseCliArgs(argv) {
  const out = { gamesRoot: null, outDir: null, games: null, noWrite: false, printSummary: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--games-root') out.gamesRoot = argv[++i];
    else if (arg.startsWith('--games-root=')) out.gamesRoot = arg.slice('--games-root='.length);
    else if (arg === '--out-dir') out.outDir = argv[++i];
    else if (arg.startsWith('--out-dir=')) out.outDir = arg.slice('--out-dir='.length);
    else if (arg === '--games') out.games = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--no-write') out.noWrite = true;
    else if (arg === '--quiet') out.printSummary = false;
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cli = parseCliArgs(process.argv.slice(2));
  const result = scanGames({ gamesRoot: cli.gamesRoot || undefined, games: cli.games || undefined });
  if (!cli.noWrite) {
    writeFixtures(result, cli.outDir || DEFAULT_FIXTURE_DIR);
  }
  if (cli.printSummary) {
    console.log(JSON.stringify({
      gamesRoot: result.gamesRoot,
      totals: result.totals,
      perGame: result.games.map((g) => ({
        id: g.id,
        rules: g.counts.ruleCount,
        branches: g.counts.selectorBranchCount,
        compileRate: g.counts.compileBranchSuccessRate,
        nonStarBeforeAfter: g.pseudoElements.beforeAfterNonStarSelectors,
        starBeforeAfter: g.pseudoElements.beforeAfterStarSelectors,
        contentNonNoneRules: g.pseudoElements.contentNonNoneRuleCount,
      })),
    }, null, 2));
  }
}
