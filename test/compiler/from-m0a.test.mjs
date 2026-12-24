import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MAGIC, FORMAT_VERSION, openContainer } from '../../src/ir/container.mjs';
import {
  DEFAULT_COMPILED_IR_DIR,
  DEFAULT_M0A_REPORT_PATH,
  FROM_M0A_MANIFEST_SCHEMA_VERSION,
  SYNTHETIC_SLOT_OFFSETS_MODE,
  compileM0aReportToAir1,
  loadM0aReport,
  sha256Hex,
  writeCompiledIrArtifacts,
} from '../../tools/compiler/from-m0a.mjs';
import {
  SEC_DRAW_PLAN,
  SEC_ENV_BIND,
  SEC_NODES,
  SEC_SLOTS,
  SEC_STRINGS,
  SEC_STYLE_POOL_F32,
  SEC_STYLE_POOL_U32,
  SEC_TEMPLATES,
  compileAir1Package,
  verifyCompiledPackage,
} from '../../tools/compiler/compile-templates.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');

const EXPECTED_GAMES = ['clash-royale', 'boxhead', 'brick-breaker', 'sheep-sheep'];
const EXPECTED_COUNTS = { 'clash-royale': 11, boxhead: 24, 'brick-breaker': 8, 'sheep-sheep': 2 };

test('from-m0a compiles all 45 real M0a topTemplates across 4 games with exact per-game binding', () => {
  const loaded = loadM0aReport(DEFAULT_M0A_REPORT_PATH);
  const { manifest, binaryFiles } = compileM0aReportToAir1(loaded.report, { reportBytes: loaded.reportBytes });

  assert.equal(manifest.schemaVersion, FROM_M0A_MANIFEST_SCHEMA_VERSION);
  assert.equal(manifest.source.schemaVersion, loaded.report.schemaVersion);
  assert.equal(manifest.source.sourceSchemaVersion, 'm0a-static-1');
  assert.match(manifest.source.sha256, /^[0-9a-f]{64}$/);
  assert.equal(manifest.games.length, 4);
  assert.deepEqual(manifest.games.map((g) => g.gameId).sort(), EXPECTED_GAMES.slice().sort());
  assert.equal(manifest.totals.totalTemplates, 45);
  assert.equal(manifest.totals.templateCount, 45);

  // Totals slot count equals sum of M0a slotTotal across all 45 entries.
  const expectedSlotTotal = loaded.report.games.reduce(
    (acc, g) => acc + g.topTemplates.reduce((s, t) => s + t.slotTotal, 0), 0,
  );
  assert.equal(manifest.totals.totalSlots, expectedSlotTotal);
  assert.equal(manifest.totals.totalSlots, 68);

  for (const gm of manifest.games) {
    assert.equal(gm.templateCount, EXPECTED_COUNTS[gm.gameId], `${gm.gameId} templateCount`);
    assert.equal(gm.m0aCoverage.allAvailableTopTemplatesCompiled, true, `${gm.gameId} compiles all available topTemplates`);
    assert.equal(gm.m0aCoverage.topTemplatesCount, EXPECTED_COUNTS[gm.gameId]);
    assert.match(gm.sha256, /^[0-9a-f]{64}$/);
    assert.ok(gm.byteLength > 0);
    assert.ok(gm.gzipByteLength > 0 && gm.gzipByteLength < gm.byteLength);
    assert.equal(gm.byteLength, binaryFiles.get(gm.file).byteLength);

    // Source commit & report hash binding preserved.
    const reportGame = loaded.report.games.find((g) => g.id === gm.gameId);
    assert.equal(gm.sourceBinding.sourceCommit, reportGame.gitCommit);
    assert.equal(gm.sourceBinding.gitCommit, reportGame.gitCommit);
    assert.equal(gm.sourceBinding.sourceReportSchemaVersion, loaded.report.schemaVersion);
    assert.equal(gm.sourceBinding.sourceReportSha256, sha256Hex(loaded.reportBytes));
    assert.equal(gm.sourceBinding.sourceReportSha256, manifest.source.sha256);
    assert.equal(gm.sourceBinding.sourceReportSha256, manifest.source.sourceReportSha256);
    assert.match(gm.sourceBinding.sourceSha256, /^[0-9a-f]{64}$/);

    // Explicit synthetic slot offset labeling (never claimed as real measured CSS offsets).
    assert.equal(gm.slotOffsetsMode, SYNTHETIC_SLOT_OFFSETS_MODE);
    assert.equal(gm.slotOffsetsMode, 'synthetic-layout-v1');
    assert.equal(manifest.slotOffsetsMode, 'synthetic-layout-v1');
    assert.ok(manifest.slotOffsetsDisclaimer.includes('NOT measured offsets'));
    assert.equal(gm.templates.length, EXPECTED_COUNTS[gm.gameId]);

    for (let i = 0; i < gm.templates.length; i += 1) {
      const tm = gm.templates[i];
      const m0aEntry = reportGame.topTemplates[i];
      assert.equal(tm.templateSourceId, m0aEntry.templateSourceId);
      assert.equal(tm.componentShapeKey, m0aEntry.componentShapeKey);
      assert.equal(tm.componentShapeSignature, m0aEntry.componentShapeSignature);
      assert.equal(tm.skeletonElementCount, m0aEntry.skeletonElementCount);
      assert.equal(tm.slotCount, m0aEntry.slotTotal);
      assert.equal(tm.slotOffsetsMode, SYNTHETIC_SLOT_OFFSETS_MODE);
      assert.equal(tm.syntheticSlotOffsets.length, m0aEntry.slotTotal);

      // Synthetic offsets must not overlap within the same TypedArray view block.
      const byView = new Map();
      for (const offRec of tm.syntheticSlotOffsets) {
        const list = byView.get(offRec.targetType) || [];
        for (const prev of list) {
          assert.ok(offRec.byteOffset >= prev.end || prev.start >= offRec.byteOffset + offRec.byteLength,
            `synthetic offsets non-overlapping in ${offRec.targetType} view: [${offRec.byteOffset},${offRec.byteOffset + offRec.byteLength}) vs [${prev.start},${prev.end})`);
        }
        list.push({ start: offRec.byteOffset, end: offRec.byteOffset + offRec.byteLength });
        byView.set(offRec.targetType, list);
        assert.ok(offRec.ownerNodeLocalIndex >= 0 && offRec.ownerNodeLocalIndex < tm.nodeCount);
      }
    }
  }
});

test('generated on-disk manifest.json and 4 .air1 files match fresh compilation byte-for-byte and pass openContainer/verifyCompiledPackage', () => {
  const outDir = DEFAULT_COMPILED_IR_DIR;
  const manifestPath = path.join(outDir, 'manifest.json');
  assert.ok(fs.existsSync(manifestPath), 'manifest.json must be committed at audit/reports/compiled-ir/manifest.json');

  const diskManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const loaded = loadM0aReport(DEFAULT_M0A_REPORT_PATH);
  const fresh = compileM0aReportToAir1(loaded.report, { reportBytes: loaded.reportBytes });

  assert.deepEqual(diskManifest, fresh.manifest, 'committed manifest must equal fresh compile manifest (deterministic)');
  assert.equal(fs.readFileSync(manifestPath, 'utf8').replace(/\r\n/g, '\n'), `${JSON.stringify(fresh.manifest, null, 2)}\n`);

  let totalTemplates = 0;
  for (const gm of diskManifest.games) {
    const binPath = path.join(outDir, gm.file);
    assert.ok(fs.existsSync(binPath), `${gm.file} must exist`);
    const diskBytes = fs.readFileSync(binPath);
    const freshBytes = Buffer.from(fresh.binaryFiles.get(gm.file));

    assert.equal(diskBytes.byteLength, gm.byteLength);
    assert.equal(diskBytes.byteLength, gm.rawByteLength);
    assert.equal(sha256Hex(diskBytes), gm.sha256, `${gm.gameId} manifest sha256 matches file sha256`);
    assert.deepEqual(diskBytes, freshBytes, `${gm.gameId} recompile byte-identical`);

    // openContainer validation: magic/version/hashes/sections.
    const ab = diskBytes.buffer.slice(diskBytes.byteOffset, diskBytes.byteOffset + diskBytes.byteLength);
    const container = openContainer(ab);
    assert.equal(container.magic, 'AIR1');
    assert.equal(container.magic, MAGIC);
    assert.equal(container.formatVersion, FORMAT_VERSION);
    assert.equal(container.schemaHash, gm.schemaHash);
    assert.equal(container.engineHash, gm.engineHash);
    assert.equal(container.fontProfileHash, gm.fontProfileHash);

    for (const requiredSec of [SEC_ENV_BIND, SEC_STRINGS, SEC_TEMPLATES, SEC_NODES, SEC_SLOTS, SEC_DRAW_PLAN, SEC_STYLE_POOL_F32, SEC_STYLE_POOL_U32]) {
      assert.ok(container.sectionByType(requiredSec), `section 0x${requiredSec.toString(16)} present`);
    }

    // verifyCompiledPackage round-trip data matches M0a and manifest.
    const rt = verifyCompiledPackage(ab, { expected: diskManifest.hashes });
    assert.equal(rt.valid, true);
    assert.equal(rt.templateCount, gm.templateCount);
    assert.equal(rt.slotCount, gm.slotTotal);
    assert.equal(rt.templates.length, EXPECTED_COUNTS[gm.gameId]);
    for (let i = 0; i < rt.templates.length; i += 1) {
      assert.equal(rt.templates[i].templateSourceId, reportGameTemplate(loaded.report, gm.gameId, i).templateSourceId);
      assert.equal(rt.templates[i].slots.length, reportGameTemplate(loaded.report, gm.gameId, i).slotTotal);
      assert.equal(rt.templates[i].nodes.length, reportGameTemplate(loaded.report, gm.gameId, i).skeletonElementCount);
      assert.equal(rt.templates[i].syntheticSlotOffsets, true);
    }
    totalTemplates += rt.templateCount;
  }
  assert.equal(totalTemplates, 45);
});

function reportGameTemplate(report, gameId, index) {
  return report.games.find((g) => g.id === gameId).topTemplates[index];
}

test('binary .air1 files contain zero JS code markers (no "function " or eval call text anywhere in bytes or UTF-16 pool)', () => {
  const fnText = ['func', 'tion '].join('');
  const evalText = ['ev', 'al('].join('');
  const newFnText = ['new ', 'Func', 'tion'].join('');
  const fnRe = new RegExp(fnText.replace(' ', '\\s*'));
  const evalRe = new RegExp('ev' + 'al\\s*\\(');

  for (const gameId of EXPECTED_GAMES) {
    const bytes = fs.readFileSync(path.join(DEFAULT_COMPILED_IR_DIR, 'bin', `${gameId}.air1`));
    const latin1 = bytes.toString('latin1');
    const utf8 = bytes.toString('utf8');
    const utf16le = bytes.toString('utf16le');

    assert.equal(latin1.includes(fnText), false, `${gameId}: raw bytes contain no '${fnText}'`);
    assert.equal(utf8.includes(fnText), false, `${gameId}: utf8 text contains no '${fnText}'`);
    assert.equal(utf16le.includes(fnText), false, `${gameId}: utf16le decode contains no '${fnText}'`);
    assert.equal(fnRe.test(latin1), false, `${gameId}: latin1 no function keyword+(`);
    assert.equal(latin1.includes(evalText), false);
    assert.equal(latin1.includes(newFnText), false);
    assert.equal(evalRe.test(latin1), false);
    assert.equal(evalRe.test(utf8), false);
    assert.equal(evalRe.test(utf16le), false);
    assert.equal(utf8.includes(newFnText), false);
    assert.equal(utf16le.includes(newFnText), false);

    // Verify decoded string pool has no source expressions (M0a expr strings are intentionally excluded).
    const c = openContainer(bytes);
    assert.equal(c.magic, MAGIC);
    const rt = verifyCompiledPackage(bytes);
    for (const s of rt.strings) {
      assert.equal(s.includes(fnText), false, `pool string free of function text: ${s}`);
      assert.equal(evalRe.test(s), false);
      assert.equal(s.includes('=>'), false, `pool string free of arrow function syntax: ${s}`);
    }
    assert.ok(rt.strings.includes('default'), `${gameId} default variantKey interned`);
  }
});

test('repeated compilation is deterministic (sha256 and bytes identical across runs; no timestamps in outputs)', () => {
  const loaded = loadM0aReport(DEFAULT_M0A_REPORT_PATH);
  const r1 = compileM0aReportToAir1(loaded.report, { reportBytes: loaded.reportBytes });
  const r2 = compileM0aReportToAir1(loaded.report, { reportBytes: loaded.reportBytes });
  assert.equal(JSON.stringify(r1.manifest), JSON.stringify(r2.manifest));
  assert.equal(JSON.stringify(r1.manifest).includes('generatedAt'), false, 'manifest must not carry timestamps');

  for (const [k, v] of r1.binaryFiles) {
    assert.deepEqual(Buffer.from(v), Buffer.from(r2.binaryFiles.get(k)));
  }

  // Also test compileAir1Package determinism on a single high-level descriptor list with hashes omitted.
  const a = compileAir1Package({
    templates: [{ templateSourceId: 't:1:1', variantKey: 'v', nodeCount: 2, slots: [{ name: 's', kind: 'text', byteOffset: 0 }] }],
  });
  const b = compileAir1Package({
    templates: [{ templateSourceId: 't:1:1', variantKey: 'v', nodeCount: 2, slots: [{ name: 's', kind: 'text', byteOffset: 0 }] }],
  });
  assert.deepEqual(Buffer.from(a), Buffer.from(b));
});

test('source report sha256 normalizes CRLF/CR to LF before hashing', () => {
  const rawText = fs.readFileSync(DEFAULT_M0A_REPORT_PATH, 'utf8');
  const lfBytes = Buffer.from(rawText.replace(/\r\n?/g, '\n'), 'utf8');
  const crlfBytes = Buffer.from(rawText.replace(/\r\n?/g, '\n').replace(/\n/g, '\r\n'), 'utf8');
  const loaded = loadM0aReport(DEFAULT_M0A_REPORT_PATH);
  assert.deepEqual(loaded.reportBytes, lfBytes);

  const expectedSha = sha256Hex(lfBytes);
  const fromLf = compileM0aReportToAir1(loaded.report, { reportBytes: lfBytes });
  const fromCrlf = compileM0aReportToAir1(loaded.report, { reportBytes: crlfBytes });
  assert.equal(fromLf.manifest.source.sha256, expectedSha);
  assert.equal(fromLf.manifest.source.sourceReportSha256, expectedSha);
  assert.equal(fromCrlf.manifest.source.sha256, expectedSha);
  assert.equal(fromCrlf.manifest.source.sourceReportSha256, expectedSha);
  for (const gm of fromCrlf.manifest.games) {
    assert.equal(gm.sourceBinding.sourceReportSha256, expectedSha);
  }
  assert.deepEqual(fromCrlf.manifest, fromLf.manifest);
  for (const [file, bytes] of fromLf.binaryFiles) {
    assert.deepEqual(Buffer.from(fromCrlf.binaryFiles.get(file)), Buffer.from(bytes));
  }
});

test('writeCompiledIrArtifacts CLI writes to custom out dir, round-trips all files, and leaves repo clean on repeat', () => {
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMP || '/tmp', 'audit-m37-compiler-'));
  try {
    const res1 = writeCompiledIrArtifacts({ outDir: tmp });
    assert.equal(res1.games.length, 4);
    for (const g of res1.games) {
      assert.equal(g.sha256Matches, true);
      assert.equal(g.slotOffsetsMode, 'synthetic-layout-v1');
    }
    const manifestHash1 = sha256Hex(fs.readFileSync(res1.manifestPath));
    const hashesBefore = res1.games.map((g) => sha256Hex(fs.readFileSync(g.path)));

    const res2 = writeCompiledIrArtifacts({ outDir: tmp });
    assert.equal(sha256Hex(fs.readFileSync(res2.manifestPath)), manifestHash1);
    assert.deepEqual(res2.games.map((g) => sha256Hex(fs.readFileSync(g.path))), hashesBefore);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
