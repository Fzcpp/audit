import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { analyzeSkeleton } from '../m0/skeleton.mjs';
import { readGameSourceManifest } from '../m0/paths.mjs';
import { scanProject } from '../m0/template-scanner.mjs';
import {
  DEFAULT_BAKE_VIEWPORT,
  buildFullPayloadForSkeleton,
  planTemplateBake,
} from './bake-lk2.mjs';
import {
  createGameStyleEnvironment,
  computeSkeletonInitialStyles,
  isDir,
  isFile,
  readTextLf,
} from './style-resolver.mjs';

export const LK2_BAKER_NODE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_AUDIT_ROOT = path.resolve(LK2_BAKER_NODE_DIR, '..', '..');

export function normalizeLf(text) {
  return String(text).replace(/\r\n?/g, '\n');
}

function mainRepoRootFrom(auditRoot) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(auditRoot),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (commonDir) return path.resolve(path.dirname(commonDir));
  } catch {}
  return path.dirname(auditRoot);
}

export function resolveTyporaRootForBaker(options = {}) {
  const auditRoot = path.resolve(options.auditRoot || DEFAULT_AUDIT_ROOT);
  const env = options.env || process.env;
  const candidates = [];
  if (options.typoraRoot) candidates.push(path.resolve(options.typoraRoot));
  if (env && env.AUDIT_TYPORA_ROOT) candidates.push(path.resolve(env.AUDIT_TYPORA_ROOT));
  candidates.push(path.resolve(auditRoot, '..', 'typora-wt-audit'));
  candidates.push(path.join(mainRepoRootFrom(auditRoot), 'typora-wt-audit'));
  for (const c of candidates) {
    if (isFile(path.join(c, 'package.json')) && isFile(path.join(c, 'layout-kernel', 'dist', 'layout_kernel.wasm'))) return c;
  }
  return null;
}

export function resolveGamesRootForBaker(options = {}) {
  const auditRoot = path.resolve(options.auditRoot || DEFAULT_AUDIT_ROOT);
  const env = options.env || process.env;
  const candidates = [];
  if (options.gamesRoot) candidates.push(path.resolve(options.gamesRoot));
  if (env && env.AUDIT_GAMES_ROOT) candidates.push(path.resolve(env.AUDIT_GAMES_ROOT));
  candidates.push(path.resolve(auditRoot, '..', 'games'));
  candidates.push(path.join(mainRepoRootFrom(auditRoot), 'games'));
  for (const c of candidates) {
    const markersOk = ['clash-royale', 'boxhead', 'brick-breaker', 'sheep-sheep']
      .every((id) => isFile(path.join(c, id, 'lowpoly.json')));
    if (markersOk) return c;
  }
  return null;
}

export function loadTyporaRuntimeModules(typoraRoot) {
  const imp = (rel) => import(pathToFileURL(path.join(typoraRoot, rel)).href);
  return Promise.all([
    imp('compat/src/css/compile.js'),
    imp('compat/src/ui/tree.js'),
    imp('src/layout/rust-backend.js'),
    imp('src/page/svg-markup.js'),
  ]).then(([compileMod, treeMod, backendMod, svgMod]) => ({
    compileCSS: compileMod.compileCSS,
    UINode: treeMod.UINode,
    layoutStyleOf: treeMod.layoutStyleOf,
    setActiveRules: treeMod.setActiveRules,
    setActiveVariables: treeMod.setActiveVariables,
    setMediaEnvironment: treeMod.setMediaEnvironment,
    setActivePseudoRules: treeMod.setActivePseudoRules,
    rootFontSizeOf: treeMod.rootFontSizeOf,
    compactStyle: backendMod.compactStyle,
    nativeInputIntrinsicSizing: backendMod.nativeInputIntrinsicSizing,
    svgIntrinsicOf: svgMod.svgIntrinsicOf,
  }));
}

export function extractM0aTemplateSkeletons(m0aReport, gamesRoot, options = {}) {
  if (!m0aReport || !Array.isArray(m0aReport.games)) throw new TypeError('extractM0aTemplateSkeletons: invalid m0a report');
  const gamesOut = [];
  const missing = [];
  for (const g of m0aReport.games) {
    const gameId = g.id;
    if (options.gameIds && !options.gameIds.includes(gameId)) continue;
    const gameDir = path.join(gamesRoot, gameId);
    if (!isDir(gameDir)) throw new Error(`Game directory not found: ${gameDir}`);
    const manifest = readGameSourceManifest(gameDir);
    const fileEntries = manifest.candidateFiles.map((rel) => ({
      file: rel,
      source: normalizeLf(fs.readFileSync(path.join(gameDir, rel), 'utf8')),
    }));
    for (const sc of manifest.inlineScripts || []) {
      fileEntries.push({
        file: `${sc.file}#script-${sc.index}`,
        source: normalizeLf(sc.code),
        lineOffset: sc.line - 1,
      });
    }
    const scan = scanProject(fileEntries);
    const byId = new Map();
    for (const frag of scan.fragments) if (!byId.has(frag.templateSourceId)) byId.set(frag.templateSourceId, frag);

    const templates = [];
    const topTemplates = Array.isArray(g.topTemplates) ? g.topTemplates : [];
    for (let ti = 0; ti < topTemplates.length; ti += 1) {
      const top = topTemplates[ti];
      const frag = byId.get(top.templateSourceId);
      if (!frag) {
        missing.push({ gameId, templateSourceId: top.templateSourceId, reason: 'fragment not found by M0 scanner in current source' });
        continue;
      }
      const sk = analyzeSkeleton(frag);
      if (sk.componentShapeKey !== top.componentShapeKey) {
        throw new Error(`Skeleton mismatch for ${gameId} ${top.templateSourceId}: current ${sk.componentShapeKey} != M0a ${top.componentShapeKey}`);
      }
      templates.push({
        gameId,
        frameIndexInGame: ti,
        m0aRank: top.rank !== undefined ? top.rank : ti + 1,
        templateSourceId: top.templateSourceId,
        variantKey: 'default',
        componentShapeKey: sk.componentShapeKey,
        componentShapeSignature: sk.componentShapeSignature,
        skeletonElementCount: sk.elementCount,
        fragmentKind: frag.fragmentKind,
        parentTemplateSourceId: frag.parentTemplateSourceId || null,
        isChildTemplate: Boolean(frag.isChildTemplate),
        file: top.file || frag.file,
        startLine: top.startLine || frag.startLine,
        startColumn: top.startColumn || frag.startColumn,
        slotCounts: top.slotCounts || sk.slots,
        slotTotal: top.slotTotal !== undefined ? top.slotTotal : sk.slotTotal,
        slotDetails: sk.slotDetails.map((d) => ({
          type: d.type,
          exprIndex: d.exprIndex,
          context: d.context,
          where: d.where,
          attrName: d.attrName || null,
          path: d.path || null,
        })),
        fragmentExprCount: Array.isArray(frag.exprs) ? frag.exprs.length : 0,
        exprContexts: (frag.exprs || []).map((e) => ({ context: e.context })),
        hostContexts: (frag.hostContexts || []).map((hc) => ({
          tag: hc.tag,
          staticClasses: (hc.staticClasses || []).slice(),
          possibleClasses: (hc.possibleClasses || []).slice(),
        })),
        variationEvidenceSummary: (top.variationEvidence || []).map((ev) => ({
          slotType: ev.slotType,
          context: ev.context,
          attrName: ev.attrName || null,
          branchOrInlineLiterals: (ev.branchOrInlineLiterals || []).slice(0, 4),
          arrayElementVariation: (ev.arrayElementVariation || []).map((v) => ({
            field: v.field,
            sampleValues: (v.sampleValues || []).slice(0, 4),
          })),
        })),
        skeleton: {
          tree: sk.tree,
          elementRecords: sk.elementRecords.map((r) => ({
            index: r.index,
            tag: r.tag,
            path: r.path,
            parentIndex: r.parentIndex,
            staticClasses: r.staticClasses,
            attrs: r.attrs.map((a) => ({ name: a.name, nameLower: a.nameLower || String(a.name).toLowerCase(), value: a.value })),
          })),
        },
      });
    }

    gamesOut.push({
      gameId,
      gameDir,
      gitCommit: g.gitCommit || manifest.gitCommit || null,
      entry: g.entry || manifest.entry,
      htmlEntry: g.htmlEntry || manifest.htmlEntry,
      cssFiles: g.cssFiles || manifest.cssFiles,
      topTemplatesCount: topTemplates.length,
      matchedTemplateCount: templates.length,
      manifest,
      templates,
    });
  }
  return { games: gamesOut, missing };
}

export function bakeSkeletonsFromExtracted(extracted, options = {}) {
  const viewport = options.viewport || DEFAULT_BAKE_VIEWPORT;
  const typoraModules = options.typoraModules;
  if (!typoraModules) throw new TypeError('bakeSkeletonsFromExtracted: typoraModules is required (pure cascade modules loaded from typora)');

  const plans = [];
  const gameSummaries = [];
  const bakedDetailsByGame = new Map();
  let globalFrameIndex = 0;

  for (const g of extracted.games) {
    const env = createGameStyleEnvironment({
      gameDir: g.gameDir,
      gameId: g.gameId,
      typoraModules,
      viewport,
      manifest: g.manifest,
    });
    const gamePlans = [];
    const gameDetail = [];
    for (const t of g.templates) {
      const localFrameIndex = g.templates.indexOf(t);
      const sk = t.skeleton;
      const pseudoTop = {
        templateSourceId: t.templateSourceId,
        variationEvidence: t.variationEvidenceSummary || [],
        slotCounts: t.slotCounts,
      };
      const pseudoFrag = {
        hostContexts: t.hostContexts || [],
        exprs: (t.exprContexts || []).map((e, idx) => ({ expr: `slot${idx}`, context: e.context })),
      };

      const globalFi = globalFrameIndex++;
      const styleResult = computeSkeletonInitialStyles(env, sk, pseudoFrag, pseudoTop);
      const nodes = sk.elementRecords.map((r) => ({
        parentLocalIndex: r.parentIndex < 0 ? null : r.parentIndex,
        tag: r.tag,
        staticClasses: r.staticClasses,
      }));

      // Fixed-length placeholder tree_key ('ir:l2:_' = 7 bytes, matching default pool keys 'ir:l2:0'..'ir:l2:7').
      const treeKey = options.templateTreeKey || undefined;
      const orderedIdxMap = new Int32Array(nodes.length).fill(-1);
      const roots = [];
      for (let i = 0; i < nodes.length; i += 1) {
        if (nodes[i].parentLocalIndex === null) roots.push(i);
      }
      const bfsQ = roots.slice();
      for (let q = 0; q < bfsQ.length; q += 1) {
        const cur = bfsQ[q];
        for (let j = 0; j < nodes.length; j += 1) {
          if (nodes[j].parentLocalIndex === cur) bfsQ.push(j);
        }
      }
      bfsQ.forEach((orig, bfsIdx) => { orderedIdxMap[orig] = bfsIdx; });
      const pathToOwnerBfs = new Map();
      for (const r of sk.elementRecords) {
        if (orderedIdxMap[r.index] >= 0) pathToOwnerBfs.set(r.path, orderedIdxMap[r.index]);
      }

      const plan = planTemplateBake({
        templateSourceId: t.templateSourceId,
        variantKey: t.variantKey,
        gameId: g.gameId,
        frameIndex: globalFi,
        viewport,
        treeKey,
        nodes,
        layouts: styleResult.layouts,
        slotDetails: t.slotDetails || [],
        slotCounts: t.slotCounts,
        pathToOwnerBfs,
      }, { viewport, gameId: g.gameId, frameIndex: globalFi });

      plan.frame.meta = {
        gameId: g.gameId,
        gameLocalFrameIndex: localFrameIndex,
        m0aRank: t.m0aRank,
        templateSourceId: t.templateSourceId,
        variantKey: t.variantKey,
        componentShapeKey: t.componentShapeKey,
        componentShapeSignature: t.componentShapeSignature,
        file: t.file,
        startLine: t.startLine,
        startColumn: t.startColumn,
        fragmentKind: t.fragmentKind,
        parentTemplateSourceId: t.parentTemplateSourceId,
        slotCounts: t.slotCounts,
        slotTotal: t.slotTotal,
        componentSlotCount: plan.componentSlots.length,
        slotCountMatchesM0a: plan.componentSlots.length === (t.slotDetails ? t.slotDetails.length : t.slotTotal),
        nodeSlotOwnershipSum: plan.nodes.reduce((acc, n) => acc + n.slotLocalCount, 0),
        styleCountInFrame: plan.prebake.styleCount,
        textCountInFrame: plan.prebake.textCount,
        frameByteLength: plan.frame.bytes.byteLength,
        varint5SlotCount: plan.frame.slots.length,
        rootFontSizePx: styleResult.rootFontSizePx,
        htmlClasses: styleResult.htmlClasses,
        bodyClasses: styleResult.bodyClasses,
        hostContext: styleResult.hostContext,
        hostContextCount: styleResult.hostContextCount,
        styleStats: styleResult.stats,
      };
      plan.runtimeFullPayload = buildFullPayloadForSkeleton({
        nodes: plan.nodes.map((n) => ({
          parentLocalIndex: n.parentLocalIndex,
          tag: n.tag,
          order: n.order,
          style: n.style,
          textBundle: n.textBundle,
          ...(n.intrinsic ? { intrinsic: n.intrinsic } : {}),
        })),
        viewport,
        treeKey,
      });

      plans.push(plan);
      gamePlans.push(plan);
      gameDetail.push(plan.frame.meta);
    }
    gameSummaries.push({
      gameId: g.gameId,
      gameDir: g.gameDir,
      gitCommit: g.gitCommit,
      entry: g.entry,
      htmlEntry: g.htmlEntry,
      cssFiles: g.cssFiles,
      cssSources: env.cssSources,
      templateCount: gamePlans.length,
      m0aTopTemplateCount: g.topTemplatesCount,
      nodeCount: gamePlans.reduce((a, p) => a + p.nodes.length, 0),
      varint5SlotCount: gamePlans.reduce((a, p) => a + p.frame.slots.length, 0),
      lk2FrameBytesTotal: gamePlans.reduce((a, p) => a + p.frame.bytes.byteLength, 0),
      cssRuleCount: env.compiled.rules.length,
    });
    bakedDetailsByGame.set(g.gameId, gameDetail);
  }

  return { plans, gameSummaries, bakedDetailsByGame };
}

export function loadM0aReportLf(reportPath) {
  const abs = path.resolve(reportPath);
  const text = readTextLf(abs);
  return { report: JSON.parse(text), sha256InputText: text, path: abs };
}
