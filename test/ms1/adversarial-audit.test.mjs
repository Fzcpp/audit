import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  detectOwnRustKernel,
  extractOwnBoxesMap,
  maxRectDiff,
  toLk2FullPayload,
} from '../../tools/ms1/rust-kernel-adapter.mjs';
import { createRecordingGL } from '../../tools/ms1/mock-gl.mjs';
import {
  createMs1Pipeline,
  applyM50PatchViaM14,
} from '../../tools/ms1/pipeline.mjs';
import { runScenarioB } from '../../tools/ms1/run-scenarios.mjs';
import {
  parseMs1AuditCliArgs,
  runMs1Audit,
} from '../../tools/ms1/run-ms1-audit.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeTempAudit(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ms1-adv-'));
  const auditDir = path.join(root, 'audit');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(auditDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return { root, auditDir };
}

async function auditFixture(files) {
  const { root, auditDir } = makeTempAudit(files);
  try {
    const res = await runMs1Audit({
      auditDir,
      outDir: path.join(root, 'out'),
      skipGateTests: true,
    });
    const md = fs.readFileSync(res.mdPath, 'utf8');
    return { res, md };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('adversarial: maxRectDiff honestly rejects NaN, missing and extra boxes', () => {
  const nanDiff = maxRectDiff(new Map([[1, [NaN, 0, 10, 10]]]), new Map([[1, [0, 0, 10, 10]]]));
  assert.equal(nanDiff.maxErr, Infinity, 'NaN coordinate must not pass as zero error');
  assert.equal(nanDiff.invalidId, 1);

  const missing = maxRectDiff(new Map([[1, [0, 0, 1, 1]], [2, [0, 0, 1, 1]]]), new Map([[1, [0, 0, 1, 1]]]));
  assert.equal(missing.maxErr, Infinity);
  assert.equal(missing.missingId, 2);

  const extra = maxRectDiff(new Map([[1, [0, 0, 1, 1]]]), new Map([[1, [0, 0, 1, 1]], [2, [0, 0, 1, 1]]]));
  assert.equal(extra.maxErr, Infinity, 'extra boxes in the other map must not be silently ignored');
  assert.equal(extra.extraIds, 1);

  const emptyVsNonEmpty = maxRectDiff(new Map(), new Map([[1, [0, 0, 1, 1]]]));
  assert.equal(emptyVsNonEmpty.maxErr, Infinity);

  assert.equal(maxRectDiff(new Map(), new Map()).maxErr, 0, 'both empty stays a legitimate zero diff');
  assert.deepEqual(
    maxRectDiff(new Map([[1, [1, 2, 3, 4]]]), new Map([[1, [1, 2, 3, 4]]])),
    { maxErr: 0, missingId: null },
  );
});

test('adversarial: extractOwnBoxesMap clamps claimed boxCount to available SoA data', () => {
  const oversized = extractOwnBoxesMap({
    boxCount: 5,
    boxesSoA: { boxCount: 5, nodeKeys: ['k1', 'k2'], x: [1], y: [2], w: [3], h: [4] },
  });
  assert.equal(oversized.size, 1, 'must not fabricate boxes beyond available SoA arrays');
  assert.deepEqual(oversized.get(1), [1, 2, 3, 4]);
  assert.equal(oversized.has('undefined'), false, 'must not invent an "undefined" box id');

  const fractional = extractOwnBoxesMap({
    boxesSoA: new Float32Array([10, 20, 30, 40, 50, 60]),
  });
  assert.equal(fractional.size, 1, 'odd-length typed array keeps only whole quads');
  assert.deepEqual(fractional.get(1), [10, 20, 30, 40]);
});

test('adversarial: toLk2FullPayload assigns positional ids and keeps duplicate-id collapse explicit', () => {
  const scenario = {
    viewport: { width: 100, height: 100, dpr: 1 },
    nodes: [{ tag: 'div', style: { width: '1px' } }, { tag: 'div', style: { width: '2px' } }],
  };
  const payload = toLk2FullPayload('adv', scenario);
  assert.deepEqual(payload.nodes.map((n) => n.id), [1, 2], 'missing ids get stable positional ids, not undefined');
  assert.deepEqual(payload.nodes.map((n) => n.order), [0, 1]);
  assert.deepEqual(payload.styles.map((s) => s.id), [1, 2]);

  const dup = toLk2FullPayload('adv-dup', {
    viewport: { width: 1, height: 1, dpr: 1 },
    nodes: [
      { id: 1, parentId: null, order: 0, style: { width: '1px' } },
      { id: 1, parentId: null, order: 1, style: { width: '2px' } },
    ],
  });
  assert.equal(dup.nodes.length, 2, 'node list keeps both entries');
  assert.equal(dup.styles.length, 1, 'style map collapses duplicate ids (last write wins)');

  assert.throws(() => detectOwnRustKernel({ auditDir: '', wasmPath: 'x.wasm' }), /auditDir must be a non-empty path/);
  assert.throws(() => detectOwnRustKernel({ auditDir: AUDIT_DIR, wasmPath: '   ' }), /wasmPath must be a non-empty path/);
});

test('adversarial: mock-gl rejects NaN/negative bufferSubData offsets without writing', () => {
  const gl = createRecordingGL();
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array([1, 2, 3, 4]));

  assert.throws(() => gl.bufferSubData(gl.ARRAY_BUFFER, NaN, new Uint8Array([9, 9])), /invalid dstByteOffset/);
  assert.deepEqual([...buf.gpuBytes], [1, 2, 3, 4], 'rejected NaN write must not corrupt the buffer');
  assert.throws(() => gl.bufferSubData(gl.ARRAY_BUFFER, -1, new Uint8Array([9])), /invalid dstByteOffset/);
  assert.throws(() => gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Uint8Array([9]), -1), /invalid srcOffset/);
  assert.throws(() => gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Uint8Array([9]), 0, -1), /invalid length/);
  assert.throws(() => gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Uint8Array([9]), 0, 1.5), /invalid length/);

  gl.bufferSubData(gl.ARRAY_BUFFER, 2, new Uint8Array([7, 8]));
  assert.deepEqual([...buf.gpuBytes], [1, 2, 7, 8], 'valid sub-data still lands');
});

test('adversarial: pipeline alias traps are rejected instead of silently falling back', async () => {
  const pipeline = await createMs1Pipeline({ useRealWasm: false });
  const before = pipeline.snapshotCounters();

  assert.throws(
    () => pipeline.applyWrite({ type: 'set-hud-text', target: 'timerrr', text: '9:99' }),
    /unknown target/,
  );
  assert.equal(pipeline.snapshotCounters().l1Writes, before.l1Writes, 'rejected write must not count as L1 write');

  assert.throws(
    () => pipeline.applyWrite({ type: 'set-card-state', cardId: 'card-0', stateKey: 'bogus-state' }),
    /unknown stateKey/,
  );
  assert.throws(
    () => pipeline.applyWrite({ type: 'set-card-state', cardId: 'nope-card', stateKey: 'normal' }),
    /unknown cardId/,
  );
  assert.throws(
    () => pipeline.applyWrite({ type: 'set-card-state', index: 99, stateKey: 'normal' }),
    /out of range/,
  );
  assert.throws(
    () => pipeline.applyWrite({ type: 'geometry-read', index: 99 }),
    /out of range/,
  );
  assert.throws(
    () => pipeline.applyWrite({ type: 'geometry-read', index: -1 }),
    /out of range/,
  );
  assert.throws(() => pipeline.buildHandHtml({ selectedIndex: 99 }), /out of range/);
  assert.throws(() => pipeline.commitUnmergedSequence(null), /must be an array/);
  assert.throws(
    () => applyM50PatchViaM14({ f32: new Float32Array(4) }, null),
    /must be an entries array or a patch object/,
  );
  assert.equal(pipeline.stateChangeLog.length, 0, 'no rejected state change may be logged as applied');

  const ok = pipeline.applyWrite({ type: 'set-card-state', cardId: 'card-1', stateKey: 'selected' });
  assert.equal(ok.stateKey, 'selected', 'valid stateKey still applies');
});

test('adversarial: runScenarioB honors explicit zero and rejects negative updatesPerKind', async () => {
  const zero = await runScenarioB(
    async () => createMs1Pipeline({ useRealWasm: false }),
    { updatesPerKind: 0, batchRepetitions: 1, warmupBatches: 0 },
  );
  assert.equal(zero.totalSlotUpdates, 0, 'explicit 0 means zero updates, not the 600 default');
  assert.equal(zero.l1WritesDelta, 0);

  await assert.rejects(
    () => runScenarioB(async () => createMs1Pipeline({ useRealWasm: false }), { updatesPerKind: -5 }),
    /non-negative integer/,
  );
});

test('adversarial: CLI parsing rejects missing values instead of swallowing flags', () => {
  assert.throws(() => parseMs1AuditCliArgs(['--out']), /--out requires a non-empty value/);
  assert.throws(() => parseMs1AuditCliArgs(['--out', '--help']), /--out requires a non-empty value/);
  assert.throws(() => parseMs1AuditCliArgs(['--audit-dir']), /--audit-dir requires a non-empty value/);
  assert.throws(() => parseMs1AuditCliArgs(['--out', '']), /--out requires a non-empty value/);
  assert.throws(() => parseMs1AuditCliArgs(['--bogus']), /unknown argument/);

  const ok = parseMs1AuditCliArgs(['--out', 'out/adv', '--skip-gate-tests']);
  assert.equal(ok.skipGateTests, true);
  assert.ok(ok.outDir.endsWith(path.join('out', 'adv')));
});

test('adversarial: gate1 fails on empty src scan and catches require(node:) escapes', async () => {
  const emptySrc = await auditFixture({ 'src/keep.mjs': 'export const keep = 1;\n' });
  assert.equal(emptySrc.res.results.gates.gate1.runtimeSrcScannedFileCount, 1);
  assert.equal(emptySrc.res.results.gates.gate1.status, 'pass');

  const noSrc = await auditFixture({});
  assert.equal(noSrc.res.results.gates.gate1.runtimeSrcScannedFileCount, 0);
  assert.equal(noSrc.res.results.gates.gate1.status, 'fail', 'zero scanned files must not pass as zero violations');
  assert.match(noSrc.md, /扫描 0 个文件/);

  const requireEscape = await auditFixture({
    'src/bad.mjs': "const fs = require('node:fs');\nexport const x = fs;\n",
  });
  assert.equal(requireEscape.res.results.gates.gate1.status, 'fail');
  assert.equal(requireEscape.res.results.gates.gate1.runtimeSrcNodeImportCount, 1);
  assert.equal(requireEscape.res.results.gates.gate1.runtimeSrcNodeImports[0].specifier, 'node:fs');
});

test('adversarial: gate4 marks broken or empty evidence honestly instead of collected', async () => {
  const broken = await auditFixture({
    'src/keep.mjs': 'export const keep = 1;\n',
    'reports/pixel-gates/pixel-gates-results.json': '{broken json',
    'reports/divergences/results.json': '{}',
    'reports/golden-selftest/remote-results.json': '{}',
  });
  assert.equal(broken.res.results.gates.gate4.pixelGates.status, 'unreadable');
  assert.equal(broken.res.results.gates.gate4.divergences.status, 'empty');
  assert.equal(broken.res.results.gates.gate4.goldenSelftest.status, 'empty');
  assert.equal(broken.res.results.gates.gate4.status, 'missing', 'no usable evidence must not claim evidence-collected');
  assert.match(broken.md, /pixel-gates：\*\*unreadable\*\*/);

  const emptyPixel = await auditFixture({
    'src/keep.mjs': 'export const keep = 1;\n',
    'reports/pixel-gates/pixel-gates-results.json': JSON.stringify({ perDpr: {}, environment: {} }),
  });
  assert.equal(emptyPixel.res.results.gates.gate4.pixelGates.status, 'empty');
  assert.equal(emptyPixel.res.results.gates.gate4.pixelGates.rows.length, 0);

  const partialRow = await auditFixture({
    'src/keep.mjs': 'export const keep = 1;\n',
    'reports/pixel-gates/pixel-gates-results.json': JSON.stringify({
      perDpr: { dpr1: { comparisons: { 'irOriginal.vsChrome': { paint: 0 } } } },
      summary: {},
    }),
  });
  assert.equal(partialRow.res.results.gates.gate4.pixelGates.status, 'collected');
  assert.equal(partialRow.res.results.gates.gate4.pixelGates.checks.vsChromePaintAndBlobPass, false,
    'rows with missing pass/blob fields must not claim a pass');
});

test('adversarial: gate5 reports the actual baseline windowValid value and gate3 requires AIR1 packages', async () => {
  const noBaseline = await auditFixture({ 'src/keep.mjs': 'export const keep = 1;\n' });
  assert.equal(noBaseline.res.results.gates.gate5.m34WindowValidActual, null);
  assert.ok(
    noBaseline.res.results.gates.gate5.knownUnmet.some((item) => item.item.includes('windowValid=null')),
    'missing baseline file must render null, not a fabricated false',
  );
  assert.equal(noBaseline.res.results.gates.gate3.status, 'fail', 'gate3 cannot pass without validated AIR1 packages');
  assert.equal(noBaseline.res.results.gates.gate3.checks.air1Packages, false);

  const falseBaseline = await auditFixture({
    'src/keep.mjs': 'export const keep = 1;\n',
    'reports/baseline/c8b2f04-four-blocks.json': JSON.stringify({ windowValid: false, summary: {} }),
  });
  assert.equal(falseBaseline.res.results.gates.gate5.m34WindowValidActual, false);
  assert.ok(
    falseBaseline.res.results.gates.gate5.knownUnmet.some((item) => item.item.includes('windowValid=false')),
  );
});

test('adversarial: gate4 tolerates a null DPR summary bucket without crashing', async () => {
  const { res } = await auditFixture({
    'src/keep.mjs': 'export const keep = 1;\n',
    'reports/pixel-gates/pixel-gates-results.json': JSON.stringify({
      perDpr: { dpr1: { comparisons: {} } },
      summary: { dpr1: null, dpr2: { 'irOriginal.irVsOld': { pass: false, deltaGt4: 9, maxDelta: 99, diffPixels: 10 } } },
    }),
  });
  const gate5Items = res.results.gates.gate5.knownUnmet.map((item) => item.item).join('\n');
  assert.match(gate5Items, /dpr2 irOriginal\.irVsOld/);
});

test('adversarial: audit JSON/MD never embed absolute machine paths', async () => {
  const { root, auditDir } = makeTempAudit({ 'src/keep.mjs': 'export const keep = 1;\n' });
  try {
    const res = await runMs1Audit({
      auditDir,
      outDir: path.join(root, 'out'),
      skipGateTests: true,
    });
    const jsonText = fs.readFileSync(res.jsonPath, 'utf8');
    const mdText = fs.readFileSync(res.mdPath, 'utf8');
    assert.equal(jsonText.includes(root), false);
    assert.equal(mdText.includes(root), false);
    assert.equal(jsonText.includes(AUDIT_DIR), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('adversarial R1 P1-1: gate1 catches backtick template dynamic imports and require', async () => {
  const escaped = await auditFixture({
    'src/bad.mjs': [
      'export async function dyn() { return import(`node:fs`); }',
      'const r = require(`node:os`);',
      'export const viaRequire = r;',
      'export async function dyn2(name) { return import(`node:${name}`); }',
      '',
    ].join('\n'),
  });
  const g1 = escaped.res.results.gates.gate1;
  assert.equal(g1.status, 'fail', 'backtick node: imports must not vacuously pass gate1');
  assert.equal(g1.runtimeSrcNodeImportCount, 3);
  assert.ok(g1.runtimeSrcNodeImportSpecifiers.includes('node:fs'));
  assert.ok(g1.runtimeSrcNodeImportSpecifiers.includes('node:os'));
  assert.ok(g1.runtimeSrcNodeImportSpecifiers.some((s) => s.startsWith('node:')), 'interpolated template specifier must be captured');

  const cleanBacktick = await auditFixture({
    'src/ok.mjs': 'export async function ok() { return import(`./local.mjs`); }\n',
  });
  assert.equal(cleanBacktick.res.results.gates.gate1.status, 'pass', 'backtick non-node import must not be flagged');
  assert.equal(cleanBacktick.res.results.gates.gate1.runtimeSrcNodeImportCount, 0);
});

test('adversarial R1 P1-2: gate4 MD renders unreadable/empty honestly for divergences and golden-selftest', async () => {
  const broken = await auditFixture({
    'src/keep.mjs': 'export const keep = 1;\n',
    'reports/divergences/results.json': '{broken divergences',
    'reports/golden-selftest/remote-results.json': '{broken golden',
  });
  assert.equal(broken.res.results.gates.gate4.divergences.status, 'unreadable');
  assert.equal(broken.res.results.gates.gate4.goldenSelftest.status, 'unreadable');
  const sec42 = broken.md.slice(broken.md.indexOf('### 4.2'), broken.md.indexOf('### 4.3'));
  const sec43 = broken.md.slice(broken.md.indexOf('### 4.3'), broken.md.indexOf('### 4.4'));
  assert.match(sec42, /\*\*unreadable\*\*/);
  assert.match(sec43, /\*\*unreadable\*\*/);
  assert.equal(sec42.includes('undefined'), false, 'MD 4.2 must not render undefined metrics for unreadable evidence');
  assert.equal(sec43.includes('undefined'), false, 'MD 4.3 must not render undefined metrics for unreadable evidence');

  const empties = await auditFixture({
    'src/keep.mjs': 'export const keep = 1;\n',
    'reports/divergences/results.json': '{}',
    'reports/golden-selftest/remote-results.json': '{}',
  });
  assert.equal(empties.res.results.gates.gate4.divergences.status, 'empty');
  assert.equal(empties.res.results.gates.gate4.goldenSelftest.status, 'empty');
  const e42 = empties.md.slice(empties.md.indexOf('### 4.2'), empties.md.indexOf('### 4.3'));
  const e43 = empties.md.slice(empties.md.indexOf('### 4.3'), empties.md.indexOf('### 4.4'));
  assert.match(e42, /\*\*empty\*\*/);
  assert.match(e43, /\*\*empty\*\*/);
  assert.equal(e42.includes('undefined'), false);
  assert.equal(e43.includes('undefined'), false);
  assert.equal(e42.includes('0 / 0'), false, 'empty evidence must not masquerade as measured 0/0 metrics');
});

test('adversarial R1 P2-1: gate4 MD 4.1 narrative follows the actual rows, not hardcoded DPR claims', async () => {
  const failing = await auditFixture({
    'src/keep.mjs': 'export const keep = 1;\n',
    'reports/pixel-gates/pixel-gates-results.json': JSON.stringify({
      perDpr: {
        dpr1: {
          dpr: 1,
          comparisons: {
            'irOriginal.vsChrome': { paint: 0, blob: 0, pass: true },
            'irOriginal.irVsOld': { 'delta>4': 24331, maxDelta: 215, diffPixels: 999, pass: false },
          },
          arms: {},
        },
      },
      summary: { dpr1: { 'irOriginal.vsChrome': { pass: true }, 'irOriginal.irVsOld': { pass: false } } },
      environment: {},
    }),
  });
  assert.equal(failing.res.results.gates.gate4.pixelGates.status, 'collected');
  assert.equal(failing.md.includes('DPR1/DPR2 各臂 paint=0'), false, 'narrative must not claim unmeasured DPR2 data');
  assert.match(failing.md, /24331/, 'actual failing delta must be named in the narrative');
  assert.equal(failing.md.includes('在 DPR1/DPR2 均'), false, 'warning tail must not assert hardcoded per-arm DPR outcomes');
});

test('adversarial R1 P2-2: maxRectDiff throws TypeError for non-Map inputs', () => {
  assert.throws(() => maxRectDiff({ 1: [0, 0, 1, 1] }, new Map()), { name: 'TypeError', message: /must be a Map/ });
  assert.throws(() => maxRectDiff(new Map([[1, [0, 0, 1, 1]]]), null), { name: 'TypeError', message: /must be a Map/ });
  assert.throws(() => maxRectDiff(null, new Map()), { name: 'TypeError', message: /must be a Map/ });
  assert.throws(() => maxRectDiff([[1, [0, 0, 1, 1]]], new Map()), { name: 'TypeError', message: /must be a Map/ });
});

test('adversarial R1 P2-3: buildHandHtml rejects negative/NaN selectedIndex instead of ignoring it', async () => {
  const pipeline = await createMs1Pipeline({ useRealWasm: false });
  assert.throws(() => pipeline.buildHandHtml({ selectedIndex: -1 }), /selectedIndex/);
  assert.throws(() => pipeline.buildHandHtml({ selectedIndex: NaN }), /selectedIndex/);
  assert.throws(() => pipeline.buildHandHtml({ selectedIndex: '1' }), /selectedIndex/);
  assert.match(pipeline.buildHandHtml({ selectedIndex: 0 }), /is-selected/);
  assert.doesNotThrow(() => pipeline.buildHandHtml({}));
});

test('adversarial R2 P2: gate5 irVsOld impact follows actual aligned-arm evidence, not a hardcoded claim', async () => {
  const pgFile = (summary) => JSON.stringify({ perDpr: {}, summary, environment: {} });

  // Aligned arm itself fails: its own knownUnmet row must not claim it reaches delta>4=0.
  const alignedFailing = await auditFixture({
    'src/keep.mjs': 'export const keep = 1;\n',
    'reports/pixel-gates/pixel-gates-results.json': pgFile({
      dpr1: { 'irAlignedTemplate.irVsOld': { pass: false, deltaGt4: 7, maxDelta: 99, diffPixels: 3 } },
    }),
  });
  const afItems = alignedFailing.res.results.gates.gate5.knownUnmet
    .filter((item) => item.item.includes('irAlignedTemplate.irVsOld'));
  assert.equal(afItems.length, 1);
  assert.equal(afItems[0].impact.includes('达到内部 delta>4=0 / maxDelta=0'), false,
    'impact must not claim the failing aligned arm reaches delta>4=0');
  assert.match(afItems[0].impact, /delta>4=7/, 'impact must name the actual aligned delta');
  assert.equal(alignedFailing.md.includes('达到内部 delta>4=0 / maxDelta=0'), false,
    'MD gate5 table must not carry the hardcoded claim when the aligned arm fails');

  // Only the original arm fails while the aligned arm truly passes: impact may cite the real values.
  const originalFailing = await auditFixture({
    'src/keep.mjs': 'export const keep = 1;\n',
    'reports/pixel-gates/pixel-gates-results.json': pgFile({
      dpr1: {
        'irOriginal.irVsOld': { pass: false, deltaGt4: 24331, maxDelta: 215, diffPixels: 29685 },
        'irAlignedTemplate.irVsOld': { pass: true, deltaGt4: 0, maxDelta: 0, diffPixels: 0 },
      },
    }),
  });
  const ofItems = originalFailing.res.results.gates.gate5.knownUnmet
    .filter((item) => item.item.includes('irOriginal.irVsOld') && item.item.includes('dpr1'));
  assert.equal(ofItems.length, 1);
  assert.match(ofItems[0].impact, /delta>4=0 \/ maxDelta=0/,
    'passing aligned arm values may be cited from evidence');
  assert.match(ofItems[0].impact, /dpr1/, 'impact must name the DPR bucket the aligned values come from');

  // Aligned arm absent from evidence: impact must say unmeasured, never invent a pass.
  const alignedMissing = await auditFixture({
    'src/keep.mjs': 'export const keep = 1;\n',
    'reports/pixel-gates/pixel-gates-results.json': pgFile({
      dpr2: { 'irOriginal.irVsOld': { pass: false, deltaGt4: 9, maxDelta: 42, diffPixels: 10 } },
    }),
  });
  const amItems = alignedMissing.res.results.gates.gate5.knownUnmet
    .filter((item) => item.item.includes('irOriginal.irVsOld') && item.item.includes('dpr2'));
  assert.equal(amItems.length, 1);
  assert.equal(amItems[0].impact.includes('达到内部 delta>4=0 / maxDelta=0'), false,
    'absent aligned evidence must not be reported as a measured pass');
  assert.match(amItems[0].impact, /未测|无数据|缺失/, 'impact must honestly mark the aligned arm as unmeasured');
});

test('adversarial R3 P2: fieldless irVsOld evidence renders unmeasured, never undefined/null metrics', async () => {
  const pgFile = (perDpr, summary) => JSON.stringify({ perDpr, summary, environment: {} });

  // (a) Aligned arm present but empty: gate5 impact must say unmeasured, not undefined metrics.
  const emptyAligned = await auditFixture({
    'src/keep.mjs': 'export const keep = 1;\n',
    'reports/pixel-gates/pixel-gates-results.json': pgFile({}, {
      dpr2: {
        'irOriginal.irVsOld': { pass: false, deltaGt4: 9, maxDelta: 42, diffPixels: 10 },
        'irAlignedTemplate.irVsOld': {},
      },
    }),
  });
  const eaItems = emptyAligned.res.results.gates.gate5.knownUnmet
    .filter((item) => item.item.includes('irOriginal.irVsOld') && item.item.includes('dpr2'));
  assert.equal(eaItems.length, 1);
  assert.match(eaItems[0].impact, /dpr2 未测/, 'fieldless aligned arm must be marked unmeasured');
  assert.equal(eaItems[0].impact.includes('undefined'), false, 'impact must not render undefined metrics');
  const eaGate5Md = emptyAligned.md.slice(emptyAligned.md.indexOf('## 闸 5'), emptyAligned.md.indexOf('## 闸 6'));
  assert.equal(eaGate5Md.includes('undefined'), false, 'MD gate5 table must not render undefined metrics');

  // (b) Aligned arm with only pass=true (no numeric fields): still unmeasured, never a delta claim.
  const passOnlyAligned = await auditFixture({
    'src/keep.mjs': 'export const keep = 1;\n',
    'reports/pixel-gates/pixel-gates-results.json': pgFile({}, {
      dpr1: {
        'irOriginal.irVsOld': { pass: false, deltaGt4: 9, maxDelta: 42, diffPixels: 10 },
        'irAlignedTemplate.irVsOld': { pass: true },
      },
    }),
  });
  const poItems = passOnlyAligned.res.results.gates.gate5.knownUnmet
    .filter((item) => item.item.includes('irOriginal.irVsOld') && item.item.includes('dpr1'));
  assert.equal(poItems.length, 1);
  assert.match(poItems[0].impact, /dpr1 未测/, 'pass-only aligned arm without delta fields must be unmeasured');
  assert.equal(poItems[0].impact.includes('undefined'), false);
  assert.equal(passOnlyAligned.md.includes('delta>4=undefined'), false);

  // (c) Fieldless failing entry (pass=false only): actual normalizes missing metrics to null, MD never shows undefined.
  const fieldlessFailing = await auditFixture({
    'src/keep.mjs': 'export const keep = 1;\n',
    'reports/pixel-gates/pixel-gates-results.json': pgFile({}, {
      dpr1: { 'irOriginal.irVsOld': { pass: false } },
    }),
  });
  const ffItems = fieldlessFailing.res.results.gates.gate5.knownUnmet
    .filter((item) => item.item.includes('irOriginal.irVsOld'));
  assert.equal(ffItems.length, 1);
  assert.equal(ffItems[0].actual.deltaGt4, null, 'missing deltaGt4 must normalize to null, not undefined');
  assert.equal(ffItems[0].actual.maxDelta, null);
  const ffGate5Md = fieldlessFailing.md.slice(fieldlessFailing.md.indexOf('## 闸 5'), fieldlessFailing.md.indexOf('## 闸 6'));
  assert.equal(ffGate5Md.includes('undefined'), false, 'MD gate5 table must not render undefined for a fieldless entry');

  // (d) 4.1 narrative/table: fieldless aligned row renders unmeasured/dash, never undefined or null metrics.
  const fieldless41 = await auditFixture({
    'src/keep.mjs': 'export const keep = 1;\n',
    'reports/pixel-gates/pixel-gates-results.json': pgFile({
      dpr1: { dpr: 1, comparisons: { 'irOriginal.irVsOld': { 'delta>4': 5, maxDelta: 9, diffPixels: 2, pass: false } }, arms: {} },
      dpr2: { dpr: 2, comparisons: { 'irAlignedTemplate.irVsOld': {} }, arms: {} },
    }, {}),
  });
  const sec41 = fieldless41.md.slice(fieldless41.md.indexOf('### 4.1'), fieldless41.md.indexOf('### 4.2'));
  assert.equal(sec41.includes('undefined'), false, 'MD 4.1 must not render undefined metrics');
  assert.equal(sec41.includes('null'), false, 'MD 4.1 must not render raw null metrics');
  assert.match(sec41, /irAlignedTemplate[\s\S]*未测/, '4.1 aligned narrative must mark the fieldless arm unmeasured');

  // (e) Measured delta but missing maxDelta must not claim the maxDelta<=2 check passes via null coercion.
  const missingMaxDelta = await auditFixture({
    'src/keep.mjs': 'export const keep = 1;\n',
    'reports/pixel-gates/pixel-gates-results.json': pgFile({
      dpr1: { dpr: 1, comparisons: { 'irOriginal.irVsOld': { 'delta>4': 0, diffPixels: 0, pass: true } }, arms: {} },
    }, { dpr1: { 'irOriginal.irVsOld': { deltaGt4: 0, pass: true } } }),
  });
  assert.equal(missingMaxDelta.res.results.gates.gate4.pixelGates.checks.irVsOldMaxDeltaAllLe2, false,
    'missing maxDelta must not pass the <=2 check through null coercion');
});

test('adversarial R1 P2-4: malformed null nodes/keys never become fake string ids', () => {
  const boxes = extractOwnBoxesMap({
    boxesSoA: { nodeKeys: [null, 'k2'], x: [1, 2], y: [3, 4], w: [5, 6], h: [7, 8] },
  });
  assert.equal(boxes.has('null'), false, 'null nodeKey must not become a string "null" box id');
  assert.equal(boxes.has(null), false);
  assert.equal(boxes.size, 1, 'only the usable keyed box remains');
  assert.deepEqual(boxes.get(2), [2, 4, 6, 8]);

  assert.throws(
    () => toLk2FullPayload('adv-null', { viewport: { width: 1, height: 1, dpr: 1 }, nodes: [null] }),
    { name: 'TypeError', message: /nodes\[0\] must be an object/ },
  );
});
