import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as runMountir from '../../tools/mountir/run-mountir.mjs';
import { buildMarkdownReport } from '../../tools/mountir/render-report.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('M173: run-mountir parseArgs rejects missing/non-numeric/zero numeric values (NaN would hang the slot wait forever)', () => {
  assert.equal(typeof runMountir.parseArgs, 'function', 'parseArgs is exported for adversarial tests');
  const { parseArgs } = runMountir;
  assert.throws(() => parseArgs(['--lock-max-wait-ms', 'abc']), /--lock-max-wait-ms requires a non-negative integer/);
  assert.throws(() => parseArgs(['--lock-max-wait-ms']), /--lock-max-wait-ms requires a value/);
  assert.throws(() => parseArgs(['--lock-max-wait-ms', '--chrome', 'x']), /--lock-max-wait-ms requires a value/);
  assert.throws(() => parseArgs(['--lock-poll-ms', '0']), /--lock-poll-ms requires a positive integer/);
  assert.throws(() => parseArgs(['--lock-poll-ms', '-5']), /--lock-poll-ms requires a positive integer/);
  assert.throws(() => parseArgs(['--out-dir']), /--out-dir requires a value/);
  assert.throws(() => parseArgs(['--chrome']), /--chrome requires a value/);
  const ok = parseArgs(['--lock-poll-ms', '250', '--lock-max-wait-ms', '1000']);
  assert.equal(ok.lockPollMs, 250);
  assert.equal(ok.lockMaxWaitMs, 1000);
});

test('M173: --post-process-only argument parsing requires both the raw JSON path and --out-dir', () => {
  assert.equal(typeof runMountir.parsePostProcessArgs, 'function', 'parsePostProcessArgs is exported for adversarial tests');
  const { parsePostProcessArgs } = runMountir;
  assert.throws(() => parsePostProcessArgs(['--post-process-only']), /requires the results JSON path/);
  assert.throws(() => parsePostProcessArgs(['--post-process-only', 'raw.json']), /requires --out-dir/);
  assert.throws(() => parsePostProcessArgs(['--post-process-only', 'raw.json', '--out-dir']), /--out-dir requires a value/);
  const ok = parsePostProcessArgs(['--post-process-only', 'raw.json', '--out-dir', 'some-out']);
  assert.equal(ok.rawPath, path.resolve('raw.json'));
  assert.equal(ok.outDir, path.resolve('some-out'));
});

test('M173: buildMarkdownReport window claims follow the results data (committed local run renders local; synthetic remote clone renders Tencent remote; local run must not claim Tencent remote)', () => {
  const committed = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'mountir', 'mountir-results.json'), 'utf8'));
  // The refreshed committed results were recorded on the local Windows host with the local
  // slot lock scope; the window claim must follow those committed provenance fields.
  assert.equal(committed.environment.platform, 'win32', 'committed results were recorded on local Windows');
  assert.equal(String(committed.slot.lockScope).includes('local'), true, 'committed results used the local slot lock scope');
  const committedMd = buildMarkdownReport(structuredClone(committed));
  assert.ok(committedMd.includes('本地非独占参考窗'), 'committed local results render the local window claim');
  assert.equal(committedMd.includes('腾讯云'), false, 'committed local results must not claim a Tencent remote window');
  const onDiskMd = fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'mountir', 'MOUNTIR-PROTOTYPE-REPORT.md'), 'utf8').replace(/\r\n?/g, '\n');
  assert.equal(committedMd, onDiskMd, 'committed results render LF-normalized byte-identical to the on-disk report (content and line order unchanged)');

  // Synthetic Tencent Linux provenance clone: the renderer must switch to the remote claim from data.
  const remote = structuredClone(committed);
  remote.windowDeclaration = '腾讯云 Linux（audit-tencent，Ubuntu 24.04）非独占参考窗实测；非正式达标窗。';
  remote.slot = { ...remote.slot, lockScope: 'remote-audit-tencent-browser-lock' };
  remote.environment = { ...remote.environment, platform: 'linux', remoteLinux: true };
  const remoteMd = buildMarkdownReport(remote);
  assert.ok(remoteMd.includes('腾讯云 Linux'), 'synthetic remote provenance renders the remote window claim');
  assert.ok(remoteMd.includes('远端临时进程互斥锁'), 'synthetic remote provenance renders the remote mutex isolation line');
  assert.equal(remoteMd.includes('本地非独占参考窗'), false, 'remote provenance must not be labelled as a local window');

  const local = structuredClone(committed);
  local.windowDeclaration = '本地 Windows 非独占参考窗实测（本机 .team/slots 槽位）；非正式达标窗。';
  local.slot = { ...local.slot, lockScope: 'local-windows-.team/slots' };
  local.environment = { ...local.environment, platform: 'win32' };
  const localMd = buildMarkdownReport(local);
  assert.equal(localMd.includes('腾讯云'), false, 'local-windows results must not claim a Tencent Linux window');
  assert.equal(localMd.includes('远端临时进程互斥锁'), false, 'local slot lock must not be described as a remote mutex');
  assert.ok(localMd.includes('本地非独占参考窗'), 'local results render a local window claim');
});

test('M173: buildMarkdownReport refuses malformed results with a named missing-section error', () => {
  assert.throws(() => buildMarkdownReport(null), /missing required section/);
  assert.throws(() => buildMarkdownReport({}), /missing required section\(s\): dprEvidence/);
  assert.throws(() => buildMarkdownReport({ dprEvidence: {} }), /missing required section/);
});

test('M173-R1 P2-2: buildMarkdownReport names deep missing paths instead of leaking a bare TypeError', () => {
  const committed = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'mountir', 'mountir-results.json'), 'utf8'));
  const cases = [
    ['all ten top-level sections present but empty', (r) => {
      for (const section of ['dprEvidence', 'hudBurst', 'scroll', 'realAir1', 'coldMountRepeats', 'kernelStepTeeth', 'slot', 'environment', 'versions', 'cleanup']) r[section] = {};
    }, /missing required (?:section|subpath)/],
    ['dprEvidence.1 missing', (r) => { delete r.dprEvidence['1']; }, /dprEvidence\.1/],
    ['dprEvidence.2 missing', (r) => { delete r.dprEvidence['2']; }, /dprEvidence\.2/],
    ['dprEvidence.1.coldMount missing', (r) => { delete r.dprEvidence['1'].coldMount; }, /dprEvidence\.1\.coldMount/],
    ['dprEvidence.2.coldMount missing', (r) => { delete r.dprEvidence['2'].coldMount; }, /dprEvidence\.2\.coldMount/],
    ['hudBurst.1 missing', (r) => { delete r.hudBurst['1']; }, /hudBurst\.1/],
    ['scroll.2 missing', (r) => { delete r.scroll['2']; }, /scroll\.2/],
    ['realAir1.1.clashRoyaleAir1 missing', (r) => { delete r.realAir1['1'].clashRoyaleAir1; }, /realAir1\.1\.clashRoyaleAir1/],
    ['realAir1.2.m0aCompiledAir1 missing', (r) => { delete r.realAir1['1'].m0aCompiledAir1; }, /realAir1\.1\.m0aCompiledAir1/],
    ['coldMountRepeats.1 missing', (r) => { delete r.coldMountRepeats['1']; }, /coldMountRepeats\.1/],
    ['cleanup.slotRelease missing (committed local results still require it)', (r) => { delete r.cleanup.slotRelease; }, /cleanup\.slotRelease/],
  ];
  for (const [label, mutate, pattern] of cases) {
    const results = structuredClone(committed);
    mutate(results);
    let thrown = null;
    try {
      buildMarkdownReport(results);
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof Error, `${label}: buildMarkdownReport must throw`);
    assert.ok(!(thrown instanceof TypeError), `${label}: must not leak a bare TypeError (got: ${thrown.message})`);
    assert.match(thrown.message, pattern, `${label}: error must name the missing path`);
  }
});
