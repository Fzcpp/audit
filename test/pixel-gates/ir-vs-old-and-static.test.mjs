import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  OFFICIAL_GATE_THRESHOLDS,
  computeIrVsOld,
  computeRawDeltaStats,
  compareBoxes,
  buildDiffHighlightPng,
  attributeDiffByRegions,
  evaluateIrVsOldPass,
  AUDIT_ROOT,
  listFilesRecursive,
} from './metrics.mjs';
import { ORIGINAL_VERTEX_SHADER, ORIGINAL_FRAGMENT_SHADER, shaderSourcesForArm } from '../../prototypes/pixel-gates/shader-source.mjs';
import { buildOldPipelinePlan } from '../../prototypes/pixel-gates/scene-items.mjs';

function makeImg(w, h, fill = [40, 60, 80, 255]) {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    data[i * 4] = fill[0];
    data[i * 4 + 1] = fill[1];
    data[i * 4 + 2] = fill[2];
    data[i * 4 + 3] = fill[3];
  }
  return { width: w, height: h, data };
}

function setPx(img, x, y, rgb, a = 255) {
  const i = (y * img.width + x) * 4;
  img.data[i] = rgb[0];
  img.data[i + 1] = rgb[1];
  img.data[i + 2] = rgb[2];
  img.data[i + 3] = a;
}

test('irVsOld: maxDelta=2 passes, maxDelta=3 fails, delta>4=0 with delta=3 passes (threshold semantics are exact)', () => {
  const base = makeImg(10, 10, [100, 100, 100, 255]);
  const d2 = makeImg(10, 10, [100, 100, 100, 255]);
  d2.data[0] = 102; // delta = 2
  const r2 = computeIrVsOld(d2, base);
  assert.equal(r2.diffPixels, 1);
  assert.equal(r2.diffGt4Pixels, 0);
  assert.equal(r2.maxDelta, 2);
  assert.equal(r2.pass, true);
  assert.equal(evaluateIrVsOldPass(r2), true);

  const d3 = makeImg(10, 10, [100, 100, 100, 255]);
  d3.data[0] = 103; // delta = 3 (>2, <=4)
  const r3 = computeIrVsOld(d3, base);
  assert.equal(r3.diffGt4Pixels, 0, 'delta=3 is not >4');
  assert.equal(r3.maxDelta, 3);
  assert.equal(r3.pass, false, 'maxDelta<=2 rejects delta=3');
  assert.equal(r3.maxDeltaPass, false);
  assert.equal(r3.deltaGt4Pass, true);

  const d4 = makeImg(10, 10, [100, 100, 100, 255]);
  d4.data[0] = 104; // delta = 4 (not > 4)
  assert.equal(computeIrVsOld(d4, base).diffGt4Pixels, 0);

  const d5 = makeImg(10, 10, [100, 100, 100, 255]);
  d5.data[0] = 105; // delta = 5 (> 4)
  const r5 = computeIrVsOld(d5, base);
  assert.equal(r5.diffGt4Pixels, 1);
  assert.equal(r5.deltaGt4Pass, false);
  assert.equal(r5.maxDelta, 5);
});

test('irVsOld: negative control (2px shift or color change) produces large delta>4 and fails gate', () => {
  const oldImg = makeImg(60, 60, [20, 20, 20, 255]);
  for (let y = 10; y < 30; y += 1) for (let x = 10; x < 30; x += 1) setPx(oldImg, x, y, [200, 50, 50, 255]);
  const shifted = makeImg(60, 60, [20, 20, 20, 255]);
  for (let y = 10; y < 30; y += 1) for (let x = 12; x < 32; x += 1) setPx(shifted, x, y, [200, 50, 50, 255]);
  const r = computeIrVsOld(shifted, oldImg);
  assert.equal(r.diffGt4Pixels, 80, '2px shift on a 20x20 box creates 2*20*2=80 edge pixels of high contrast');
  assert.ok(r.maxDelta >= 180);
  assert.equal(r.pass, false);

  const diffImg = buildDiffHighlightPng(shifted, oldImg, { deltaThreshold: 4 });
  assert.equal(diffImg.data[(20 * 60 + 11) * 4], 255, 'diff highlight marks differing pixel red');
});

test('box comparison: <=0.5px passes, +1px injection fails with rectDiffCount and maxBoxDelta=1', () => {
  const ref = [
    { id: 'a', x: 10, y: 20, width: 30, height: 40 },
    { id: 'b', x: 50, y: 60, width: 20, height: 10 },
  ];
  const ok = compareBoxes(ref, [
    { id: 'b', x: 50.5, y: 60, width: 20, height: 10 },
    { id: 'a', x: 10.5, y: 19.5, width: 30, height: 40.5 },
  ]);
  assert.equal(ok.maxBoxDelta, 0.5);
  assert.equal(ok.pass, true, 'exact 0.5px boundary passes and order does not matter (matched by id)');

  const bad = compareBoxes(ref, [
    { id: 'b', x: 51, y: 60, width: 20, height: 10 },
    { id: 'a', x: 10.5, y: 20, width: 30, height: 40 },
  ]);
  assert.equal(bad.pass, false, '1px box offset must FAIL <=0.5px box gate');
  assert.equal(bad.maxBoxDelta, 1);
  assert.equal(bad.rectDiffCount, 1);
  assert.equal(bad.maxBoxDeltaAt, 'b');

  // Missing / extra IDs detected even when array lengths or prefixes match
  const missing = compareBoxes(ref, [{ id: 'a', x: 10, y: 20, width: 30, height: 40 }]);
  assert.deepEqual(missing.onlyReference, ['b']);
  assert.equal(missing.pass, false);
});

test('attributeDiffByRegions buckets diff pixels and records sample coordinates', () => {
  const a = makeImg(20, 20, [10, 10, 10, 255]);
  const b = makeImg(20, 20, [10, 10, 10, 255]);
  setPx(b, 2, 2, [200, 10, 10, 255]); // inside region r1 [0,0,10,10]
  setPx(b, 15, 15, [200, 10, 10, 255]); // outside regions
  const res = attributeDiffByRegions(a, b, { r1: { x0: 0, y0: 0, x1: 10, y1: 10 } }, { cssScale: 1 });
  assert.equal(res.totalDiffPixels, 2);
  assert.equal(res.regions.r1.diffGt4Pixels, 1);
  assert.equal(res.regions.outsideRegions.diffGt4Pixels, 1);
  assert.deepEqual(res.regions.r1.sampleCoords[0].px, [2, 2]);
});

test('prototype/pixel-gates sources contain no eval(/new Function, use LF line endings, and never import node:', () => {
  const protoDir = path.join(AUDIT_ROOT, 'prototypes', 'pixel-gates');
  const files = listFilesRecursive(protoDir);
  assert.ok(files.length >= 6, 'expected prototype files to exist');
  for (const file of files) {
    const buf = fs.readFileSync(file);
    const text = buf.toString('utf8');
    assert.equal(text.includes('\r'), false, `${path.relative(AUDIT_ROOT, file)} must use LF line endings (no CR)`);
    assert.equal(/\beval\s*\(/.test(text), false, `${file} must not contain eval(`);
    assert.equal(/\bnew\s+Function\b/.test(text), false, `${file} must not contain new Function`);
    if (file.endsWith('.mjs')) {
      assert.equal(/from\s+['"]node:/.test(text), false, `${file} browser module must not import node: builtins`);
    }
  }
  // Also check our tools/test scripts use LF
  for (const rel of [
    'tools/pixel-gates/metrics.mjs',
    'tools/pixel-gates/run-pixel-gates.mjs',
    'tools/pixel-gates/run-remote.mjs',
    'test/pixel-gates/metrics.mjs',
    'test/pixel-gates/vs-chrome-official.test.mjs',
    'test/pixel-gates/ir-vs-old-and-static.test.mjs',
  ]) {
    const text = fs.readFileSync(path.join(AUDIT_ROOT, rel), 'utf8');
    assert.equal(text.includes('\r'), false, `${rel} must use LF line endings`);
  }
});

test('prototypes/batch, tools/m1, reports/m1 are unmodified vs HEAD (no git diff in scope-outside directories)', () => {
  let gitTop;
  try {
    gitTop = path.resolve(execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: AUDIT_ROOT, encoding: 'utf8' }).trim());
  } catch {
    return; // clean non-git export; skip git check
  }
  const pathspecs = [
    path.join(AUDIT_ROOT, 'prototypes', 'batch'),
    path.join(AUDIT_ROOT, 'tools', 'm1'),
    path.join(AUDIT_ROOT, 'reports', 'm1'),
  ]
    .filter((dir) => fs.existsSync(dir))
    .map((dir) => path.relative(gitTop, dir).split(path.sep).join('/'))
    .filter((rel) => rel && !rel.startsWith('..') && !path.isAbsolute(rel));
  if (pathspecs.length === 0) return;
  const diff = execFileSync('git', [
    '-c', 'core.quotepath=false',
    'diff', '--name-only', 'HEAD', '--',
    ...pathspecs,
  ], { cwd: gitTop, encoding: 'utf8' });
  const prefixes = pathspecs.map((rel) => `${rel}/`);
  const phaseEMigrations = new Set([
    'tools/m1/formal-window-run.mjs',
    'tools/m1/visual-evidence-capture.mjs',
  ]);
  const unexpected = diff
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((p) => prefixes.some((prefix) => p.startsWith(prefix)))
    .filter((p) => !phaseEMigrations.has(p));
  assert.deepEqual(unexpected, [], `protected M21 files modified: ${unexpected.join(', ')}`);
});

test('ADR-009 template alignment: irOriginal shader is verbatim M21 batch shader, irAlignedTemplate uses baseline insideRounded discard + CSS px coords', async () => {
  const batchShader = await import('../../prototypes/batch/shader-source.mjs');
  assert.equal(ORIGINAL_VERTEX_SHADER, batchShader.VERTEX_SHADER, 'irOriginal vertex shader must be byte-identical to M21 batch prototype');
  assert.equal(ORIGINAL_FRAGMENT_SHADER, batchShader.FRAGMENT_SHADER, 'irOriginal fragment shader must be byte-identical to M21 batch prototype');

  const aligned = shaderSourcesForArm('irAlignedTemplate');
  assert.equal(aligned.templateFormula, 'baselineSetClipFillInsideRoundedSnapCssPxSharedPrim0');
  assert.ok(aligned.fragment.includes('if (a <= 0.0) discard;'), 'aligned template fragment discards a<=0 like baseline fill');
  assert.ok(aligned.vertex.includes('v_pos = (a_pos - 0.5) * size;'), 'aligned vertex uses CSS-px size like baseline VERTEX');
  assert.ok(!aligned.vertex.includes('* size * u_scale'), 'aligned SDF no longer scales v_pos by devicePixelRatio');

  // Scene plan: 32 items, matching scene-spec slots and gradients/colors/radii/clip chains
  const plan = buildOldPipelinePlan({ selectedCard: 1, progress: 0.62 });
  assert.equal(plan.items.length, 32);
  const byName = new Map(plan.items.map((it) => [it.name, it]));
  assert.deepEqual(byName.get('panel.bg').rect, [16, 16, 358, 112]);
  assert.deepEqual(byName.get('clip.inner.swipe').clipEntries.map((c) => c.rect), [[16, 410, 190, 170], [124, 440, 118, 86]]);
  assert.ok(Math.abs(byName.get('card1.halo').color[3] - 0.55) < 1e-6);
  assert.equal(byName.get('card0.halo').color[3], 0);
  assert.equal(OFFICIAL_GATE_THRESHOLDS.boxMaxDelta, 0.5);
});
