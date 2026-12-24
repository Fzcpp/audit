import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  buildAotBundle,
  writeAotBundleArtifacts,
  DEFAULT_REPORT_PATH,
  DEFAULT_GENERATED_DIR,
  DEFAULT_SNAPSHOT_PATH,
  DEFAULT_GAMES,
} from '../../tools/aot-bundler/build-aot-bundle.mjs';
import { parseHtmlTemplate, instantiateAotTemplate, renderAotTemplateHtml } from '../../tools/aot-bundler/html-template-parser.mjs';
import { parseHtml as parseConcreteHtml } from '../../src/reconcile/skeleton.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');

function readLf(filePath) {
  return fs.readFileSync(filePath, 'utf8').replace(/\r\n?/g, '\n');
}

function countTagElements(tree, tag) {
  let count = 0;
  const walk = (node) => {
    if (node.tag === tag) count += 1;
    for (const child of node.children || []) walk(child);
  };
  walk(tree);
  return count;
}

function totalElements(tree) {
  let count = 0;
  const walk = (node) => {
    if (node.tag !== '#text' && node.tag !== '#root') count += 1;
    for (const child of node.children || []) walk(child);
  };
  walk(tree);
  return count;
}

function collectAttrStrings(tree) {
  const out = [];
  const walk = (node) => {
    for (const value of Object.values(node.attrs || {})) out.push(String(value));
    for (const child of node.children || []) walk(child);
  };
  walk(tree);
  return out;
}

function makePrng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const VALUE_POOL = [
  'plain text',
  '中文标题·稀有度',
  '<b>纯文本加粗标记</b>',
  '<script>window.__xss=1</script>',
  '</span><div class="injected">escape</div>',
  0,
  42,
  3.1415,
  true,
  false,
  null,
  undefined,
  '" onload="alert(1)',
  '" onmouseover="evil()',
  'a & b < c > d "quoted"',
];

test('all 45 M0a source templates parse via parseHtmlTemplate and match manifest real counts (>=40)', () => {
  const report = JSON.parse(readLf(DEFAULT_REPORT_PATH));
  const snapshot = JSON.parse(readLf(DEFAULT_SNAPSHOT_PATH));
  const built = buildAotBundle();
  const { manifest } = built;

  const reportItems = [];
  for (const g of report.games.filter((item) => DEFAULT_GAMES.includes(item.id))) {
    for (const t of g.topTemplates) reportItems.push({ gameId: g.id, entry: t });
  }
  assert.equal(reportItems.length, 45, 'M0a report has exactly 45 source template entries');
  assert.equal(manifest.totalTemplates, 45);
  assert.equal(manifest.attemptedTemplates, 45);
  assert.ok(manifest.parsedCount >= 40, `parsedCount ${manifest.parsedCount} must be >= 40`);
  assert.equal(manifest.parsedCount, manifest.successCount);
  assert.equal(manifest.parsedCount + manifest.skippedCount, 45);
  assert.equal(manifest.skippedCount, manifest.skippedTemplates.length);

  const skippedKeys = new Set(manifest.skippedTemplates.map((s) => `${s.gameId}::${s.templateSourceId}`));
  for (const s of manifest.skippedTemplates) {
    assert.ok(typeof s.reason === 'string' && s.reason.length > 0, `skipped ${s.templateSourceId} must carry concrete reason`);
  }

  let directParseSuccess = 0;
  for (const { gameId, entry } of reportItems) {
    const snapRec = snapshot.games[gameId] && snapshot.games[gameId][entry.templateSourceId];
    assert.ok(snapRec && typeof snapRec.rawSkeletonText === 'string', `snapshot has skeleton for ${gameId}/${entry.templateSourceId}`);
    let parsed = null;
    let error = null;
    try {
      parsed = parseHtmlTemplate(snapRec.rawSkeletonText, { exprs: snapRec.exprs });
    } catch (err) {
      error = err;
    }
    const key = `${gameId}::${entry.templateSourceId}`;
    if (parsed) {
      directParseSuccess += 1;
      assert.ok(!skippedKeys.has(key), `${key} parsed directly but listed in skippedTemplates`);
      const bundleEntry = built.aotTemplates[gameId] && built.aotTemplates[gameId][entry.templateSourceId];
      assert.ok(bundleEntry, `${key} must be present in AOT_TEMPLATES`);
      assert.equal(bundleEntry.nodes.filter((n) => n.tag !== '#text').length, entry.skeletonElementCount);
      assert.equal(bundleEntry.meta.tagShapeKey, entry.tagShapeKey);
      assert.equal(bundleEntry.meta.componentShapeKey, entry.componentShapeKey);
      assert.deepEqual(bundleEntry.meta.slotCounts, entry.slotCounts);
      assert.equal(bundleEntry.slots.length, entry.slotTotal);
      assert.equal(bundleEntry.roots.length, parsed.rootIndices.length);
    } else {
      assert.ok(skippedKeys.has(key), `${key} failed (${error && error.message}) and must be listed in skippedTemplates`);
    }
  }
  assert.equal(directParseSuccess, manifest.parsedCount);
});

test('the single non-literal innerHTML site is excluded from compiled templates and listed separately', () => {
  const report = JSON.parse(readLf(DEFAULT_REPORT_PATH));
  const built = buildAotBundle();
  const { manifest } = built;
  assert.equal(manifest.skippedNonLiteralCount, 1);
  assert.equal(manifest.nonLiteralInnerHtmlSites.length, 1);
  const nl = manifest.nonLiteralInnerHtmlSites[0];
  assert.equal(nl.gameId, 'boxhead');
  assert.equal(nl.file, 'ui/core.js');
  assert.equal(nl.line, 17);
  assert.equal(nl.rhsText, 'html');

  const reportNonLiteral = report.games.flatMap((g) => (g.innerHtmlStats.nonLiteralSites || []).map((s) => `${g.id}:${s.file}:${s.line}:${s.column}`));
  assert.equal(reportNonLiteral.length, 1, 'M0a report records exactly one non-literal innerHTML site');

  assert.equal(built.aotTemplates.boxhead['ui/core.js:17:25'], undefined);
  for (const [gameId, entries] of Object.entries(built.aotTemplates)) {
    for (const [id, entry] of Object.entries(entries)) {
      assert.notEqual(entry.meta.file + ':' + entry.meta.line, nl.file + ':' + nl.line, `non-literal site must not appear in ${gameId}`);
      assert.notEqual(id, nl.file + ':' + nl.line, 'non-literal site id must not appear as templateSourceId');
    }
  }
});

test('deterministic build: repeated buildAotBundle(), JSON serialization and CLI runs are byte-identical', () => {
  const first = buildAotBundle();
  const second = buildAotBundle();
  assert.deepEqual(first.aotTemplates, second.aotTemplates);
  assert.deepEqual(first.manifest, second.manifest);
  assert.equal(JSON.stringify(first.aotTemplates), JSON.stringify(second.aotTemplates));
  assert.equal(first.bundleDataSource, second.bundleDataSource);
  assert.equal(first.manifestJsonText, second.manifestJsonText);
  assert.match(first.manifest.bundleSha256, /^[0-9a-f]{64}$/);
  assert.match(first.manifest.sourceReportSha256, /^[0-9a-f]{64}$/);
  assert.ok(!first.bundleDataSource.includes(AUDIT_DIR), 'bundle must not embed absolute worktree paths');
  assert.ok(!first.manifestJsonText.includes(AUDIT_DIR), 'manifest must not embed absolute worktree paths');
  assert.ok(!first.manifestJsonText.includes('generatedAt') && !first.manifestJsonText.includes('timestamp'));

  const diskBundle = fs.readFileSync(path.join(DEFAULT_GENERATED_DIR, 'bundle-data.mjs'), 'utf8');
  const diskManifest = fs.readFileSync(path.join(DEFAULT_GENERATED_DIR, 'manifest.json'), 'utf8');
  assert.equal(diskBundle.replace(/\r\n?/g, '\n'), first.bundleDataSource, 'committed bundle-data.mjs must equal fresh build');
  assert.equal(diskManifest.replace(/\r\n?/g, '\n'), first.manifestJsonText, 'committed manifest.json must equal fresh build');

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'aot-bundler-det-'));
  try {
    const outA = path.join(tmpBase, 'run-a');
    const outB = path.join(tmpBase, 'run-b');
    const cli = path.join(AUDIT_DIR, 'tools', 'aot-bundler', 'build-aot-bundle.mjs');
    execFileSync(process.execPath, [cli, '--out', outA], { cwd: AUDIT_DIR, stdio: 'pipe' });
    execFileSync(process.execPath, [cli, '--out', outB], { cwd: AUDIT_DIR, stdio: 'pipe' });
    assert.ok(fs.readFileSync(path.join(outA, 'bundle-data.mjs')).equals(fs.readFileSync(path.join(outB, 'bundle-data.mjs'))));
    assert.ok(fs.readFileSync(path.join(outA, 'manifest.json')).equals(fs.readFileSync(path.join(outB, 'manifest.json'))));
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('unparseable templates are recorded in skippedTemplates with concrete reasons and never faked', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'aot-bundler-skip-'));
  try {
    const report = JSON.parse(readLf(DEFAULT_REPORT_PATH));
    const baseEntry = report.games[0].topTemplates[0];
    const goodId = 'src/__aot_good_test.ts:1:1';
    const badId = 'src/__aot_bad_test.ts:2:1';
    const badRawId = 'src/__aot_bad_raw_test.ts:3:1';
    const game = {
      ...report.games[0],
      id: 'clash-royale',
      topTemplates: [
        { ...baseEntry, templateSourceId: goodId, file: 'src/__aot_good_test.ts', startLine: 1, startColumn: 1, skeletonElementCount: 1, tagShapeKey: 'root(span())', componentShapeKey: null, slotCounts: { TextSlot: 1, AttrSlot: 0, ClassSlot: 0, StyleSlot: 0, FragmentSlot: 0 }, slotTotal: 1 },
        { ...baseEntry, templateSourceId: badId, file: 'src/__aot_bad_test.ts', startLine: 2, startColumn: 1 },
        { ...baseEntry, templateSourceId: badRawId, file: 'src/__aot_bad_raw_test.ts', startLine: 3, startColumn: 1 },
      ],
    };
    const customReport = { ...report, games: [game] };
    const reportPath = path.join(tmpBase, 'm0a-results.json');
    fs.writeFileSync(reportPath, `${JSON.stringify(customReport, null, 2)}\n`, 'utf8');
    const skeletonSnapshot = {
      games: {
        'clash-royale': {
          [goodId]: { rawSkeletonText: '<span>__M0_EXPR_0__</span>', exprs: [{ index: 0, expr: 'x', context: 'text' }] },
          [badId]: { rawSkeletonText: '<__M0_EXPR_0__>x</__M0_EXPR_0__>', exprs: [{ index: 0, expr: 'tag', context: 'text' }] },
          [badRawId]: { rawSkeletonText: '<style>.a > b { color: red; }</div>', exprs: [] },
        },
      },
    };
    const built = buildAotBundle({ reportPath, games: ['clash-royale'], skeletonSnapshot });
    assert.equal(built.manifest.attemptedTemplates, 3);
    assert.equal(built.manifest.parsedCount, 1);
    assert.equal(built.manifest.skippedCount, 2);
    assert.deepEqual(Object.keys(built.aotTemplates['clash-royale']), [goodId]);
    const badSkip = built.manifest.skippedTemplates.find((s) => s.templateSourceId === badId);
    const rawSkip = built.manifest.skippedTemplates.find((s) => s.templateSourceId === badRawId);
    assert.ok(badSkip && /dynamic tag name/.test(badSkip.reason));
    assert.ok(rawSkip && /unclosed raw-text element/.test(rawSkip.reason));
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('generated bundle-data.mjs imports cleanly, exports deep-frozen AOT_TEMPLATES and matches fresh bundle', async () => {
  const built = buildAotBundle();
  const modUrl = pathToFileURL(path.join(DEFAULT_GENERATED_DIR, 'bundle-data.mjs')).href;
  const mod = await import(modUrl);
  assert.ok(mod.AOT_TEMPLATES && typeof mod.AOT_TEMPLATES === 'object');
  assert.ok(Object.isFrozen(mod.AOT_TEMPLATES));
  assert.ok(Object.isFrozen(mod.AOT_TEMPLATES['clash-royale']));
  assert.deepEqual(JSON.parse(JSON.stringify(mod.AOT_TEMPLATES)), built.aotTemplates);

  const parserSource = readLf(path.join(AUDIT_DIR, 'tools', 'aot-bundler', 'html-template-parser.mjs'));
  assert.equal(/\bnode:/.test(parserSource), false, 'html-template-parser.mjs must not import node:* builtins');
  assert.equal(/\beval\s*\(|new\s+Function\s*\(/.test(parserSource), false);
  assert.equal(/\beval\s*\(|new\s+Function\s*\(/.test(built.bundleDataSource), false);
});

test('randomized representative slotValues preserve tree topology and never allow tag or attribute escape', () => {
  const built = buildAotBundle();
  const rand = makePrng(0xA07B0D1E);
  let instantiatedCount = 0;
  let textSlotXssChecks = 0;
  let attrQuoteChecks = 0;

  for (const gameId of DEFAULT_GAMES) {
    for (const [templateSourceId, bundleEntry] of Object.entries(built.aotTemplates[gameId])) {
      const staticElementCount = bundleEntry.nodes.filter((n) => n.tag !== '#text').length;
      const staticTagCounts = {};
      for (const n of bundleEntry.nodes) {
        if (n.tag !== '#text') staticTagCounts[n.tag] = (staticTagCounts[n.tag] || 0) + 1;
      }

      for (let round = 0; round < 12; round += 1) {
        const values = bundleEntry.slots.map((slot) => {
          if (slot.kind === 'attr') {
            return round % 3 === 0 ? VALUE_POOL[12 + (Math.floor(rand() * 2))] : VALUE_POOL[Math.floor(rand() * VALUE_POOL.length)];
          }
          return VALUE_POOL[Math.floor(rand() * VALUE_POOL.length)];
        });
        const tree = instantiateAotTemplate(bundleEntry, values);
        assert.equal(tree.tag, '#root');
        assert.equal(totalElements(tree), staticElementCount, `${gameId}/${templateSourceId}: element count must not change after slot fill`);

        for (const tag of Object.keys(staticTagCounts)) {
          assert.equal(countTagElements(tree, tag), staticTagCounts[tag], `${gameId}/${templateSourceId}: static <${tag}> count changed (structure escape?)`);
        }
        for (const tag of ['script', 'style', 'iframe', 'object', 'embed']) {
          assert.equal(countTagElements(tree, tag), staticTagCounts[tag] || 0, `${gameId}/${templateSourceId}: unexpected <${tag}> element materialized`);
        }

        // Check parent/child consistency against parsed node graph for elements.
        const verifyStructure = (vNode, entryNodeIndex) => {
          if (vNode.tag !== '#text' && entryNodeIndex !== null) {
            const entryNode = bundleEntry.nodes[entryNodeIndex];
            assert.equal(vNode.tag, entryNode.tag);
            if (!entryNode.isTextOnly) {
              assert.equal(vNode.children.length, entryNode.childIndices.length, 'child count matches childIndices');
              for (let k = 0; k < entryNode.childIndices.length; k += 1) {
                verifyStructure(vNode.children[k], entryNode.childIndices[k]);
              }
            }
          }
        };
        assert.equal(tree.children.length, bundleEntry.roots.length);
        for (let r = 0; r < bundleEntry.roots.length; r += 1) {
          verifyStructure(tree.children[r], bundleEntry.roots[r]);
        }

        // Attribute escaping checks.
        for (const attrStr of collectAttrStrings(tree)) {
          assert.equal(attrStr.includes('"'), false, `${gameId}/${templateSourceId}: raw double quote survived in attr value`);
        }
        attrQuoteChecks += bundleEntry.slots.filter((s) => s.kind === 'attr').length;

        // Text-kind slot values with <b> or <script> must appear verbatim in a text node and never form elements.
        for (let si = 0; si < bundleEntry.slots.length; si += 1) {
          const v = values[si];
          if (bundleEntry.slots[si].kind === 'text' && typeof v === 'string' && (v.includes('<b>') || v.includes('<script>'))) {
            const texts = [];
            const collectT = (n) => {
              if (n.tag === '#text') texts.push(n.text);
              for (const c of n.children || []) collectT(c);
            };
            collectT(tree);
            assert.ok(texts.some((t) => t.includes(v)), `${gameId}/${templateSourceId}: raw text value not preserved verbatim in text node`);
            textSlotXssChecks += 1;
          }
        }

        const htmlOut = renderAotTemplateHtml(bundleEntry, values);
        assert.equal(typeof htmlOut, 'string');
        const hasTextMarkupSlot = bundleEntry.slots.some((s, idx) => s.kind === 'text' && values[idx] === '<b>纯文本加粗标记</b>');
        if (hasTextMarkupSlot) {
          assert.ok(htmlOut.includes('&lt;b&gt;纯文本加粗标记&lt;/b&gt;'), 'HTML serialization escapes text-slot markup');
        }
        instantiatedCount += 1;
      }
    }
  }

  assert.equal(instantiatedCount, built.manifest.parsedCount * 12);
  assert.ok(textSlotXssChecks > 50, 'test must actually exercise <b>/<script> payloads in slots');
  assert.ok(attrQuoteChecks > 0, 'test must exercise attr quote escaping');
});

test('serialized HTML round-trips through independent parseHtml without tag or attribute injection', () => {
  const built = buildAotBundle();
  const payload = '" onload="x" autofocus onfocus="alert(1)';
  let checked = 0;
  for (const [gameId, map] of Object.entries(built.aotTemplates)) {
    for (const [id, entry] of Object.entries(map)) {
      const values = entry.slots.map((s) => (s.kind === 'attr' ? payload : '<b>x</b> & "y"'));
      const html = renderAotTemplateHtml(entry, values);
      const dom = parseConcreteHtml(html);
      const tags = [];
      const attrNames = new Set();
      const walk = (node) => {
        if (node.type === 'element') {
          tags.push(node.tag);
          for (const key of Object.keys(node.attrs)) attrNames.add(key);
        }
        for (const child of node.children || []) walk(child);
      };
      walk(dom);
      const expectedTags = entry.nodes.filter((n) => n.tag !== '#text').map((n) => n.tag).sort();
      assert.deepEqual(tags.slice().sort(), expectedTags, `${gameId}/${id} tag set changed after HTML round-trip`);
      assert.equal(attrNames.has('onload'), false, `${gameId}/${id} onload attribute injected`);
      assert.equal(attrNames.has('onfocus'), false, `${gameId}/${id} onfocus attribute injected`);
      assert.equal(attrNames.has('autofocus'), false, `${gameId}/${id} autofocus attribute injected`);
      checked += 1;
    }
  }
  assert.equal(checked, 45);
});
