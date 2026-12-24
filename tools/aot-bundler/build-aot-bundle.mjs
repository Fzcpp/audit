import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { parseHtmlTemplate, instantiateAotTemplate } from './html-template-parser.mjs';
import { scanProject } from '../m0/template-scanner.mjs';
import { readGameSourceManifest, resolveGamesRoot } from '../m0/paths.mjs';

export { instantiateAotTemplate };

const BUNDLER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_DIR = path.resolve(BUNDLER_DIR, '..', '..');
export const DEFAULT_REPORT_PATH = path.join(AUDIT_DIR, 'reports', 'm0a', 'm0a-results.json');
export const DEFAULT_GENERATED_DIR = path.join(BUNDLER_DIR, 'generated');
export const DEFAULT_SNAPSHOT_PATH = path.join(BUNDLER_DIR, 'm0a-template-skeletons.json');
export const DEFAULT_GAMES = Object.freeze(['clash-royale', 'boxhead', 'brick-breaker', 'sheep-sheep']);
export const BUNDLE_SCHEMA_VERSION = 'aot-template-bundle-1';
export const SNAPSHOT_SCHEMA_VERSION = 'aot-m0a-skeleton-snapshot-1';

function toLf(text) {
  return String(text).replace(/\r\n?/g, '\n');
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort(codeUnitCompare);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

export function loadM0aReport(reportPath = DEFAULT_REPORT_PATH) {
  const absPath = path.resolve(reportPath);
  const rawText = toLf(fs.readFileSync(absPath, 'utf8'));
  const report = JSON.parse(rawText);
  return {
    report,
    reportPath: absPath,
    reportBytes: Buffer.from(rawText, 'utf8'),
    sourceReportSha256: sha256Hex(Buffer.from(rawText, 'utf8')),
  };
}

export function collectNonLiteralInnerHtmlSites(report, gameIds = DEFAULT_GAMES) {
  const out = [];
  const games = Array.isArray(report && report.games) ? report.games : [];
  for (const g of games) {
    if (!g || !gameIds.includes(g.id)) continue;
    const sites = (g.innerHtmlStats && Array.isArray(g.innerHtmlStats.nonLiteralSites)) ? g.innerHtmlStats.nonLiteralSites : [];
    for (const s of sites) {
      out.push({
        gameId: g.id,
        file: s.file,
        line: s.line,
        column: s.column,
        targetExpr: s.targetExpr,
        operator: s.operator,
        rhsText: s.rhsText,
        status: s.status || 'non-literal',
        reason: 'non-literal innerHTML assignment without static literal skeleton',
      });
    }
  }
  return out;
}

export function extractSourceSkeletons(report, options = {}) {
  if (!report || !Array.isArray(report.games)) {
    throw new TypeError('extractSourceSkeletons: report must contain a games array');
  }
  const gamesRoot = resolveGamesRoot(options.gamesRoot, { auditDir: AUDIT_DIR });
  const records = {};
  const perGame = {};

  for (const g of report.games) {
    if (!g || typeof g.id !== 'string') continue;
    const gameId = g.id;
    const gameDir = path.join(gamesRoot, gameId);
    const manifest = readGameSourceManifest(gameDir);
    const fileEntries = manifest.candidateFiles.map((rel) => ({
      file: rel,
      source: toLf(fs.readFileSync(path.join(gameDir, rel), 'utf8')),
    }));
    for (const sc of manifest.inlineScripts) {
      fileEntries.push({
        file: `${sc.file}#script-${sc.index}`,
        source: toLf(sc.code),
        lineOffset: sc.line - 1,
      });
    }
    const scan = scanProject(fileEntries);
    const bySourceId = new Map();
    for (const frag of scan.fragments) {
      if (!bySourceId.has(frag.templateSourceId)) bySourceId.set(frag.templateSourceId, []);
      bySourceId.get(frag.templateSourceId).push(frag);
    }
    records[gameId] = {};
    perGame[gameId] = { fragmentsInScan: scan.fragments.length, recordedTopTemplates: (g.topTemplates || []).length };
    for (const t of g.topTemplates || []) {
      const candidates = bySourceId.get(t.templateSourceId) || [];
      const exact = candidates.find((f) => (
        f.file === t.file
        && f.startLine === t.startLine
        && f.startColumn === t.startColumn
        && f.fragmentKind === t.fragmentKind
        && f.rawSkeletonText !== undefined
      )) || candidates[0] || null;
      if (exact) {
        records[gameId][t.templateSourceId] = {
          rawSkeletonText: toLf(exact.rawSkeletonText),
          fragmentKind: exact.fragmentKind,
          file: t.file,
          line: t.startLine,
          column: t.startColumn,
          exprs: (exact.exprs || []).map((e) => ({ index: e.index, expr: e.expr, context: e.context })),
        };
      }
    }
  }

  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    games: records,
    sourceReportSha256: options.sourceReportSha256 || null,
    extractionSummary: perGame,
  };
}

export function writeSourceSkeletonSnapshot(snapshot, outPath = DEFAULT_SNAPSHOT_PATH) {
  const absPath = path.resolve(outPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const text = `${JSON.stringify(snapshot, null, 2)}\n`;
  fs.writeFileSync(absPath, text, 'utf8');
  return { path: absPath, bytes: Buffer.byteLength(text, 'utf8') };
}

function buildBundleDataSource(aotTemplates) {
  const body = canonicalJson(aotTemplates);
  return [
    '// Generated by tools/aot-bundler/build-aot-bundle.mjs — pure data, no runtime DOM dependency.',
    `export const AOT_TEMPLATES = deepFreeze(${body});`,
    '',
    'function deepFreeze(value) {',
    "  if (value && typeof value === 'object' && !Object.isFrozen(value)) {",
    '    for (const key of Object.keys(value)) deepFreeze(value[key]);',
    '    Object.freeze(value);',
    '  }',
    '  return value;',
    '}',
    '',
  ].join('\n');
}

export function buildAotBundle(options = {}) {
  const reportPath = options.reportPath ? path.resolve(options.reportPath) : DEFAULT_REPORT_PATH;
  const rawReportText = toLf(fs.readFileSync(reportPath, 'utf8'));
  const report = options.reportOverride !== undefined ? options.reportOverride : JSON.parse(rawReportText);
  const sourceReportSha256 = sha256Hex(Buffer.from(rawReportText, 'utf8'));
  const gameIds = Array.isArray(options.games) && options.games.length ? options.games.slice() : DEFAULT_GAMES.slice();

  let snapshot = options.skeletonSnapshot || null;
  if (options.refreshSources) {
    snapshot = extractSourceSkeletons(report, { gamesRoot: options.gamesRoot, sourceReportSha256 });
  }
  if (!snapshot) {
    const snapshotPath = options.snapshotPath ? path.resolve(options.snapshotPath) : DEFAULT_SNAPSHOT_PATH;
    if (!fs.existsSync(snapshotPath)) {
      snapshot = extractSourceSkeletons(report, { gamesRoot: options.gamesRoot, sourceReportSha256 });
    } else {
      snapshot = JSON.parse(toLf(fs.readFileSync(snapshotPath, 'utf8')));
    }
  }

  const nonLiteralSites = collectNonLiteralInnerHtmlSites(report, gameIds);
  const aotTemplates = {};
  const skippedTemplates = [];
  const perGame = {};
  let totalCandidates = 0;
  let totalCompiled = 0;

  const reportGames = Array.isArray(report.games) ? report.games : [];
  for (const gameId of gameIds) {
    const g = reportGames.find((item) => item && item.id === gameId);
    if (!g) {
      throw new Error(`buildAotBundle: game "${gameId}" not found in ${reportPath}`);
    }
    const entries = Array.isArray(g.topTemplates) ? g.topTemplates : [];
    totalCandidates += entries.length;
    const skeletonsForGame = (snapshot.games && snapshot.games[gameId]) || {};
    aotTemplates[gameId] = {};
    let compiledCount = 0;
    const skippedIds = [];

    for (const entry of entries) {
      const templateSourceId = entry && entry.templateSourceId ? entry.templateSourceId : '(missing-templateSourceId)';
      const snapshotRec = skeletonsForGame[templateSourceId] || null;
      const htmlInput = entry && typeof entry.html === 'string'
        ? entry.html
        : (entry && typeof entry.rawSkeletonText === 'string' ? entry.rawSkeletonText : null);
      const sourceHtml = htmlInput !== null ? htmlInput : (snapshotRec ? snapshotRec.rawSkeletonText : null);

      if (typeof sourceHtml !== 'string') {
        skippedTemplates.push({
          gameId,
          templateSourceId,
          file: (entry && entry.file) || null,
          line: (entry && entry.startLine) || null,
          col: (entry && entry.startColumn) || null,
          reason: 'template html/rawSkeletonText not present in report entry and no matching source skeleton found',
        });
        skippedIds.push(templateSourceId);
        continue;
      }

      try {
        const parsed = parseHtmlTemplate(sourceHtml, { exprs: snapshotRec ? snapshotRec.exprs : null });
        const elemNodeCount = parsed.nodes.filter((n) => n.tag !== '#text').length;
        if (Number.isInteger(entry.skeletonElementCount) && parsed.nodes.filter((n) => n.tag !== '#text').length !== entry.skeletonElementCount) {
          throw new Error(`parsed element count ${elemNodeCount} != M0a skeletonElementCount ${entry.skeletonElementCount}`);
        }
        if (entry.tagShapeKey && parsed.tagShapeKey !== entry.tagShapeKey) {
          throw new Error('parsed tagShapeKey does not match M0a report tagShapeKey');
        }
        if (entry.componentShapeKey && parsed.componentShapeKey !== entry.componentShapeKey) {
          throw new Error('parsed componentShapeKey does not match M0a report componentShapeKey');
        }

        const expectedSlotTotal = Number.isInteger(entry.slotTotal) ? entry.slotTotal : null;
        if (expectedSlotTotal !== null && parsed.slotDescriptors.length !== expectedSlotTotal) {
          throw new Error(`parsed slot count ${parsed.slotDescriptors.length} != M0a slotTotal ${expectedSlotTotal}`);
        }
        if (entry.slotCounts) {
          for (const [bucket, count] of Object.entries(entry.slotCounts)) {
            if ((parsed.slotCounts[bucket] || 0) !== count) {
              throw new Error(`parsed ${bucket} count ${parsed.slotCounts[bucket] || 0} != M0a ${count}`);
            }
          }
        }

        aotTemplates[gameId][templateSourceId] = {
          nodes: parsed.nodes,
          roots: parsed.rootIndices,
          slots: parsed.slotDescriptors,
          meta: {
            templateSourceId,
            file: entry.file,
            line: entry.startLine,
            col: entry.startColumn,
            fragmentKind: entry.fragmentKind || (snapshotRec && snapshotRec.fragmentKind) || null,
            skeletonElementCount: elemNodeCount,
            slotTotal: parsed.slotDescriptors.length,
            slotCounts: parsed.slotCounts,
            tagShapeKey: entry.tagShapeKey || parsed.tagShapeKey,
            componentShapeKey: entry.componentShapeKey || parsed.componentShapeKey,
            componentShapeSignature: entry.componentShapeSignature || parsed.componentShapeSignature,
            parentTemplateSourceId: entry.parentTemplateSourceId || null,
          },
        };
        compiledCount += 1;
      } catch (err) {
        skippedTemplates.push({
          gameId,
          templateSourceId,
          file: (entry && entry.file) || null,
          line: (entry && entry.startLine) || null,
          col: (entry && entry.startColumn) || null,
          reason: String(err && err.message ? err.message : err),
        });
        skippedIds.push(templateSourceId);
      }
    }

    aotTemplates[gameId] = Object.fromEntries(
      Object.keys(aotTemplates[gameId]).sort(codeUnitCompare).map((k) => [k, aotTemplates[gameId][k]]),
    );
    totalCompiled += compiledCount;
    perGame[gameId] = {
      candidateTemplates: entries.length,
      topTemplatesAvailable: g.topTemplatesTotalAvailable !== undefined ? g.topTemplatesTotalAvailable : entries.length,
      compiledTemplates: compiledCount,
      successCount: compiledCount,
      skippedTemplates: skippedIds.length,
      skippedTemplateIds: skippedIds.slice().sort(codeUnitCompare),
      nonLiteralInnerHtmlSites: nonLiteralSites.filter((s) => s.gameId === gameId).length,
    };
  }

  const sortedSkipped = skippedTemplates.slice().sort((a, b) => (
    codeUnitCompare(a.gameId, b.gameId) || codeUnitCompare(a.templateSourceId, b.templateSourceId)
  ));
  const frozenTemplates = deepFreeze(aotTemplates);
  const bundleDataSource = buildBundleDataSource(frozenTemplates);
  const bundleSha256 = sha256Hex(Buffer.from(bundleDataSource, 'utf8'));

  const manifest = {
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    sourceReportPath: 'reports/m0a/m0a-results.json',
    sourceReportSha256,
    bundleDataFile: 'bundle-data.mjs',
    bundleSha256,
    bundleSha256Algorithm: 'sha256 of UTF-8 bytes of bundle-data.mjs (LF)',
    skeletonSourceMode: 'tools/m0 scanProject rawSkeletonText (committed snapshot in m0a-template-skeletons.json)',
    totalTemplates: totalCandidates,
    attemptedTemplates: totalCandidates,
    parsedCount: totalCompiled,
    successCount: totalCompiled,
    skippedCount: sortedSkipped.length,
    skippedNonLiteralCount: nonLiteralSites.length,
    games: Object.fromEntries(gameIds.map((id) => [id, perGame[id]])),
    perGame: Object.fromEntries(gameIds.map((id) => [id, {
      total: perGame[id].candidateTemplates,
      success: perGame[id].successCount,
      skipped: perGame[id].skippedTemplates,
    }])),
    skippedTemplates: sortedSkipped,
    nonLiteralInnerHtmlSites: nonLiteralSites,
  };

  return {
    aotTemplates: frozenTemplates,
    manifest,
    bundleDataSource,
    manifestJsonText: `${JSON.stringify(manifest, null, 2)}\n`,
    snapshot,
  };
}

export function writeAotBundleArtifacts(result, outDir = DEFAULT_GENERATED_DIR) {
  const absOutDir = path.resolve(outDir);
  fs.mkdirSync(absOutDir, { recursive: true });
  const bundlePath = path.join(absOutDir, 'bundle-data.mjs');
  const manifestPath = path.join(absOutDir, 'manifest.json');
  fs.writeFileSync(bundlePath, result.bundleDataSource, 'utf8');
  fs.writeFileSync(manifestPath, result.manifestJsonText, 'utf8');
  return { outDir: absOutDir, bundlePath, manifestPath };
}

export function parseBuildCliArgs(argv = []) {
  const opts = {
    reportPath: DEFAULT_REPORT_PATH,
    outDir: DEFAULT_GENERATED_DIR,
    gamesRoot: undefined,
    snapshotPath: DEFAULT_SNAPSHOT_PATH,
    writeSnapshot: false,
    refreshSources: false,
    help: false,
  };
  const args = Array.from(argv);
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i];
    const [flag, inlineVal] = raw.startsWith('--') && raw.includes('=') ? [raw.slice(0, raw.indexOf('=')), raw.slice(raw.indexOf('=') + 1)] : [raw, undefined];
    const nextVal = () => {
      if (inlineVal !== undefined) return inlineVal;
      if (i + 1 >= args.length) throw new Error(`Missing value for ${flag}`);
      i += 1;
      return args[i];
    };
    if (flag === '--help' || flag === '-h') opts.help = true;
    else if (flag === '--report') opts.reportPath = path.resolve(nextVal());
    else if (flag === '--out') opts.outDir = path.resolve(nextVal());
    else if (flag === '--games-root') opts.gamesRoot = path.resolve(nextVal());
    else if (flag === '--snapshot') opts.snapshotPath = path.resolve(nextVal());
    else if (flag === '--write-snapshot') opts.writeSnapshot = true;
    else if (flag === '--refresh-sources') opts.refreshSources = true;
    else throw new Error(`Unknown CLI option: ${raw}`);
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseBuildCliArgs(argv);
  if (opts.help) {
    console.log([
      'Usage: node tools/aot-bundler/build-aot-bundle.mjs [options]',
      '  --report <path>       m0a-results.json path',
      '  --out <dir>           output dir for bundle-data.mjs and manifest.json',
      '  --games-root <dir>    games checkout root (for --refresh-sources / --write-snapshot)',
      '  --snapshot <path>     committed skeleton snapshot path',
      '  --write-snapshot      also write refreshed skeleton snapshot to --snapshot',
      '  --refresh-sources     re-scan read-only game sources via tools/m0 scanProject',
    ].join('\n'));
    return null;
  }

  let snapshot = null;
  if (opts.refreshSources || opts.writeSnapshot) {
    const raw = toLf(fs.readFileSync(opts.reportPath, 'utf8'));
    snapshot = extractSourceSkeletons(JSON.parse(raw), {
      gamesRoot: opts.gamesRoot,
      sourceReportSha256: sha256Hex(Buffer.from(raw, 'utf8')),
    });
    if (opts.writeSnapshot) writeSourceSkeletonSnapshot(snapshot, opts.snapshotPath);
  }

  const built = buildAotBundle({
    reportPath: opts.reportPath,
    gamesRoot: opts.gamesRoot,
    snapshotPath: opts.snapshotPath,
    skeletonSnapshot: snapshot,
    refreshSources: opts.refreshSources,
  });
  const written = writeAotBundleArtifacts(built, opts.outDir);
  console.log(`[aot-bundler] parsed ${built.manifest.parsedCount}/${built.manifest.attemptedTemplates} templates (${built.manifest.skippedCount} skipped, ${built.manifest.skippedNonLiteralCount} non-literal innerHTML excluded)`);
  console.log(`[aot-bundler] wrote ${written.bundlePath}`);
  console.log(`[aot-bundler] wrote ${written.manifestPath}`);
  return { ...built, written };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`[aot-bundler] failed: ${err && err.message ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
