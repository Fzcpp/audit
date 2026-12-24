import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

import {
  isPathInsideRoot,
  resolveRequestPath,
  startStaticServer,
} from '../../tools/text-pixel-gate/static-server.mjs';
import {
  parseArgs,
  assertNoFontBinariesInReportDir,
  buildBundleTarBuffer,
  selectRepresentativePngs,
  planRepresentativePngs,
  applyStagedResultsToReportDir,
} from '../../tools/text-pixel-gate/run-text-pixel-gate.mjs';
import { renderMarkdownReport } from '../../tools/text-pixel-gate/report-markdown.mjs';
import { summarizeSlotAdmission } from '../../tools/text-pixel-gate/slot-geometry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('resolveRequestPath blocks directory traversal, backslash, nul, malformed encoding and outside-root', () => {
  const root = path.resolve('/virtual/root');
  const mounts = {
    '/': path.join(root, 'public'),
    '/src/': path.join(root, 'src'),
  };

  const ok = resolveRequestPath(mounts, '/src/ir/slots.mjs?v=1');
  assert.equal(ok.ok, true);
  assert.equal(ok.filePath, path.join(root, 'src', 'ir', 'slots.mjs'));

  const index = resolveRequestPath(mounts, '/');
  assert.equal(index.ok, true);
  assert.equal(index.filePath, path.join(root, 'public', 'index.html'));

  const attacks = [
    '/../../etc/passwd',
    '/src/../../etc/passwd',
    '/%2e%2e/%2e%2e/etc/passwd',
    '/src/%2e%2e%2f%2e%2e%2fsecret',
    '/src/..\\..\\windows\\win.ini',
    '/src/%5c..%5csecret',
    '/src/%00.mjs',
    '/src/%E0%A4%A',
  ];
  for (const url of attacks) {
    const r = resolveRequestPath(mounts, url);
    assert.equal(r.ok, false, `expected ${url} to be rejected`);
    assert.ok(r.status === 400 || r.status === 403 || r.status === 404, `unexpected status ${r.status} for ${url}`);
  }
  assert.equal(isPathInsideRoot(root, path.join(root, 'a', 'b')), true);
  assert.equal(isPathInsideRoot(root, path.resolve(root, '..', 'outside')), false);
});

test('startStaticServer serves only mapped roots and never leaks traversal files over HTTP', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-http-test-'));
  const pubDir = path.join(tmp, 'public');
  fs.mkdirSync(pubDir, { recursive: true });
  fs.writeFileSync(path.join(pubDir, 'index.html'), '<h1>ok</h1>');
  const secretPath = path.join(tmp, 'secret.txt');
  fs.writeFileSync(secretPath, 'TOP-SECRET');

  const srv = await startStaticServer({ '/': pubDir }, {
    virtualFiles: new Map([['/__fonts__/virtual.otf', { body: Buffer.from([1, 2, 3]), contentType: 'font/otf' }]]),
  });
  try {
    const fetchText = (urlPath) => new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: new URL(srv.origin).port, path: urlPath }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), type: res.headers['content-type'] }));
      });
      req.on('error', reject);
    });

    const home = await fetchText('/');
    assert.equal(home.status, 200);
    assert.equal(home.body, '<h1>ok</h1>');

    const font = await fetchText('/__fonts__/virtual.otf');
    assert.equal(font.status, 200);
    assert.equal(font.type, 'font/otf');

    for (const bad of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt']) {
      const r = await fetchText(bad);
      assert.notEqual(r.status, 200);
      assert.ok(!r.body.includes('TOP-SECRET'));
    }
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('report generator renders all real numbers from result JSON and refuses font binaries', () => {
  const mk = (pass, ink, inkMass, paint, blob) => ({
    pass, ink, inkPass: ink <= 0.5, inkMass, inkMassPass: inkMass <= 0.15,
    paint, paintPass: paint <= 0.005, blob, blobPass: blob <= 16,
    maxBoxDeltaPx: 0, textRectsCount: 2, evaluatedInkMassBands: 2, reasons: pass ? [] : ['ink-mass'],
  });
  const fakeResult = {
    environmentLabel: '测试环境标签',
    startedAt: '2026-12-25T00:00:00.000Z',
    finishedAt: '2026-12-25T00:01:00.000Z',
    runtime: { chromiumVersion: '140.0.7339.0', versions: { playwright: '1.55.0', pixelmatch: '5.3.0', pngjs: '6.0.0' }, nodeVersion: 'v22.14.0' },
    fonts: [{ fontKey: 'noto-bold', sourceSystemFile: '/sys/Noto.ttc', sourceTtcFaceIndex: 2, sourceTtcFaceFamily: 'Noto Sans CJK SC', fontWeight: 700, bytesInMemoryOnly: 1234567, license: 'SIL OFL 1.1', cmapCoverageOk: true }],
    thresholds: { paintMax: 0.005, blobMax: 16, inkMax: 0.5, inkMassMax: 0.15, boxTolerancePx: 0.5 },
    perDpr: {
      dpr1: {
        l1MeasureTextBurst: burstStub(0, 0),
        scenarios: {
          'timer-l1-step': {
            comparisons: {
              l1UpdatedVsChromeUpdated: {
                summary: { ...mk(false, 0.12, 0.18321, 0.002, 5), centroidWorst: 0.4, inkMassWorstAt: ' @t', },
                raw: { inkSamples: [{ dx: 0.12, dy: 0.01, worst: 0.12 }], shiftWorstAt: ' @t', },
              },
            },
          },
        },
      },
      dpr2: {
        l1MeasureTextBurst: burstStub(0, 0),
        scenarios: {
          'timer-l1-step': {
            comparisons: {
              l1UpdatedVsChromeUpdated: {
                summary: { ...mk(true, 0.08, 0.042, 0.001, 4), centroidWorst: 0.2, inkMassWorstAt: ' @t' },
                raw: { inkSamples: [{ dx: 0.08, dy: 0, worst: 0.08 }], shiftWorstAt: ' @t' },
              },
            },
          },
        },
      },
    },
    negativeControls: {
      dpr1: negStub(), dpr2: negStub(),
    },
    summary: {
      allVsChromeTextGatesPassBothDpr: false,
      rows: [
        {
          id: 'timer-l1-step',
          byDpr: {
            dpr1: {
              l1UpdatedVsChromeUpdated: mk(false, 0.12, 0.18321, 0.002, 5),
              initialL1VsChromeInitial: mk(true, 0.1, 0.05, 0.001, 2),
              coldTargetVsChromeUpdated: mk(true, 0.11, 0.06, 0.001, 2),
              irVsOldUpdateVsColdTarget: { deltaGt4Pixels: 0, maxDelta: 0, diffAnyPixels: 0, pass: true },
            },
            dpr2: {
              l1UpdatedVsChromeUpdated: mk(true, 0.08, 0.042, 0.001, 4),
              initialL1VsChromeInitial: mk(true, 0.1, 0.05, 0.001, 2),
              coldTargetVsChromeUpdated: mk(true, 0.11, 0.06, 0.001, 2),
              irVsOldUpdateVsColdTarget: { deltaGt4Pixels: 0, maxDelta: 1, diffAnyPixels: 4, pass: true },
            },
          },
        },
      ],
    },
  };

  const md = renderMarkdownReport(fakeResult);
  assert.ok(md.includes('0.18321'), 'exact unrounded inkMass must appear in report');
  assert.ok(md.includes('未达标 FAIL'), 'failing gate must be explicitly marked as failed');
  assert.ok(!md.includes('\r'), 'markdown output must be pure LF');
  assert.ok(md.includes('SIL OFL 1.1'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-font-guard-'));
  try {
    assert.equal(assertNoFontBinariesInReportDir(tmp), true);
    fs.writeFileSync(path.join(tmp, 'leak.ttf'), Buffer.from([0, 1, 2]));
    assert.throws(() => assertNoFontBinariesInReportDir(tmp), /forbidden font binary/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('bundle builder includes required runtime modules and tools without node_modules or fonts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-bundle-test-'));
  try {
    const auditDir = path.resolve(__dirname, '..', '..');
    const { tarPath, files } = buildBundleTarBuffer(auditDir, tmp);
    assert.ok(fs.existsSync(tarPath));
    assert.ok(files.includes('tools/text-pixel-gate'));
    assert.ok(files.includes('src/font-shaper-rs'));
    assert.ok(!files.some((f) => f.endsWith('.ttf') || f.endsWith('.ttc') || f.endsWith('.otf')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('parseArgs defaults never enable local browser on default invocation', () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.local, false);
  assert.equal(defaults.host, 'audit-tencent');
  const local = parseArgs(['--local', '--report-dir', '/tmp/x']);
  assert.equal(local.local, true);
  assert.equal(local.reportDir, path.resolve('/tmp/x'));
});

function burstStub(m, f) {
  return {
    l1ProtoMeasureDelta: m,
    l1ProtoFillDelta: f,
    glDrawCallsTotal: 600,
    glDrawCallsPerStep: { min: 1, max: 1, mean: 1 },
    glTexSubImage2DDuringBurst: 0,
    vboUploadBufferSubDataCalls: 2400,
    vboBytesUploadedPerStepMean: 1024,
    jsMsPerStepWithRenderSubmit: { p50: 0.2, p95: 0.4 },
    negativeControls: { nativeMeasureTextOnce: { delta: 1 }, nonFixedWidthMeasureLoop: { calls: 560 } },
    l1MeasureTextZeroPass: m === 0 && f === 0,
  };
}

function negStub() {
  return {
    shift2px: { summary: { ink: 1.98, inkMass: 0.3, paint: 0.004, blob: 20, pass: false }, passGateAfterInjection: false, rejected: true, inkExceeds05: true },
    wrongChar: { summary: { ink: 0.9, inkMass: 0.22, paint: 0.003, blob: 14, pass: false }, passGateAfterInjection: false, rejected: true },
    m57EmptyTextRectsBlindnessProof: { samplesWithEmptyTable: 0, inkWithEmptyRuntimeStyleTable: 0, samplesWithRealTable: 2, inkWithRealGoldenTextRects: 1.98 },
    nodeDirectCrossCheck: { shift2pxInk: 1.98, shift2pxInkPass: false, shift2pxSamplesCount: 2, wrongCharInkMassWorst: 0.22, wrongCharInkMassPass: false },
    teethVerified: true,
  };
}

function mkPngRef(name, prefix = 'screenshots/') {
  return { path: `${prefix}${name}`, bytes: 100 };
}

function snapshotFiles(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isFile()) out[f] = fs.readFileSync(p);
  }
  return out;
}

test('P1-1 selectRepresentativePngs handles screenshots/-prefixed refs with flat files on disk without ReferenceError or losing kept PNGs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-png-select-'));
  try {
    const names = [
      'dpr1-a-chrome-target.png',
      'dpr1-a-l1-updated.png',
      'dpr1-a-diff.png',
      'dpr1-negative-shift2px-diff.png',
    ];
    for (const n of names) fs.writeFileSync(path.join(tmp, n), Buffer.from(`PNG:${n}`));
    fs.writeFileSync(path.join(tmp, 'old-stale.png'), Buffer.from('OLD'));
    fs.writeFileSync(path.join(tmp, 'text-pixel-gate-results.json'), '{"keep":true}');

    const result = {
      perDpr: {
        dpr1: {
          scenarioImageFiles: {
            a: {
              chromeTarget: mkPngRef('dpr1-a-chrome-target.png', 'screenshots/'),
              l1Updated: mkPngRef('dpr1-a-l1-updated.png', 'screenshots/'),
              diff: mkPngRef('dpr1-a-diff.png', 'screenshots/'),
            },
          },
        },
        dpr2: { scenarioImageFiles: {} },
      },
    };

    const kept = selectRepresentativePngs(result, tmp, {});
    assert.ok(Array.isArray(kept));
    for (const n of names) assert.ok(kept.includes(n), `expected ${n} in kept list, got ${JSON.stringify(kept)}`);
    for (const n of names) assert.ok(fs.existsSync(path.join(tmp, n)), `${n} must still exist on disk`);
    assert.ok(!fs.existsSync(path.join(tmp, 'old-stale.png')), 'non-kept stale PNG should be pruned after planning');
    assert.ok(fs.existsSync(path.join(tmp, 'text-pixel-gate-results.json')), 'non-PNG files must never be deleted');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-1 selectRepresentativePngs prunes >200KB single PNG and over-budget combinations via pure plan (no crash)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-png-budget-'));
  try {
    fs.writeFileSync(path.join(tmp, 'dpr1-big-chrome-target.png'), Buffer.alloc(210 * 1024, 1));
    fs.writeFileSync(path.join(tmp, 'dpr1-a-chrome-target.png'), Buffer.alloc(100 * 1024, 2));
    fs.writeFileSync(path.join(tmp, 'dpr1-a-l1-updated.png'), Buffer.alloc(100 * 1024, 3));
    fs.writeFileSync(path.join(tmp, 'dpr1-a-diff.png'), Buffer.alloc(100 * 1024, 4));

    const result = {
      perDpr: {
        dpr1: {
          scenarioImageFiles: {
            big: { chromeTarget: mkPngRef('dpr1-big-chrome-target.png') },
            a: {
              chromeTarget: mkPngRef('dpr1-a-chrome-target.png'),
              l1Updated: mkPngRef('dpr1-a-l1-updated.png'),
              diff: mkPngRef('dpr1-a-diff.png'),
            },
          },
        },
        dpr2: { scenarioImageFiles: {} },
      },
    };

    // Pure plan does not mutate disk at all.
    const plan = planRepresentativePngs(result, tmp, { maxTotalBytes: 150 * 1024 });
    assert.ok(plan.removedOversize.some((x) => x.file === 'dpr1-big-chrome-target.png'));
    assert.ok(plan.removedOverBudget.length >= 1);
    assert.ok(fs.existsSync(path.join(tmp, 'dpr1-big-chrome-target.png')), 'pure plan must not delete oversized file');

    const kept = selectRepresentativePngs(result, tmp, {});
    assert.ok(!kept.includes('dpr1-big-chrome-target.png'));
    assert.ok(!fs.existsSync(path.join(tmp, 'dpr1-big-chrome-target.png')));
    assert.ok(kept.length >= 1);
    assert.ok(fs.existsSync(path.join(tmp, kept[0])));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-1 safety negative control: injected planning error or empty keep plan never deletes or mutates existing reportDir files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-png-safety-'));
  try {
    fs.writeFileSync(path.join(tmp, 'existing-evidence-1.png'), Buffer.from('ORIGINAL-BYTES-1'));
    fs.writeFileSync(path.join(tmp, 'existing-evidence-2.png'), Buffer.from('ORIGINAL-BYTES-2'));
    fs.writeFileSync(path.join(tmp, 'text-pixel-gate-results.json'), 'ORIGINAL-JSON');
    fs.writeFileSync(path.join(tmp, 'TEXT-PIXEL-GATE-REPORT.md'), 'ORIGINAL-MD');
    const before = snapshotFiles(tmp);

    // 1. Injected exception in planning hook.
    assert.throws(() => selectRepresentativePngs({ perDpr: {} }, tmp, {
      planFilterHook: () => { throw new Error('injected planner failure'); },
    }), /injected planner failure/);
    const after1 = snapshotFiles(tmp);
    assert.deepEqual(Object.keys(after1), Object.keys(before));
    for (const k of Object.keys(before)) assert.ok(after1[k].equals(before[k]), `${k} must be byte-identical`);

    // 2. Result referencing zero present files -> keepFiles empty -> safety guard throws before deleting anything.
    assert.throws(() => selectRepresentativePngs({ perDpr: {} }, tmp, {}), /refusing to delete all existing PNGs/);
    const after2 = snapshotFiles(tmp);
    for (const k of Object.keys(before)) assert.ok(after2[k].equals(before[k]));

    // 3. Staged orchestrator pipeline failure (e.g. oversized only or hook error) leaves reportDir completely untouched.
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-staging-safe-'));
    try {
      fs.writeFileSync(path.join(staging, 'huge.png'), Buffer.alloc(300 * 1024, 9));
      const badResult = {
        perDpr: { dpr1: { scenarioImageFiles: { x: { chromeTarget: mkPngRef('huge.png', '') } } } },
      };
      assert.throws(() => applyStagedResultsToReportDir({ stagingDir: staging, result: badResult, reportDir: tmp }), /keepFiles is empty/);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
    const after3 = snapshotFiles(tmp);
    assert.deepEqual(Object.keys(after3).sort(), Object.keys(before).sort());
    for (const k of Object.keys(before)) assert.ok(after3[k].equals(before[k]), `${k} must survive failed staging intact`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-1 applyStagedResultsToReportDir commits atomically after staging succeeds and keeps MD == renderMarkdownReport(JSON)', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-staged-commit-'));
  const reportDir = path.join(tmpRoot, 'report');
  const stagingDir = path.join(tmpRoot, 'staging');
  try {
    fs.mkdirSync(reportDir, { recursive: true });
    fs.writeFileSync(path.join(reportDir, 'stale-old-name.png'), Buffer.from('STALE'));
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, 'dpr1-a-chrome-target.png'), Buffer.from('NEW-REF'));
    fs.writeFileSync(path.join(stagingDir, 'dpr1-a-l1-updated.png'), Buffer.from('NEW-L1'));
    fs.writeFileSync(path.join(stagingDir, 'dpr1-a-diff.png'), Buffer.from('NEW-DIFF'));

    const mkM = (v) => ({ pass: true, ink: v, inkPass: true, inkMass: v, inkMassPass: true, paint: 0, paintPass: true, blob: 0, blobPass: true, maxBoxDeltaPx: 0, textRectsCount: 2, evaluatedInkMassBands: 2, reasons: [] });
    const scObj = (id) => ({
      id,
      updateInfo: { tierCounts: { tier1: 2, tier2: 0, tier3: 0 }, needsLayoutCount: 0, slots: [{ tier: 1, needsLayout: false, reason: 'ok' }, { tier: 1, needsLayout: false, reason: 'ok' }] },
      pureL1Pass: true,
      comparisons: {
        l1UpdatedVsChromeUpdated: { summary: { ...mkM(0.1), centroidWorst: 0.1 }, raw: { inkSamples: [] } },
      },
    });
    const result = {
      environmentLabel: 'stage-test',
      startedAt: '2026-12-25T00:00:00Z',
      finishedAt: '2026-12-25T00:01:00Z',
      runtime: { chromiumVersion: '140', versions: { playwright: '1.55', pixelmatch: '5.3.0', pngjs: '7.0.0' }, nodeVersion: 'v22' },
      fonts: [],
      thresholds: { paintMax: 0.005, blobMax: 16, inkMax: 0.5, inkMassMax: 0.15, boxTolerancePx: 0.5 },
      negativeControls: {},
      perDpr: {
        dpr1: {
          scenarios: { a: scObj('a') },
          scenarioImageFiles: {
            a: {
              chromeTarget: { path: 'screenshots/dpr1-a-chrome-target.png' },
              l1Updated: { path: 'screenshots/dpr1-a-l1-updated.png' },
              diff: { path: 'screenshots/dpr1-a-diff.png' },
            },
          },
          l1MeasureTextBurst: {
            l1ProtoMeasureDelta: 0, l1ProtoFillDelta: 0, glDrawCallsTotal: 600,
            glDrawCallsPerStep: { min: 1, max: 1, mean: 1 }, glTexSubImage2DDuringBurst: 0,
            vboUploadBufferSubDataCalls: 1200, vboBytesUploadedPerStepMean: 100,
            jsMsPerStepWithRenderSubmit: { p50: 0.1, p95: 0.2 },
            negativeControls: { nativeMeasureTextOnce: { delta: 1 }, nonFixedWidthMeasureLoop: { calls: 580 } },
            l1MeasureTextZeroPass: true,
          },
          shaperVsDomWidthChecks: [],
        },
        dpr2: {
          scenarios: { a: scObj('a') },
          scenarioImageFiles: {},
          l1MeasureTextBurst: null,
          shaperVsDomWidthChecks: [],
        },
      },
      summary: {
        allVsChromeTextGatesPassBothDpr: true,
        rows: [{
          id: 'a',
          byDpr: {
            dpr1: {
              l1UpdatedVsChromeUpdated: mkM(0.1), initialL1VsChromeInitial: mkM(0.1), coldTargetVsChromeUpdated: mkM(0.1),
              irVsOldUpdateVsColdTarget: { deltaGt4Pixels: 0, maxDelta: 0, diffAnyPixels: 0, pass: true },
            },
            dpr2: {
              l1UpdatedVsChromeUpdated: mkM(0.1), initialL1VsChromeInitial: mkM(0.1), coldTargetVsChromeUpdated: mkM(0.1),
              irVsOldUpdateVsColdTarget: { deltaGt4Pixels: 0, maxDelta: 0, diffAnyPixels: 0, pass: true },
            },
          },
        }],
      },
    };
    result.perDpr.dpr2.l1MeasureTextBurst = result.perDpr.dpr1.l1MeasureTextBurst;

    applyStagedResultsToReportDir({ stagingDir, result, reportDir });
    assert.ok(!fs.existsSync(path.join(reportDir, 'stale-old-name.png')));
    assert.ok(fs.existsSync(path.join(reportDir, 'dpr1-a-l1-updated.png')));
    assert.deepEqual(result.perDpr.dpr1.scenarioImageFiles.a.l1Updated.path, 'dpr1-a-l1-updated.png');

    const diskJsonText = fs.readFileSync(path.join(reportDir, 'text-pixel-gate-results.json'), 'utf8');
    const diskMd = fs.readFileSync(path.join(reportDir, 'TEXT-PIXEL-GATE-REPORT.md'), 'utf8');
    assert.equal(diskMd, renderMarkdownReport(JSON.parse(diskJsonText)).replace(/\r\n?/g, '\n'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('P1-2 summarizeSlotAdmission only counts tier=1 && needsLayout=false slots as pure L1', () => {
  const ok = summarizeSlotAdmission({
    slots: [
      { tier: 1, needsLayout: false, reason: 'ok' },
      { tier: 1, needsLayout: false, reason: 'same-value' },
    ],
  });
  assert.equal(ok.allPureL1Admitted, true);
  assert.deepEqual(ok.tierCounts, { tier1: 2, tier2: 0, tier3: 0 });
  assert.equal(ok.needsLayoutCount, 0);

  const bad = summarizeSlotAdmission({
    slots: [
      { tier: 1, needsLayout: false, reason: 'ok' },
      { tier: 2, needsLayout: true, reason: 'advance-missing' },
    ],
  });
  assert.equal(bad.allPureL1Admitted, false);
  assert.equal(bad.pureL1AdmissionPass, false);
  assert.equal(bad.pureL1AdmittedCount, 1);
  assert.deepEqual(bad.tierCounts, { tier1: 1, tier2: 1, tier3: 0 });
  assert.equal(bad.needsLayoutCount, 1);

  assert.equal(summarizeSlotAdmission({ slots: [] }).allPureL1Admitted, false);
  const viaResults = summarizeSlotAdmission({
    results: [
      { tier: 1, needsLayout: false, reason: 'ok' },
      { tier: 1, needsLayout: false, reason: 'same-value' },
    ],
  });
  assert.equal(viaResults.allPureL1Admitted, true, 'must also accept updateL1SlotsTo return shape with .results');
  assert.equal(viaResults.pureL1AdmittedCount, 2);
});

test('P1-2 real L1TextSlotPacker returns tier=2 / needsLayout=true for non-whitelist middle dot and tier=1 for scene 2 replacement', async () => {
  const { createTextSlotPacker } = await import('../../src/text-pack/l1-text-slot.mjs');
  const { GlyphAtlasTable } = await import('../../src/text-pack/glyph-atlas-index.mjs');
  const sampleChars = [...new Set('经典卡组 ·圣水消耗回复Elixir 1234567890:')];
  const table = new GlyphAtlasTable({ capacity: 512, atlasWidth: 256, atlasHeight: 256 });
  for (const ch of sampleChars) {
    table.register({ fontKeyId: 1, codePoint: ch.codePointAt(0), sizeBucketPx: 0, u0: 0, v0: 0, spanU: 0.05, spanV: 0.05, widthPx: 16, heightPx: 16, bearingX: 0, bearingY: -12, advance: 16, texWidth: 256, texHeight: 256 });
  }
  table.registerAdvances(1, new Map(sampleChars.map((ch) => [ch.codePointAt(0), 16])));
  const p = createTextSlotPacker({ slotByteOffsetInPool: 0, target: new Float32Array(64 * 32), glyphProvider: table, fontKeyId: 1, fontSizePx: 24, align: 'left', x: 40, baselineY: 146, fixedWidthPx: 560 });
  const dotRes = p.update('经典卡组 · 圣水回复');
  assert.equal(dotRes.tier, 2);
  assert.equal(dotRes.needsLayout, true);
  const pureRes = p.update('经典卡组 圣水回复');
  assert.equal(pureRes.tier, 1);
  assert.equal(pureRes.needsLayout, false);
  assert.equal(pureRes.reason, 'ok');
});
