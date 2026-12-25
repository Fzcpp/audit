import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runOwnKernelSummary } from '../../tools/mountir/own-kernel-summary.mjs';
import { main, parseOwnKernelArgs } from '../../tools/mountir/run-own-kernel-check.mjs';

test('tools/mountir node-only own-kernel summary runs pure Node WebAssembly and passes all metrics', async () => {
  const summary = await runOwnKernelSummary({ baselineRoot: process.env.AUDIT_TYPORA_ROOT || '' });
  assert.equal(summary.mode, 'pure-node-webassembly');
  assert.equal(summary.browserLaunched, false);
  assert.equal(summary.pass, true);
  assert.equal(summary.l1FixedWidth.l1AcceptedCount, 600);
  assert.equal(summary.l1FixedWidth.jsUpdateDeltaDelta, 0);
  assert.equal(summary.l1FixedWidth.wasmAuditStepDelta, 0);
  assert.ok(summary.negativeControls.l1Disabled.jsUpdateDeltaDelta > 0);
  assert.ok(summary.negativeControls.l1Disabled.wasmAuditStepDelta > 0);
  assert.ok(summary.negativeControls.widthConstraintRemoved.jsUpdateDeltaDelta > 0);
  assert.ok(summary.negativeControls.widthConstraintRemoved.wasmAuditStepDelta > 0);
  assert.ok(summary.negativeControls.widthConstraintRemoved.wasmAuditStepDeltaOnlyDelta > 0);
  assert.equal(summary.negativeControls.widthConstraintRemoved.tier, 2);
  assert.equal(summary.negativeControls.widthConstraintRemoved.cleanFullOk, true);
  assert.ok(summary.negativeControls.widthConstraintRemoved.cleanFullMaxErrPx <= 0.05);
  assert.equal(summary.negativeControls.widthConstraintRestored.tier, 1);
  assert.equal(summary.negativeControls.widthConstraintRestored.jsUpdateDeltaDelta, 0);
  assert.ok(summary.l2NonFixedAndStructure.textWrapHeightAfterPx > summary.l2NonFixedAndStructure.textWrapHeightBeforePx);
  assert.equal(summary.random100StepSequence.steps, 100);
  assert.equal(summary.random100StepSequence.l1KernelCallMax, 0);
  assert.ok(summary.random100StepSequence.l2KernelCallMin > 0);
  assert.ok(summary.random100StepSequence.maxCleanFullErrPx <= 0.05);
  assert.equal(summary.disposeCleanup.sessionDisposed, true);
});

test('run-own-kernel-check CLI writes only to --out (never reports/) and stdout', async () => {
  const args = parseOwnKernelArgs(['--out', 'out/m78-cli', '--seed', '123', '--pretty']);
  assert.equal(args.seed, 123);

  // Refuses writing into committed reports/ directory
  const reportsTarget = path.resolve(new URL('../../reports/mountir/should-not-write.json', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  await assert.rejects(() => main(['--out', reportsTarget]), /refusing --out inside committed reports/);

  // Writes to a temp directory outside repo. Run the CLI as a subprocess so its
  // stdout is captured in isolation: monkey-patching process.stdout.write here also
  // captures the test runner's own diagnostic frames when a parallel test completes.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm78-own-kernel-cli-'));
  const cliPath = path.resolve(new URL('../../tools/mountir/run-own-kernel-check.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const captured = execFileSync(process.execPath, [cliPath, '--out', tmpDir, '--synthetic', '--seed', '99'], { encoding: 'utf8' });
  const parsedStdout = JSON.parse(captured);
  assert.equal(parsedStdout.pass, true);
  assert.equal(parsedStdout.random100StepSequence.seed, 99);
  const filePath = path.join(tmpDir, 'mountir-own-kernel-summary.json');
  assert.equal(fs.existsSync(filePath), true);
  const parsedFile = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(parsedFile.random100StepSequence.seed, 99);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
