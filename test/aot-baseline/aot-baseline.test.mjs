import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AOT_BASELINE_SCHEMA_VERSION,
  auditM0aReport,
  parseJsonInput,
  renderMarkdownReport,
  stableJsonStringify,
  validateCompiledIrManifest,
  validateM0aReport,
} from '../../tools/aot-baseline/core.mjs';
import { parseAuditCliArgs, runAudit } from '../../tools/aot-baseline/audit.mjs';
import { openTemplateDescriptors } from '../../src/ir-loader/load-template.mjs';
import { createTemplateSelector } from '../../src/template-matcher/selector.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');

function tmpl(id, counts, extra) {
  return {
    templateSourceId: id,
    gameId: 'synthetic',
    componentShapeKey: 'cs_synth',
    componentShapeSignature: 'root(div())',
    tagShapeKey: 'root(div())',
    fragmentKind: 'template',
    skeletonElementCount: 1,
    slotCounts: { TextSlot: 0, AttrSlot: 0, ClassSlot: 0, StyleSlot: 0, FragmentSlot: 0, ...counts },
    slotTotal: Object.values({ TextSlot: 0, AttrSlot: 0, ClassSlot: 0, StyleSlot: 0, FragmentSlot: 0, ...counts }).reduce((a, b) => a + b, 0),
    externalDepsCount: 0,
    externalDeps: { matchedRuleCount: 0, externalAncestorClasses: [], rootStateClasses: [], nthChildSelectors: [], cssVarsUsed: [] },
    pseudoElementCount: 0,
    variationEvidence: [],
    ...(extra || {}),
  };
}

function reportWith(games) {
  return {
    schemaVersion: 'm0a-static-1',
    generatedAt: '2026-12-24',
    gamesRequested: ['synthetic', 'g', 'boxhead', 'clash-royale', 'brick-breaker', 'sheep-sheep'],
    games: games.map(([id, templates]) => ({
      id,
      gitCommit: '0123456789abcdef0123456789abcdef01234567',
      topTemplatesTotalAvailable: templates.length,
      topTemplates: templates,
    })),
  };
}

test('classifier: static-only template is CLONE_READY', () => {
  const result = auditM0aReport(reportWith([['synthetic', [tmpl('a.ts:1:1', {})]]]), {});
  const t = result.games[0].templates[0];
  assert.equal(t.classification, 'CLONE_READY');
  assert.equal(t.hasDynamicText, false);
  assert.equal(t.intrinsicWidthIsolation.state, 'not-compiled');
  assert.equal(result.totals.byClassification.CLONE_READY, 1);
});

test('classifier: text/attr-only dynamics need slots', () => {
  const result = auditM0aReport(
    reportWith([['synthetic', [tmpl('a.ts:2:1', { TextSlot: 2 }), tmpl('a.ts:3:1', { AttrSlot: 1 })]]]),
    {},
  );
  assert.deepEqual(result.games[0].templates.map((t) => t.classification), ['NEEDS_DYNAMIC_SLOTS', 'NEEDS_DYNAMIC_SLOTS']);
});

test('classifier: class/style/fragment dynamics are DYNAMIC_ONLY', () => {
  const result = auditM0aReport(
    reportWith([['synthetic', [
      tmpl('a.ts:1:1', { ClassSlot: 1 }),
      tmpl('a.ts:2:1', { StyleSlot: 1 }),
      tmpl('a.ts:3:1', { FragmentSlot: 1 }),
      tmpl('a.ts:4:1', { TextSlot: 1, ClassSlot: 1 }),
    ]]]),
    {},
  );
  assert.deepEqual(
    result.games[0].templates.map((t) => t.classification),
    ['DYNAMIC_ONLY', 'DYNAMIC_ONLY', 'DYNAMIC_ONLY', 'DYNAMIC_ONLY'],
  );
});

test('classifier: evidence-only class slot (zero counts) still dynamic', () => {
  const entry = tmpl('a.ts:9:1', {}, {
    variationEvidence: [{ slotType: 'ClassSlot', exprKind: 'ternary', expr: "x ? 'a' : ''" }],
  });
  const result = auditM0aReport(reportWith([['synthetic', [entry]]]), {});
  assert.equal(result.games[0].templates[0].classification, 'DYNAMIC_ONLY');
  assert.equal(result.games[0].templates[0].hasDynamicClass, true);
});

test('determinism: shuffled input order yields byte-identical JSON', () => {
  const a = reportWith([['synthetic', [tmpl('b.ts:2:1', { TextSlot: 1 }), tmpl('a.ts:1:1', {}), tmpl('c.ts:3:1', { ClassSlot: 1 })]]]);
  const b = reportWith([['synthetic', [tmpl('c.ts:3:1', { ClassSlot: 1 }), tmpl('a.ts:1:1', {}), tmpl('b.ts:2:1', { TextSlot: 1 })]]]);
  const opts = { generatedAt: 'deterministic', gamesRoot: '/games', siteMissingByGame: { synthetic: true } };
  const jsonA = stableJsonStringify(auditM0aReport(a, opts));
  const jsonB = stableJsonStringify(auditM0aReport(b, opts));
  assert.equal(jsonA, jsonB);
  assert.equal(renderMarkdownReport(auditM0aReport(a, opts)), renderMarkdownReport(auditM0aReport(b, opts)));
});

test('per-game artifact status: missing site is pending-missing-artifact', () => {
  const result = auditM0aReport(reportWith([['synthetic', [tmpl('a.ts:1:1', {})]]]), {
    siteMissingByGame: { synthetic: true },
  });
  assert.equal(result.games[0].artifactStatus, 'pending-missing-artifact');
  const present = auditM0aReport(reportWith([['synthetic', [tmpl('a.ts:1:1', {})]]]), {
    siteMissingByGame: { synthetic: false },
  });
  assert.equal(present.games[0].artifactStatus, 'present');
});

test('invalid inputs throw explicit errors', () => {
  assert.throws(() => parseJsonInput('{nope', 'synthetic'), /invalid JSON/);
  // M178: schemaVersion is pinned before the games[] shape check, so an empty
  // object now fails on schemaVersion; games[] is still checked on a
  // schema-valid shell.
  assert.throws(() => validateM0aReport({}, 'x'), /schemaVersion/);
  assert.throws(() => validateM0aReport({ schemaVersion: 'm0a-static-1' }, 'x'), /games\[\]/);
  assert.throws(() => validateM0aReport({ schemaVersion: 'm0a-static-1', games: [{ id: 'g' }] }, 'x'), /topTemplates/);
  assert.throws(
    () => validateM0aReport({ schemaVersion: 'm0a-static-1', games: [{ id: 'g', gitCommit: '0123456789abcdef0123456789abcdef01234567', topTemplatesTotalAvailable: 1, topTemplates: [{ nope: 1 }] }] }, 'x'),
    /templateSourceId/,
  );
  assert.throws(() => validateCompiledIrManifest({}), /schemaVersion/);
  assert.throws(() => validateCompiledIrManifest({ schemaVersion: 'compiled-ir-manifest-1' }, 'x'), /games\[\]/);
  assert.throws(
    () => auditM0aReport(reportWith([['synthetic', [tmpl('a.ts:1:1', { TextSlot: -1 })]]]), {}),
    /slotCounts/,
  );
});

test('markdown report carries the static-audit disclaimer and totals', () => {
  const result = auditM0aReport(reportWith([['synthetic', [tmpl('a.ts:1:1', {})]]]), {});
  const md = renderMarkdownReport(result);
  assert.match(md, /静态审计口径/);
  assert.match(md, /mountIR/);
  assert.match(md, /CLONE_READY/);
  assert.equal(result.schemaVersion, AOT_BASELINE_SCHEMA_VERSION);
});

test('CRLF input JSON parses through LF normalization', () => {
  const parsed = parseJsonInput('{\r\n  "a": 1\r\n}', 'synthetic');
  assert.equal(parsed.a, 1);
});

test('core.mjs has zero node: imports and stays LF', () => {
  const corePath = path.join(AUDIT_ROOT, 'tools', 'aot-baseline', 'core.mjs');
  const text = readFileSync(corePath, 'utf8');
  assert.doesNotMatch(text, /from\s+['"]node:/);
  assert.doesNotMatch(text, /\r/);
});

test('AIR1 descriptors expose intrinsicWidthIsolation flags read-only', () => {
  const air1Path = path.join(AUDIT_ROOT, 'reports', 'compiled-ir', 'bin', 'clash-royale.air1');
  const bytes = readFileSync(air1Path);
  const descriptors = openTemplateDescriptors(bytes);
  assert.ok(descriptors.length > 0);
  for (const d of descriptors) {
    assert.equal(typeof d.templateSourceId, 'string');
    for (const s of d.slots || []) {
      assert.equal(typeof s.intrinsicWidthIsolation, 'boolean');
    }
  }
  // The compiled-ir package is synthetic-layout-v1 from M0a counts: no slot
  // carries the isolation flag, so every text template must audit as
  // not-isolated (never fabricated as isolated).
  const textTemplates = descriptors.filter((d) => (d.slots || []).some((s) => s.type === 'text'));
  assert.ok(textTemplates.length > 0);
  for (const d of textTemplates) {
    const isolated = (d.slots || []).filter((s) => s.type === 'text' && s.intrinsicWidthIsolation === true).length;
    assert.equal(isolated, 0);
  }
});

test('template-selector L1 admission rejects non-isolated entries (frozen predicate)', () => {
  const selector = createTemplateSelector({
    registryEntries: [{
      templateSourceId: 'synthetic.ts:1:1',
      componentShapeSignature: 'root(div())',
      variantKey: 'default',
      intrinsicWidthIsolation: false,
      textSlotCount: 1,
      supportedSlotTypes: ['text'],
    }],
  });
  const res = selector.matchElement(
    { html: '<div></div>', target: 'text', templateSourceId: 'synthetic.ts:1:1', textSlotCount: 1 },
    { context: { target: 'text' } },
  );
  // Non-isolated entries never reach tier 1.
  assert.notEqual(res.tier, 1);
});

// ---------------------------------------------------------------------------
// M178 adversarial regressions: snapshot-currency honesty + honest rejection.
// Each test below was written against the pre-fix code and failed there
// (unknown-slot evidence fell through to CLONE_READY, missing slotCounts
// defaulted to all-zero, duplicate ids / missing commits passed, the
// Markdown carried no snapshot timestamp, CLI missing its value crashed
// with a raw node:path TypeError, AIR1 numeric kind=1 was not recognized
// as a text slot). The landed reports stay byte-identical under the new
// validation: see the live-inputs test at the end of this file.
// ---------------------------------------------------------------------------

test('M178: unknown evidence slotType is rejected, never CLONE_READY', () => {
  const unknown = tmpl('a.ts:1:1', {}, { variationEvidence: [{ slotType: 'StateSlot', exprKind: 'state' }] });
  assert.throws(() => auditM0aReport(reportWith([['g', [unknown]]]), {}), /unknown variationEvidence slotType/);
  const typo = tmpl('a.ts:1:1', {}, { variationEvidence: [{ slotType: 'classslot', exprKind: 'ternary' }] });
  assert.throws(() => auditM0aReport(reportWith([['g', [typo]]]), {}), /unknown variationEvidence slotType/);
  const noType = tmpl('a.ts:1:1', {}, { variationEvidence: [{ exprKind: 'call' }] });
  assert.throws(() => auditM0aReport(reportWith([['g', [noType]]]), {}), /slotType/);
  const junk = tmpl('a.ts:1:1', {}, { variationEvidence: [null, 'x', 5] });
  assert.throws(() => auditM0aReport(reportWith([['g', [junk]]]), {}), /variationEvidence/);
  const notArray = tmpl('a.ts:1:1', {}, { variationEvidence: 'boom' });
  assert.throws(() => auditM0aReport(reportWith([['g', [notArray]]]), {}), /variationEvidence/);
});

test('M178: incomplete or inconsistent slotCounts are rejected', () => {
  const missing = tmpl('a.ts:1:1', {}); delete missing.slotCounts;
  assert.throws(() => auditM0aReport(reportWith([['g', [missing]]]), {}), /slotCounts/);
  const partial = tmpl('a.ts:1:1', {}, { slotCounts: { TextSlot: 1 }, slotTotal: 1 });
  assert.throws(() => auditM0aReport(reportWith([['g', [partial]]]), {}), /slotCounts\.AttrSlot/);
  const nullValue = tmpl('a.ts:1:1', {}, { slotCounts: { TextSlot: null, AttrSlot: 0, ClassSlot: 0, StyleSlot: 0, FragmentSlot: 0 }, slotTotal: 0 });
  assert.throws(() => auditM0aReport(reportWith([['g', [nullValue]]]), {}), /slotCounts\.TextSlot/);
  const mismatch = tmpl('a.ts:1:1', { TextSlot: 3 }, { slotTotal: 2 });
  assert.throws(() => auditM0aReport(reportWith([['g', [mismatch]]]), {}), /slotTotal/);
  const noSkeleton = tmpl('a.ts:1:1', {}, { skeletonElementCount: undefined });
  assert.throws(() => auditM0aReport(reportWith([['g', [noSkeleton]]]), {}), /skeletonElementCount/);
});

test('M178: missing or malformed externalDeps are rejected', () => {
  const noDeps = tmpl('a.ts:1:1', {}); delete noDeps.externalDeps;
  assert.throws(() => auditM0aReport(reportWith([['g', [noDeps]]]), {}), /externalDeps/);
  const missingArr = tmpl('a.ts:1:1', {}, { externalDeps: { matchedRuleCount: 0, externalAncestorClasses: [], rootStateClasses: [], nthChildSelectors: [] } });
  assert.throws(() => auditM0aReport(reportWith([['g', [missingArr]]]), {}), /cssVarsUsed/);
  const nonString = tmpl('a.ts:1:1', {}, { externalDeps: { matchedRuleCount: 1, externalAncestorClasses: [42], rootStateClasses: [], nthChildSelectors: [], cssVarsUsed: [] } });
  assert.throws(() => auditM0aReport(reportWith([['g', [nonString]]]), {}), /externalAncestorClasses/);
});

test('M178: duplicate ids and snapshot-currency fields are rejected', () => {
  assert.throws(
    () => auditM0aReport(reportWith([['g', [tmpl('a.ts:1:1', {}), tmpl('a.ts:1:1', { TextSlot: 1 })]]]), {}),
    /duplicate templateSourceId/,
  );
  assert.throws(
    () => auditM0aReport(reportWith([['g', [tmpl('a.ts:1:1', {})]], ['g', [tmpl('b.ts:1:1', {})]]]), {}),
    /duplicate game id/,
  );
  const noCommit = reportWith([['g', [tmpl('a.ts:1:1', {})]]]); delete noCommit.games[0].gitCommit;
  assert.throws(() => auditM0aReport(noCommit, {}), /gitCommit/);
  const badCommit = reportWith([['g', [tmpl('a.ts:1:1', {})]]]); badCommit.games[0].gitCommit = 'main';
  assert.throws(() => auditM0aReport(badCommit, {}), /gitCommit/);
  const shortTotal = reportWith([['g', [tmpl('a.ts:1:1', {}), tmpl('a.ts:2:1', {})]]]); shortTotal.games[0].topTemplatesTotalAvailable = 1;
  assert.throws(() => auditM0aReport(shortTotal, {}), /topTemplatesTotalAvailable/);
  const noTotal = reportWith([['g', [tmpl('a.ts:1:1', {})]]]); delete noTotal.games[0].topTemplatesTotalAvailable;
  assert.throws(() => auditM0aReport(noTotal, {}), /topTemplatesTotalAvailable/);
  const whitespaceId = reportWith([[' ', [tmpl('a.ts:1:1', {})]]]);
  assert.throws(() => auditM0aReport(whitespaceId, {}), /string id/);
  const whitespaceTpl = reportWith([['g', [tmpl(' ', {})]]]);
  assert.throws(() => auditM0aReport(whitespaceTpl, {}), /templateSourceId/);
  const empty = reportWith([]); empty.gamesRequested = [];
  assert.throws(() => auditM0aReport(empty, {}), /games\[\]/);
  const wrongSchema = reportWith([['g', [tmpl('a.ts:1:1', {})]]]); wrongSchema.schemaVersion = 'm0a-static-99';
  assert.throws(() => auditM0aReport(wrongSchema, {}), /schemaVersion/);
  const noSchema = reportWith([['g', [tmpl('a.ts:1:1', {})]]]); delete noSchema.schemaVersion;
  assert.throws(() => auditM0aReport(noSchema, {}), /schemaVersion/);
});

test('M178: manifest validation pins schema and game entries', () => {
  assert.throws(() => validateCompiledIrManifest({ schemaVersion: 'bogus', games: [] }, 'x'), /schemaVersion/);
  assert.throws(() => validateCompiledIrManifest({ games: [] }, 'x'), /schemaVersion/);
  assert.throws(
    () => validateCompiledIrManifest({ schemaVersion: 'compiled-ir-manifest-1', games: [{ file: 'bin/x.air1' }] }, 'x'),
    /gameId/,
  );
  assert.throws(
    () => validateCompiledIrManifest({ schemaVersion: 'compiled-ir-manifest-1', games: [{ gameId: 'g' }, { gameId: 'g' }] }, 'x'),
    /duplicate/,
  );
});

test('M178: AIR1 numeric kind=1 is recognized as a text slot', () => {
  const numeric = auditM0aReport(reportWith([['g', [tmpl('a.ts:1:1', { TextSlot: 1 })]]]), {
    air1DescriptorsByGame: { g: [{ templateSourceId: 'a.ts:1:1', nodeCount: 1, slots: [{ kind: 1, intrinsicWidthIsolation: true }] }] },
  });
  assert.equal(numeric.games[0].templates[0].intrinsicWidthIsolation.state, 'isolated');
  // A numeric non-text kind (4 = state in SLOT_KIND_NAMES) is not a text slot.
  const state = auditM0aReport(reportWith([['g', [tmpl('a.ts:1:1', { TextSlot: 1 })]]]), {
    air1DescriptorsByGame: { g: [{ templateSourceId: 'a.ts:1:1', nodeCount: 1, slots: [{ kind: 4, intrinsicWidthIsolation: true }] }] },
  });
  assert.equal(state.games[0].templates[0].intrinsicWidthIsolation.state, 'no-text-slots');
});

test('M178: markdown carries snapshot timestamp and per-game commits', () => {
  const result = auditM0aReport(reportWith([['g', [tmpl('a.ts:1:1', {})]]]), { generatedAt: '2026-12-24' });
  const md = renderMarkdownReport(result);
  assert.match(md, /快照时点/);
  assert.match(md, /2026-12-24/);
  assert.match(md, /0123456789abcdef/);
  assert.match(md, /输入 commit/);
});

test('M178: markdown escapes CR inside cell values', () => {
  const result = auditM0aReport(reportWith([['g', [tmpl('a\rb.ts:1:1', {})]]]), {});
  const md = renderMarkdownReport(result);
  assert.ok(!md.includes('\r'), 'markdown must stay LF-only even for CR-bearing ids');
  assert.match(md, /a b\.ts:1:1/);
});

test('M178: markdown rejects tampered or malformed results', () => {
  const result = auditM0aReport(reportWith([['g', [tmpl('a.ts:1:1', {})]]]), {});
  const tampered = JSON.parse(JSON.stringify(result));
  tampered.totals.templateCount = 999;
  assert.throws(() => renderMarkdownReport(tampered), /totals consistency/);
  assert.throws(
    () => renderMarkdownReport({ schemaVersion: AOT_BASELINE_SCHEMA_VERSION, totals: result.totals, games: 'x', method: result.method }),
    /games/,
  );
});

test('M178 R1: markdown rejects summary+totals tamper consistent with each other but not detail rows', () => {
  const result = auditM0aReport(reportWith([['g', [tmpl('a.ts:1:1', {}), tmpl('a.ts:2:1', { TextSlot: 1 })]]]), {});
  const tampered = JSON.parse(JSON.stringify(result));
  // Reviewer P1 shape: summary and totals flipped together stay mutually
  // consistent, but the detail rows still say CLONE_READY for a.ts:1:1.
  tampered.games[0].summary.byClassification.CLONE_READY -= 1;
  tampered.games[0].summary.byClassification.DYNAMIC_ONLY += 1;
  tampered.totals.byClassification.CLONE_READY -= 1;
  tampered.totals.byClassification.DYNAMIC_ONLY += 1;
  assert.throws(() => renderMarkdownReport(tampered), /totals consistency/);
  assert.throws(() => renderMarkdownReport(tampered), /byClassification/);
});

test('M178 R1: markdown rejects detail-row tamper and unknown classification', () => {
  const result = auditM0aReport(reportWith([['g', [tmpl('a.ts:1:1', {})]]]), {});
  // Reviewer P2 shape: only the detail row classification flips.
  const rowFlip = JSON.parse(JSON.stringify(result));
  rowFlip.games[0].templates[0].classification = 'DYNAMIC_ONLY';
  assert.throws(() => renderMarkdownReport(rowFlip), /totals consistency/);
  const bogusClass = JSON.parse(JSON.stringify(result));
  bogusClass.games[0].templates[0].classification = 'BOGUS';
  assert.throws(() => renderMarkdownReport(bogusClass), /classification/);
  const slotTamper = JSON.parse(JSON.stringify(result));
  slotTamper.games[0].templates[0].slotCounts.TextSlot = 5;
  assert.throws(() => renderMarkdownReport(slotTamper), /totals consistency/);
  const skeletonTamper = JSON.parse(JSON.stringify(result));
  skeletonTamper.games[0].templates[0].skeletonElementCount = 99;
  assert.throws(() => renderMarkdownReport(skeletonTamper), /totals consistency/);
  const noCounts = JSON.parse(JSON.stringify(result));
  delete noCounts.games[0].templates[0].slotCounts.ClassSlot;
  assert.throws(() => renderMarkdownReport(noCounts), /slotCounts/);
  const auditedTamper = JSON.parse(JSON.stringify(result));
  auditedTamper.games[0].templatesAudited = 999;
  assert.throws(() => renderMarkdownReport(auditedTamper), /templatesAudited/);
  const shareTamper = JSON.parse(JSON.stringify(result));
  shareTamper.games[0].summary.cloneReadyShare = 0.25;
  assert.throws(() => renderMarkdownReport(shareTamper), /cloneReadyShare/);
});

test('M178 R1: markdown rejects forged snapshot commit', () => {
  const result = auditM0aReport(reportWith([['g', [tmpl('a.ts:1:1', {})]]]), {});
  // Reviewer P3 shape: bogus commit must not print into the snapshot column.
  for (const bad of ['deadbeef', 'main', '', null, 42, '0123456789ABCDEF0123456789abcdef01234567']) {
    const tampered = JSON.parse(JSON.stringify(result));
    tampered.games[0].gitCommit = bad;
    assert.throws(() => renderMarkdownReport(tampered), /gitCommit/);
  }
  assert.match(renderMarkdownReport(result), /0123456789abcdef/);
});

test('M178 R1: markdown rejects classification decoupled from slot flags (full-consistent tamper)', () => {
  const result = auditM0aReport(reportWith([['g', [tmpl('a.ts:1:1', {}), tmpl('a.ts:2:1', { TextSlot: 1 })]]]), {});
  // Fully consistent tamper: detail row, per-game summary, totals and
  // cloneReadySkeletonNodes all move together, so totals-vs-summary and
  // totals-vs-rows checks alone pass. Only the row's own dynamic flags
  // (all false for a.ts:1:1) expose the forged DYNAMIC_ONLY classification.
  const forged = JSON.parse(JSON.stringify(result));
  const row = forged.games[0].templates[0];
  row.classification = 'DYNAMIC_ONLY';
  forged.games[0].summary.byClassification.CLONE_READY -= 1;
  forged.games[0].summary.byClassification.DYNAMIC_ONLY += 1;
  forged.totals.byClassification.CLONE_READY -= 1;
  forged.totals.byClassification.DYNAMIC_ONLY += 1;
  forged.games[0].summary.cloneReadySkeletonNodes -= row.skeletonElementCount;
  forged.totals.cloneReadySkeletonNodes -= row.skeletonElementCount;
  forged.games[0].summary.cloneReadyShare = 0;
  forged.totals.cloneReadyShare = 0;
  assert.throws(() => renderMarkdownReport(forged), /classification/);
});

test('M178 R1: markdown rejects row-internal inconsistencies in printed fields', () => {
  const result = auditM0aReport(reportWith([['g', [tmpl('a.ts:1:1', { TextSlot: 1 })]]]), {});

  const flagFlip = JSON.parse(JSON.stringify(result));
  flagFlip.games[0].templates[0].hasDynamicText = false;
  assert.throws(() => renderMarkdownReport(flagFlip), /hasDynamicText|classification/);

  const slotTotalBad = JSON.parse(JSON.stringify(result));
  slotTotalBad.games[0].templates[0].slotTotal = 999;
  assert.throws(() => renderMarkdownReport(slotTotalBad), /slotTotal/);

  const reasonsBad = JSON.parse(JSON.stringify(result));
  reasonsBad.games[0].templates[0].reasons = ['static-clone-only'];
  assert.throws(() => renderMarkdownReport(reasonsBad), /reasons/);

  const isoForged = JSON.parse(JSON.stringify(result));
  isoForged.games[0].templates[0].intrinsicWidthIsolation.state = 'isolated';
  assert.throws(() => renderMarkdownReport(isoForged), /intrinsicWidthIsolation|isolation/);

  const l1Forged = JSON.parse(JSON.stringify(result));
  l1Forged.games[0].templates[0].l1Admission = 'admitted';
  assert.throws(() => renderMarkdownReport(l1Forged), /l1Admission|l1Tier/);

  const depsBad = JSON.parse(JSON.stringify(result));
  depsBad.games[0].templates[0].externalDepsCount = -1;
  assert.throws(() => renderMarkdownReport(depsBad), /externalDepsCount/);

  const removedShare = JSON.parse(JSON.stringify(result));
  delete removedShare.totals.cloneReadyShare;
  assert.throws(() => renderMarkdownReport(removedShare), /cloneReadyShare/);

  const removedGameShare = JSON.parse(JSON.stringify(result));
  delete removedGameShare.games[0].summary.cloneReadyShare;
  assert.throws(() => renderMarkdownReport(removedGameShare), /cloneReadyShare/);

  const badArtifact = JSON.parse(JSON.stringify(result));
  badArtifact.games[0].artifactStatus = 'bogus';
  assert.throws(() => renderMarkdownReport(badArtifact), /artifactStatus/);

  const extraClassKey = JSON.parse(JSON.stringify(result));
  extraClassKey.totals.byClassification.BOGUS = 1;
  assert.throws(() => renderMarkdownReport(extraClassKey), /byClassification/);
});

test('M178: CLI missing value throws honestly, flag-like value is kept', () => {
  assert.throws(() => parseAuditCliArgs(['--m0a']), /--m0a requires a value/);
  assert.throws(() => parseAuditCliArgs(['--games-root']), /--games-root requires a value/);
  assert.ok(parseAuditCliArgs(['--out-dir', '--help']).outDir.endsWith('--help'));
  assert.throws(() => parseAuditCliArgs(['--wat']), /unknown argument/);
});

test('M178: rerun into a temp dir is deterministic and preserves totals', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'aot-baseline-m178-'));
  try {
    const first = runAudit({ outDir: tmp });
    const json1 = readFileSync(first.jsonPath, 'utf8');
    const md1 = readFileSync(first.mdPath, 'utf8');
    const second = runAudit({ outDir: tmp });
    assert.equal(readFileSync(second.jsonPath, 'utf8'), json1);
    assert.equal(readFileSync(second.mdPath, 'utf8'), md1);
    // Totals must match the landed snapshot (recomputed from the same inputs).
    const landed = JSON.parse(
      readFileSync(path.join(AUDIT_ROOT, 'reports', 'aot-baseline', 'aot-baseline-results.json'), 'utf8').replace(/\r\n?/g, '\n'),
    );
    assert.deepEqual(first.result.totals, landed.totals);
    assert.equal(first.result.totals.templateCount, 45);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('M178: landed M0a + manifest inputs pass the tightened validation', () => {
  const m0aPath = path.join(AUDIT_ROOT, 'reports', 'm0a', 'm0a-results.json');
  const manifestPath = path.join(AUDIT_ROOT, 'reports', 'compiled-ir', 'manifest.json');
  assert.ok(existsSync(m0aPath), 'landed m0a report must exist');
  assert.ok(existsSync(manifestPath), 'landed compiled-ir manifest must exist');
  const report = JSON.parse(readFileSync(m0aPath, 'utf8').replace(/\r\n?/g, '\n'));
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/\r\n?/g, '\n'));
  validateCompiledIrManifest(manifest);
  const result = auditM0aReport(report, {});
  assert.equal(result.totals.templateCount, 45);
  for (const game of result.games) {
    assert.match(game.gitCommit, /^[0-9a-f]{40}$/);
  }
});
