import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';
import { runL4Probe } from '../../tools/m3/l4-probe.mjs';
import {
  buildAcceptanceSheet,
  checkProbeLogCoverage,
  parseCheckL4Args,
  validateAcceptanceSheet,
} from '../../tools/m3/check-l4.mjs';
import { buildL4DeviceMatrix } from '../../tools/m3/device-matrix.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
}

test('CLI 参数解析：子命令/逗号多值/等号形态；未知 flag 与重复 flag fail-closed(exitCode=2)', () => {
  const a = parseCheckL4Args(['template', '--devices', 'Pixel,iPhone', '--sdk=3.4.9', '--out', 'sheet.json']);
  assert.equal(a.command, 'template');
  assert.deepEqual(a.devices, ['Pixel', 'iPhone']);
  assert.deepEqual(a.sdkVersions, ['3.4.9']);
  assert.equal(a.out, 'sheet.json');

  const b = parseCheckL4Args(['validate', 'sheet.json', '--probe-log', 'probe.log']);
  assert.equal(b.command, 'validate');
  assert.equal(b.file, 'sheet.json');
  assert.equal(b.probeLog, 'probe.log');

  assert.throws(() => parseCheckL4Args(['template', '--nope', 'x']), (e) => e.exitCode === 2);
  assert.throws(() => parseCheckL4Args(['template', '--sdk', 'a', '--sdk', 'b']), (e) => e.exitCode === 2);
  assert.throws(() => parseCheckL4Args(['template', '--sdk']), (e) => e.exitCode === 2);
  assert.throws(() => parseCheckL4Args(['template', 'template']), (e) => e.exitCode === 2);
});

test('验收表校验与探针日志交叉核对：已验格缺对应节 ok 行必红', () => {
  const wx = createWxEnv({ systemInfo: { windowWidth: 390, windowHeight: 844 } }).wx;
  const probe = runL4Probe(wx, { log: null });
  const sheet = buildL4DeviceMatrix({ devices: ['Pixel'], wechatVersions: ['8.0.28'], sdkVersions: ['3.4.9'] });
  sheet.cells[0].status = 'verified';
  sheet.cells[0].verdict = 'pass';
  sheet.cells[0].evidence = 'probe log attached';
  sheet.summary.verified = 1;
  sheet.summary.pending = 6;

  // 有对应节 ok 行（system）→ 覆盖通过。
  assert.equal(checkProbeLogCoverage(sheet, probe.lines).ok, true);
  assert.deepEqual(validateAcceptanceSheet(sheet, probe.lines).ok, true);

  // 无日志交叉核对（logLines=null）只做结构校验。
  assert.equal(validateAcceptanceSheet(sheet, null).ok, true);

  // 拿掉 system 行 → 该格必红（fail-closed）。
  const trimmed = probe.lines.filter((l) => !l.includes('probe=system'));
  const bad = validateAcceptanceSheet(sheet, trimmed);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /EV-SYS-01/.test(e)));
});

test('CLI template 端到端：落盘验收表全 pending', () => {
  withTempDir('m296-check-template-', (dir) => {
    const outFile = path.join(dir, 'l4-sheet.json');
    const res = spawnSync(process.execPath, [
      path.join(AUDIT_DIR, 'tools', 'm3', 'check-l4.mjs'),
      'template', '--devices', 'Pixel,iPhone', '--wechat', '8.0.28', '--sdk', '3.4.9,3.8.0',
      '--out', outFile,
    ], { cwd: AUDIT_DIR, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const sheet = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(sheet.schemaVersion, 'wx-m3-l4-device-matrix/1');
    assert.equal(sheet.summary.cells, 28);
    assert.ok(sheet.cells.every((c) => c.status === 'unverified' && c.verdict === 'pending'));
    assert.match(res.stdout, /pending=28/);

    // stdout 形态（无 --out）同样给出合法 JSON。
    const res2 = spawnSync(process.execPath, [
      path.join(AUDIT_DIR, 'tools', 'm3', 'check-l4.mjs'),
      'template', '--devices', 'Pixel',
    ], { cwd: AUDIT_DIR, encoding: 'utf8' });
    assert.equal(res2.status, 0, res2.stderr);
    const sheet2 = JSON.parse(res2.stdout);
    assert.equal(sheet2.summary.cells, 7);
  });
});

test('CLI validate 对 JSON null/非对象验收表 fail-closed：exit 1 + INVALID（P1-2）', () => {
  withTempDir('m296-check-null-', (dir) => {
    for (const [name, content] of [
      ['null.json', 'null\n'],
      ['false.json', 'false\n'],
      ['zero.json', '0\n'],
      ['empty-str.json', '""\n'],
    ]) {
      const f = path.join(dir, name);
      fs.writeFileSync(f, content, 'utf8');
      const res = spawnSync(process.execPath, [
        path.join(AUDIT_DIR, 'tools', 'm3', 'check-l4.mjs'), 'validate', f,
      ], { cwd: AUDIT_DIR, encoding: 'utf8' });
      assert.equal(res.status, 1, `${name}: expected exit 1, got ${res.status} (stdout=${res.stdout} stderr=${res.stderr})`);
      assert.match(res.stderr, /INVALID/);
    }
  });
});

test('CLI validate cells:[null] fail-closed：exit 1 + INVALID 且无 Node 栈（R3 P2-1）', () => {
  withTempDir('m296-check-nullcell-', (dir) => {
    const sheet = buildAcceptanceSheet({ devices: ['Pixel'] });
    sheet.cells = [null];
    sheet.summary.cells = 1;
    sheet.summary.pending = 1;
    const f = path.join(dir, 'nullcell.json');
    fs.writeFileSync(f, JSON.stringify(sheet), 'utf8');
    const res = spawnSync(process.execPath, [
      path.join(AUDIT_DIR, 'tools', 'm3', 'check-l4.mjs'), 'validate', f,
    ], { cwd: AUDIT_DIR, encoding: 'utf8' });
    assert.equal(res.status, 1, `${res.status} stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stderr, /INVALID: cells\[0\] must be an object/);
    assert.doesNotMatch(res.stderr, /TypeError|at .*\(.*:\d+:\d+\)/);
  });

  // 函数级：validateAcceptanceSheet / checkProbeLogCoverage 对非对象格不抛错。
  assert.doesNotThrow(() => validateAcceptanceSheet({ cells: [null] }, null));
  assert.equal(validateAcceptanceSheet({ cells: [null] }, null).ok, false);
  assert.doesNotThrow(() => checkProbeLogCoverage({ cells: [null, 42, 'x'] }, []));
  assert.equal(checkProbeLogCoverage({ cells: [null] }, []).ok, true);
});

test('CLI template 多余位置参数/--probe-log 与重复维度：参数错 exit 2（P2-3）', () => {
  const cli = path.join(AUDIT_DIR, 'tools', 'm3', 'check-l4.mjs');
  const extra = spawnSync(process.execPath, [cli, 'template', 'sheet.json'], { cwd: AUDIT_DIR, encoding: 'utf8' });
  assert.equal(extra.status, 2, extra.stderr);
  assert.match(extra.stderr, /参数错误/);

  const withLog = spawnSync(process.execPath, [cli, 'template', '--probe-log', 'x.log'], { cwd: AUDIT_DIR, encoding: 'utf8' });
  assert.equal(withLog.status, 2, withLog.stderr);
  assert.match(withLog.stderr, /参数错误/);

  const dup = spawnSync(process.execPath, [cli, 'template', '--devices', 'a,a'], { cwd: AUDIT_DIR, encoding: 'utf8' });
  assert.equal(dup.status, 2, dup.stderr);
  assert.match(dup.stderr, /参数错误/);
  assert.doesNotMatch(dup.stderr, /at .*\(.*:\d+:\d+\)/);
});

test('CLI validate 端到端：合法表 exit 0、坏表 exit 1、缺子命令 exit 2', () => {
  withTempDir('m296-check-validate-', (dir) => {
    const good = path.join(dir, 'good.json');
    fs.writeFileSync(good, JSON.stringify(buildAcceptanceSheet({ devices: ['Pixel'] })), 'utf8');
    const ok = spawnSync(process.execPath, [
      path.join(AUDIT_DIR, 'tools', 'm3', 'check-l4.mjs'), 'validate', good,
    ], { cwd: AUDIT_DIR, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /valid/);

    const badFile = path.join(dir, 'bad.json');
    const badSheet = buildAcceptanceSheet({ devices: ['Pixel'] });
    badSheet.cells[0].status = 'verified';
    badSheet.cells[0].verdict = 'pass';
    fs.writeFileSync(badFile, JSON.stringify(badSheet), 'utf8');
    const bad = spawnSync(process.execPath, [
      path.join(AUDIT_DIR, 'tools', 'm3', 'check-l4.mjs'), 'validate', badFile,
    ], { cwd: AUDIT_DIR, encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /INVALID/);

    const noCmd = spawnSync(process.execPath, [
      path.join(AUDIT_DIR, 'tools', 'm3', 'check-l4.mjs'),
    ], { cwd: AUDIT_DIR, encoding: 'utf8' });
    assert.equal(noCmd.status, 2);

    // 带探针日志交叉核对：探针日志文件覆盖已验格 → exit 0；日志缺行 → exit 1。
    const wx = createWxEnv({ systemInfo: { windowWidth: 390, windowHeight: 844 } }).wx;
    const probe = runL4Probe(wx, { log: null });
    const logFile = path.join(dir, 'probe.log');
    fs.writeFileSync(logFile, `${probe.lines.join('\n')}\n`, 'utf8');
    const cov = spawnSync(process.execPath, [
      path.join(AUDIT_DIR, 'tools', 'm3', 'check-l4.mjs'), 'validate', badFile, '--probe-log', logFile,
    ], { cwd: AUDIT_DIR, encoding: 'utf8' });
    // badSheet 的 verified 格无 evidence 结构字段由 validateL4DeviceMatrix 先拦：
    // 这里 evidence 已是 string('probe log attached')… 实际 badSheet 未设 evidence，
    // 故结构校验先红（exit 1）；设 evidence 后应只剩覆盖校验决定结果。
    assert.equal(cov.status, 1);
    badSheet.cells[0].evidence = 'see probe.log';
    badSheet.summary.verified = 1;
    badSheet.summary.pending = 6;
    fs.writeFileSync(badFile, JSON.stringify(badSheet), 'utf8');
    const cov2 = spawnSync(process.execPath, [
      path.join(AUDIT_DIR, 'tools', 'm3', 'check-l4.mjs'), 'validate', badFile, '--probe-log', logFile,
    ], { cwd: AUDIT_DIR, encoding: 'utf8' });
    assert.equal(cov2.status, 0, cov2.stderr);
  });
});
