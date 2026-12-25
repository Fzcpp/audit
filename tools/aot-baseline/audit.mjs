// Thin CLI for the CSS computed-style AOT baseline audit (M127).
// Read-only scan of M0a + compiled-ir + AIR1 inputs; writes only under
// reports/aot-baseline/ (or an explicit --out-dir). All numbers are computed
// live by core.mjs; this file only does IO.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  auditM0aReport,
  parseJsonInput,
  renderMarkdownReport,
  stableJsonStringify,
  validateCompiledIrManifest,
} from './core.mjs';
import { openTemplateDescriptors } from '../../src/ir-loader/load-template.mjs';
import { createTemplateSelector } from '../../src/template-matcher/selector.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(THIS_DIR, '..', '..');

function readJsonFile(filePath, label) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`aot-baseline: cannot read ${label} at ${filePath}: ${err.message}`);
  }
  return { data: parseJsonInput(text, label), text };
}

function resolveGamesRoot(explicit) {
  if (explicit) return path.resolve(explicit);
  if (process.env.AUDIT_GAMES_ROOT) return path.resolve(process.env.AUDIT_GAMES_ROOT);
  const sibling = path.resolve(AUDIT_ROOT, '..', 'games');
  if (existsSync(sibling)) return sibling;
  return sibling;
}

function siteMissingByGame(gamesRoot, gameIds) {
  const out = {};
  for (const id of gameIds) {
    const siteDir = path.join(gamesRoot, id, 'site');
    out[id] = !existsSync(siteDir);
  }
  return out;
}

function loadAir1Descriptors(compiledIrDir, manifest) {
  const byGame = {};
  const games = Array.isArray(manifest.games) ? manifest.games : [];
  for (const g of games) {
    if (!g || typeof g.gameId !== 'string') continue;
    const rel = typeof g.file === 'string' ? g.file : `bin/${g.gameId}.air1`;
    const filePath = path.join(compiledIrDir, rel);
    if (!existsSync(filePath)) {
      byGame[g.gameId] = [];
      continue;
    }
    const bytes = readFileSync(filePath);
    const descriptors = openTemplateDescriptors(bytes);
    byGame[g.gameId] = descriptors.map((d) => ({
      templateSourceId: d.templateSourceId,
      nodeCount: d.nodeCount,
      slots: (d.slots || []).map((s) => ({
        name: s.name,
        type: s.type,
        kind: s.kind,
        slotKind: s.slotKind,
        intrinsicWidthIsolation: s.intrinsicWidthIsolation === true,
      })),
    }));
  }
  return byGame;
}

function entryForSelector(template, air1Slots) {
  const entry = {
    templateSourceId: template.templateSourceId,
    componentShapeKey: template.componentShapeKey || undefined,
    tagShapeKey: template.tagShapeKey || undefined,
    componentShapeSignature: template.componentShapeSignature || undefined,
    variantKey: 'default',
  };
  const slots = Array.isArray(air1Slots) ? air1Slots : [];
  // Numeric kind=1 is the AIR1 text slot code (slotKind in descriptors).
  const textSlots = slots.filter((s) => s && (s.type === 'text' || s.type === 'TextSlot' || s.kind === 1 || s.slotKind === 1));
  if (textSlots.length > 0) {
    entry.intrinsicWidthIsolation = textSlots.every((s) => s.intrinsicWidthIsolation === true);
    entry.textSlotCount = textSlots.length;
    entry.supportedSlotTypes = ['text'];
  } else if (template.slotCounts && Number(template.slotCounts.TextSlot) > 0) {
    entry.intrinsicWidthIsolation = false;
    entry.textSlotCount = Number(template.slotCounts.TextSlot);
    entry.supportedSlotTypes = ['text'];
  } else {
    entry.intrinsicWidthIsolation = false;
    entry.textSlotCount = 0;
  }
  return entry;
}

function probeL1Admission(report, air1ByGame) {
  const probes = {};
  for (const g of report.games || []) {
    const gameId = g.id;
    const templates = Array.isArray(g.topTemplates) ? g.topTemplates : [];
    const air1List = air1ByGame[gameId] || [];
    const air1BySource = new Map(air1List.map((d) => [d.templateSourceId, d]));
    const entries = templates.map((t) => entryForSelector(t, air1BySource.get(t.templateSourceId)?.slots));
    const selector = createTemplateSelector({ registryEntries: entries });
    const perGame = {};
    for (const entry of entries) {
      const template = templates.find((t) => t.templateSourceId === entry.templateSourceId);
      const elInfo = {
        html: materializeStaticMarkup(entry.componentShapeSignature, template),
        target: 'text',
        templateSourceId: entry.templateSourceId,
        textSlotCount: entry.textSlotCount,
      };
      let result = null;
      try {
        result = selector.matchElement(elInfo, { context: { target: 'text' } });
      } catch {
        result = null;
      }
      const admitted = Boolean(result && result.matched === true && result.tier === 1);
      const tier = result && typeof result.tier === 'number' ? result.tier : null;
      perGame[entry.templateSourceId] = { admitted, tier, matched: Boolean(result && result.matched) };
    }
    probes[gameId] = perGame;
  }
  return probes;
}

function signatureToMarkup(signature, template) {
  if (typeof signature !== 'string' || !signature) return null;
  // Minimal static materialization: turn shape signature into nested tags so
  // the selector's own HTML parser computes the same shape keys. Text content
  // does not affect shape keys; class tokens are preserved verbatim.
  let i = 0;
  const n = signature.length;
  function parseNode() {
    while (i < n && signature[i] === ' ') i += 1;
    const start = i;
    while (i < n && signature[i] !== '.' && signature[i] !== '(' && signature[i] !== ',' && signature[i] !== ')') i += 1;
    const tag = signature.slice(start, i).trim();
    const classes = [];
    while (signature[i] === '.') {
      i += 1;
      const cs = i;
      while (i < n && signature[i] !== '.' && signature[i] !== '(' && signature[i] !== ',' && signature[i] !== ')') i += 1;
      classes.push(signature.slice(cs, i).trim());
    }
    while (i < n && signature[i] === ' ') i += 1;
    if (signature[i] !== '(') throw new Error(`bad signature at ${i}`);
    i += 1;
    const children = [];
    while (i < n && signature[i] === ' ') i += 1;
    if (signature[i] === ')') {
      i += 1;
      return { tag, classes, children };
    }
    for (;;) {
      children.push(parseNode());
      while (i < n && signature[i] === ' ') i += 1;
      if (signature[i] === ',') { i += 1; continue; }
      if (signature[i] === ')') { i += 1; break; }
      throw new Error(`bad signature at ${i}`);
    }
    return { tag, classes, children };
  }
  function render(node) {
    if (node.tag === 'root') return node.children.map(render).join('');
    const cls = node.classes.length ? ` class="${node.classes.join(' ')}"` : '';
    const inner = node.children.map(render).join('');
    return `<${node.tag}${cls}>${inner}</${node.tag}>`;
  }
  try {
    return render(parseNode());
  } catch {
    return null;
  }
}

function materializeStaticMarkup(signature, template) {
  const fromSig = signatureToMarkup(signature, template);
  if (fromSig) return fromSig;
  // Fallback: minimal single-element host so the selector can still probe L1
  // admission for the templateSourceId (shape mismatch only affects matching
  // tier, not the isolation predicate under audit).
  return '<div></div>';
}

export function parseAuditCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const opts = {
    m0aPath: path.join(AUDIT_ROOT, 'reports', 'm0a', 'm0a-results.json'),
    compiledIrDir: path.join(AUDIT_ROOT, 'reports', 'compiled-ir'),
    outDir: path.join(AUDIT_ROOT, 'reports', 'aot-baseline'),
    gamesRoot: null,
    generatedAt: 'deterministic',
  };
  let i = 0;
  const valueOf = (flag) => {
    if (i + 1 >= args.length) throw new Error(`aot-baseline: ${flag} requires a value`);
    return args[++i];
  };
  for (; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--m0a') opts.m0aPath = path.resolve(valueOf('--m0a'));
    else if (a === '--compiled-ir-dir') opts.compiledIrDir = path.resolve(valueOf('--compiled-ir-dir'));
    else if (a === '--out-dir') opts.outDir = path.resolve(valueOf('--out-dir'));
    else if (a === '--games-root') opts.gamesRoot = path.resolve(valueOf('--games-root'));
    else if (a === '--generated-at') opts.generatedAt = String(valueOf('--generated-at'));
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`aot-baseline: unknown argument ${a} (see --help)`);
  }
  if (opts.help) {
    process.stdout.write([
      'Usage: node tools/aot-baseline/audit.mjs [--m0a PATH] [--compiled-ir-dir DIR] [--out-dir DIR] [--games-root DIR] [--generated-at YYYY-MM-DD]',
      'Defaults: --m0a reports/m0a/m0a-results.json --compiled-ir-dir reports/compiled-ir --out-dir reports/aot-baseline',
      'Games root: --games-root > AUDIT_GAMES_ROOT > audit/../games (missing site/ => pending-missing-artifact)',
      '',
    ].join('\n'));
  }
  return opts;
}

export function runAudit(opts) {
  const options = isObjectLikeOpts(opts) ? opts : parseAuditCliArgs([]);
  if (options.help) return null;
  const m0aPath = options.m0aPath || path.join(AUDIT_ROOT, 'reports', 'm0a', 'm0a-results.json');
  const compiledIrDir = options.compiledIrDir || path.join(AUDIT_ROOT, 'reports', 'compiled-ir');
  const outDir = options.outDir || path.join(AUDIT_ROOT, 'reports', 'aot-baseline');
  const gamesRoot = resolveGamesRoot(options.gamesRoot || null);

  const { data: report } = readJsonFile(m0aPath, 'm0a report');
  const manifestPath = path.join(compiledIrDir, 'manifest.json');
  let manifest = null;
  let air1ByGame = {};
  if (existsSync(manifestPath)) {
    manifest = readJsonFile(manifestPath, 'compiled-ir manifest').data;
    validateCompiledIrManifest(manifest);
    air1ByGame = loadAir1Descriptors(compiledIrDir, manifest);
  }
  const l1Probes = probeL1Admission(report, air1ByGame);
  const gameIds = (report.games || []).map((g) => g.id);
  const result = auditM0aReport(report, {
    gamesRoot,
    generatedAt: options.generatedAt || 'deterministic',
    air1DescriptorsByGame: air1ByGame,
    l1ProbesByGame: l1Probes,
    siteMissingByGame: siteMissingByGame(gamesRoot, gameIds),
    m0aLabel: path.relative(AUDIT_ROOT, m0aPath).split(path.sep).join('/'),
    manifestLabel: existsSync(manifestPath) ? path.relative(AUDIT_ROOT, manifestPath).split(path.sep).join('/') : '(missing)',
    air1Label: existsSync(manifestPath) ? 'reports/compiled-ir/bin/*.air1 (read-only descriptors)' : '(no compiled-ir manifest)',
  });

  mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, 'aot-baseline-results.json');
  const mdPath = path.join(outDir, 'AOT-BASELINE-REPORT.md');
  writeFileSync(jsonPath, stableJsonStringify(result), 'utf8');
  writeFileSync(mdPath, renderMarkdownReport(result), 'utf8');
  return { result, jsonPath, mdPath };
}

function isObjectLikeOpts(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const invokedAsMain = (() => {
  try {
    return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (invokedAsMain) {
  try {
    const opts = parseAuditCliArgs(process.argv.slice(2));
    if (!opts.help) {
      const { result, jsonPath, mdPath } = runAudit(opts);
      process.stdout.write(`aot-baseline: wrote ${jsonPath}\n`);
      process.stdout.write(`aot-baseline: wrote ${mdPath}\n`);
      process.stdout.write(`aot-baseline: templates=${result.totals.templateCount} CLONE_READY=${result.totals.byClassification.CLONE_READY} NEEDS_DYNAMIC_SLOTS=${result.totals.byClassification.NEEDS_DYNAMIC_SLOTS} DYNAMIC_ONLY=${result.totals.byClassification.DYNAMIC_ONLY}\n`);
    }
  } catch (err) {
    process.stderr.write(`aot-baseline: ${err && err.message ? err.message : err}\n`);
    process.exitCode = 1;
  }
}
