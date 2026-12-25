import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
    games: games.map(([id, templates]) => ({
      id,
      gitCommit: 'synthetic0000000000000000000000000000000',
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
  assert.throws(() => validateM0aReport({}, 'x'), /games\[\]/);
  assert.throws(() => validateM0aReport({ games: [{ id: 'g' }] }, 'x'), /topTemplates/);
  assert.throws(() => validateM0aReport({ games: [{ id: 'g', topTemplates: [{ nope: 1 }] }] }, 'x'), /templateSourceId/);
  assert.throws(() => validateCompiledIrManifest({}), /games\[\]/);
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
