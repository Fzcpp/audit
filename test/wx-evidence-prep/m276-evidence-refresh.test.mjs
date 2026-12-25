import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  buildEvidenceChecklist,
  buildEvidenceGapChecklist,
  normalizeRealCollectionStaticGate,
  summarizeEvidenceGaps,
} from '../../tools/wx-evidence-prep/evidence-report.mjs';
import {
  parseCheckWxEvidenceArgs,
  runRealCollectionStaticGate,
} from '../../tools/wx-evidence-prep/check-wx-evidence.mjs';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

test('M276 证据缺口口径已刷新：12 项 L4=7/L3=3/covered=2，EV-JSVM-01 恒 pending（L4 层不可标 covered）', () => {
  const gaps = buildEvidenceGapChecklist();
  assert.equal(gaps.length, 12);
  const summary = summarizeEvidenceGaps(gaps);
  assert.equal(summary.realDevicePendingCount, 7, JSON.stringify(summary));
  assert.equal(summary.simulatorPendingCount, 3);
  assert.equal(summary.coveredCount, 2);
  assert.deepEqual([...summary.covered].sort(), ['EV-H5-01', 'EV-PKG-01']);
  const jsvm = gaps.find((g) => g.id === 'EV-JSVM-01');
  assert.equal(jsvm.layer, 'L4-real-device-only');
  assert.equal(jsvm.status, 'pending-real-device-verify');
  assert.deepEqual(jsvm.pendingLayers, ['L4-real-device']);
  for (const g of gaps) {
    assert.ok(Array.isArray(g.pendingLayers) && g.pendingLayers.length > 0, `${g.id} 必须显式列出仍需实测层`);
  }
});

test('M276 normalizeRealCollectionStaticGate：未提供记 not-provided 不伪造字节；提供时恒标 L1-static-bytes 且不冒充 L3/L4', () => {
  const none = normalizeRealCollectionStaticGate(null);
  assert.equal(none.status, 'not-provided');
  assert.equal(none.evidenceLayer, 'L1-static-bytes');
  assert.equal(none.mainBytes, null);
  assert.equal(none.totalBytes, null);
  assert.equal(none.pass, null);
  assert.deepEqual(none.subpackages, []);
  assert.equal(none.realDeviceVerified, false);
  assert.equal(none.simulatorVerified, false);

  const measured = normalizeRealCollectionStaticGate({
    status: 'measured',
    source: 'minigame-1 fixture',
    measuredAt: '2026-12-25T00:00:00.000Z',
    mainBytes: 1771423,
    totalBytes: 3773660,
    pass: true,
    evidenceLayer: 'L4-real-device',
    realDeviceVerified: true,
    simulatorVerified: true,
    subpackages: [
      { root: 'games/boxhead', name: 'boxhead', bytes: 369258, pass: true },
      { root: 'games/sheep-sheep', name: 'sheep-sheep', bytes: 59084, pass: true },
    ],
  });
  assert.equal(measured.evidenceLayer, 'L1-static-bytes', '真合集静态门只能标 L1-static-bytes，不得按输入冒称 L4');
  assert.equal(measured.realDeviceVerified, false);
  assert.equal(measured.simulatorVerified, false);
  assert.equal(measured.mainBytes, 1771423);
  assert.equal(measured.totalBytes, 3773660);
  assert.equal(measured.subpackagePassCount, 2);
  assert.equal(measured.subpackageFailCount, 0);
});

test('M276 normalizeRealCollectionStaticGate 默认 note 按 source 目录名生成，不再硬编码 minigame-1', () => {
  const custom = normalizeRealCollectionStaticGate({
    status: 'measured',
    source: 'other-collection（wx-manifest-attributed，按 game.json subpackages 归属）',
    mainBytes: 10,
    totalBytes: 20,
    pass: true,
    subpackages: [],
  });
  assert.match(custom.note, /other-collection/);
  assert.doesNotMatch(custom.note, /minigame-1/);
  const noSource = normalizeRealCollectionStaticGate({
    status: 'measured',
    mainBytes: 10,
    totalBytes: 20,
    pass: true,
    subpackages: [],
  });
  assert.match(noSource.note, /未记录来源/);
  assert.doesNotMatch(noSource.note, /minigame-1/);
});

test('M276 CLI --real-collection-dir 真实跑静态门（临时真包夹具），缺目录 fail-closed，重复 flag 拒绝', () => {
  assert.deepEqual(
    parseCheckWxEvidenceArgs(['--real-collection-dir', 'C:/x/minigame-1']),
    { out: null, gamesRoot: null, realCollectionDir: 'C:/x/minigame-1', help: false },
  );
  assert.throws(
    () => parseCheckWxEvidenceArgs(['--real-collection-dir=a', '--real-collection-dir=b']),
    /重复/,
  );
  assert.throws(() => runRealCollectionStaticGate(path.join(os.tmpdir(), 'm276-no-such-collection-dir-xyz')));

  withTempDir('m276-real-collection-', (dir) => {
    const pkg = path.join(dir, 'minigame-1');
    writeFile(path.join(pkg, 'game.json'), JSON.stringify({
      subpackages: [
        { root: 'games/boxhead', name: 'boxhead' },
        { root: 'games/sheep-sheep', name: 'sheep-sheep' },
      ],
    }));
    writeFile(path.join(pkg, 'game.js'), Buffer.alloc(1024, 0x61));
    writeFile(path.join(pkg, 'games', 'boxhead', 'game.js'), Buffer.alloc(2048, 0x62));
    writeFile(path.join(pkg, 'games', 'sheep-sheep', 'game.js'), Buffer.alloc(4096, 0x63));

    const gate = runRealCollectionStaticGate(pkg);
    assert.equal(gate.status, 'measured');
    assert.match(gate.source, /minigame-1/);
    assert.equal(gate.pass, true);
    assert.equal(gate.subpackages.length, 2);
    assert.equal(gate.subpackages.find((s) => s.name === 'boxhead').bytes, 2048);
    assert.equal(gate.subpackages.find((s) => s.name === 'sheep-sheep').bytes, 4096);

    const normalized = normalizeRealCollectionStaticGate(gate);
    assert.equal(normalized.evidenceLayer, 'L1-static-bytes');
    assert.equal(normalized.realDeviceVerified, false);
    assert.equal(normalized.simulatorVerified, false);
    assert.equal(normalized.subpackagePassCount, 2);
    assert.ok(normalized.mainBytes > 0 && normalized.totalBytes > normalized.mainBytes);
  });
});

test('M276 runRealCollectionStaticGate 对存在但缺 game.json/app.json 的目录 fail-closed（空目录/仅 hello.txt 不得记 measured）', () => {
  withTempDir('m276-missing-manifest-empty-', (dir) => {
    const emptyDir = path.join(dir, 'empty-coll');
    fs.mkdirSync(emptyDir, { recursive: true });
    assert.throws(() => runRealCollectionStaticGate(emptyDir), /真合集静态门/);
    assert.throws(() => runRealCollectionStaticGate(emptyDir), /artifactKind/);
  });
  withTempDir('m276-missing-manifest-hello-', (dir) => {
    const helloDir = path.join(dir, 'hello-coll');
    writeFile(path.join(helloDir, 'hello.txt'), 'hi');
    assert.throws(() => runRealCollectionStaticGate(helloDir), /真合集静态门/);
  });
});

test('M276 buildEvidenceChecklist 落盘形态含 realCollectionStaticGate 且 MD 分开标注 Web 试算与真合集静态门', () => {
  const enumeration = {
    scannedFileCount: 0, scannedFiles: [], missingRoots: [], apiCount: 0,
    callSiteCount: 0, dynamicAccessSites: [], dynamicAccessSiteCount: 0,
    apis: [], stubDefinitions: [], stubAssignmentCount: 0, stubbedApiNames: [],
  };
  const completeness = {
    missingCount: 0, missing: [], stubbedApis: [], guardedRefApis: [],
    mockOnlyApis: [], unstubbedApis: [], dynamicAccessApis: [],
    hasAnyStubAssignment: false, note: 'fixture',
  };
  const report = buildEvidenceChecklist({
    enumeration,
    completeness,
    capsuleAudits: [],
    gamesRootLabel: 'games',
    gamesRootSource: 'fixture',
    packageGateTrial: {
      evidenceLayer: 'L1-static-web-site-trial',
      summary: { requested: 9, measured: 9, pass: 9, fail: 0, failingGameIds: [], pendingGameIds: [] },
      games: [], extraToolPages: [],
    },
    realCollectionStaticGate: {
      status: 'measured',
      source: 'minigame-1 fixture',
      measuredAt: '2026-12-25T00:00:00.000Z',
      mainBytes: 1771423,
      totalBytes: 3773660,
      pass: true,
      subpackages: [{ root: 'games/boxhead', name: 'boxhead', bytes: 369258, pass: true }],
    },
    generatedAt: '2026-12-25T00:00:00.000Z',
  });

  assert.equal(report.schemaVersion, 'wx-evidence-prep/2');
  assert.equal(report.updatedBy, 'M276');
  assert.equal(report.gapSummary.realDevicePendingCount, 7);
  assert.equal(report.realCollectionStaticGate.evidenceLayer, 'L1-static-bytes');
  assert.equal(report.realCollectionStaticGate.mainBytes, 1771423);
  assert.equal(report.realCollectionStaticGate.totalBytes, 3773660);
  assert.equal(report.packageGateTrial.evidenceLayer, 'L1-static-web-site-trial');
  assert.equal(report.realDeviceVerified, false);
  assert.equal(report.simulatorVerified, false);
});

test('M276 CLI 端到端（临时 out）：未指定真合集时 realCollectionStaticGate=not-provided 且 gaps 口径为 L4=7', () => {
  const auditRoot = path.resolve(path.dirname(fileURLToPath(new URL('../../tools/wx-evidence-prep/check-wx-evidence.mjs', import.meta.url))), '../..');
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm276-ev-cli-'));
  try {
    const res = spawnSync(
      process.execPath,
      [path.join(auditRoot, 'tools', 'wx-evidence-prep', 'check-wx-evidence.mjs'), '--out', outDir],
      { cwd: auditRoot, encoding: 'utf8' },
    );
    assert.equal(res.status, 0, `stderr=${res.stderr}`);
    assert.match(res.stdout, /realCollectionStaticGate: not-provided/);
    const report = JSON.parse(fs.readFileSync(path.join(outDir, 'wx-evidence-checklist.json'), 'utf8'));
    assert.equal(report.schemaVersion, 'wx-evidence-prep/2');
    assert.equal(report.gapSummary.realDevicePendingCount, 7);
    assert.equal(report.gapSummary.simulatorPendingCount, 3);
    assert.equal(report.gapSummary.coveredCount, 2);
    assert.equal(report.realCollectionStaticGate.status, 'not-provided');
    assert.equal(report.realCollectionStaticGate.mainBytes, null);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
