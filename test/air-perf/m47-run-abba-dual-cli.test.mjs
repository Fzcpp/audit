import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ABBA_DUAL_CLI_EXIT,
  ABBA_DUAL_RESULT_SCHEMA,
  AbbaDualCliArgumentError,
  isReportsPath,
  resolveAbbaDualOutPath,
  parseAbbaDualArgs,
  formatAbbaDualUsage,
  main,
} from '../../tools/air-perf/run-abba-dual.mjs';
import { ABBA_MIN_PAIRS } from '../../tools/air-perf/abba-runner.mjs';

// No browser is launched anywhere in this file: execution goes through an
// injected runSampleFn fake; plan-only mode (the default) never imports the
// sample runner at all.

function makeIo() {
  const out = [];
  const err = [];
  return {
    deps: { stdout: (line) => out.push(String(line)), stderr: (line) => err.push(String(line)) },
    out,
    err,
  };
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm47-cli-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

function writeArmOptions(dir, name, obj) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(obj), 'utf8');
  return file;
}

function passingSampleResult(options) {
  const isOrig = String(options.gameId || '').includes('orig');
  return {
    exitCode: 0,
    report: {
      schema: 'air-sample-runner/1',
      pass: true,
      windowValid: false,
      perfClaim: false,
      timings: {
        frameMs: isOrig ? 10 : 20,
        layoutMs: 2,
        planMs: null,
        buildMs: 3,
        glUploadMs: 0.5,
        drawMs: 4,
        backdropMs: isOrig ? null : 5,
        wallToSettled: 800,
      },
    },
  };
}

test('M47 parseAbbaDualArgs: defaults are plan-only orig/air with the formal minimum pairs', () => {
  const args = parseAbbaDualArgs([]);
  assert.equal(args.execute, false);
  assert.deepEqual([args.abbaA, args.abbaB], ['orig', 'air']);
  assert.equal(args.pairs, ABBA_MIN_PAIRS);
  assert.equal(args.windowValid, false);
  assert.equal(args.requireValidWindow, false);

  const custom = parseAbbaDualArgs(['--pairs', '20', '--seed', '42', '--abba-a', 'dom', '--abba-b', 'air1', '--window-valid']);
  assert.equal(custom.pairs, 20);
  assert.equal(custom.seed, 42);
  assert.equal(custom.windowValid, true);
});

test('M47 parseAbbaDualArgs: --execute requires both arm files; arm files require --execute; bounds fail closed', () => {
  assert.throws(() => parseAbbaDualArgs(['--execute']), AbbaDualCliArgumentError);
  assert.throws(() => parseAbbaDualArgs(['--execute', '--arm-a-options', 'a.json']), /both --arm-a-options/);
  assert.throws(() => parseAbbaDualArgs(['--execute', '--arm-b-options', 'b.json']), /both --arm-a-options/);
  assert.throws(() => parseAbbaDualArgs(['--arm-a-options', 'a.json']), /require --execute/);
  assert.throws(() => parseAbbaDualArgs(['--abba-a', 'same', '--abba-b', 'same']), /distinct arm labels/);
  assert.throws(() => parseAbbaDualArgs(['--pairs', '0']), /out of range/);
  assert.throws(() => parseAbbaDualArgs(['--pairs', '1.5']), /expects an integer/);
  assert.throws(() => parseAbbaDualArgs(['--pairs', 'abc']), /expects an integer/);
  assert.throws(() => parseAbbaDualArgs(['--seed', '-1']), /out of range/);
  assert.throws(() => parseAbbaDualArgs(['--seed', '4294967296']), /out of range/);
  assert.throws(() => parseAbbaDualArgs(['--pairs']), /requires a non-empty value/);
  assert.throws(() => parseAbbaDualArgs(['--pairs', '--seed', '1']), /requires a non-empty value/);
  assert.throws(() => parseAbbaDualArgs(['--nope']), /Unknown argument/);
  assert.throws(() => parseAbbaDualArgs(['--out', 'out/reports/x.json']), /reports/);
  assert.throws(() => parseAbbaDualArgs(['--out', 'out/REPORTS/x.json']), /reports/);
  assert.throws(() => parseAbbaDualArgs('nope'), /must be an array/);
  // Valid execute shape parses.
  const ok = parseAbbaDualArgs(['--execute', '--arm-a-options', 'a.json', '--arm-b-options', 'b.json']);
  assert.equal(ok.execute, true);
});

test('M47 resolveAbbaDualOutPath / isReportsPath: defaults under out/, reports segment refused case-insensitively', () => {
  const auditDir = path.join(os.tmpdir(), 'm47-audit-root');
  const def = resolveAbbaDualOutPath(null, Date.UTC(2027, 0, 2, 3, 4, 5), auditDir);
  assert.ok(def.startsWith(path.join(auditDir, 'out', 'air-perf', 'abba-dual')));
  assert.ok(def.endsWith('.json'));
  assert.equal(resolveAbbaDualOutPath(path.join(os.tmpdir(), 'o', 'result.json')), path.join(os.tmpdir(), 'o', 'result.json'));
  assert.equal(
    resolveAbbaDualOutPath(path.join(os.tmpdir(), 'o')),
    path.join(os.tmpdir(), 'o', 'abba-dual-result.json'),
  );
  assert.throws(() => resolveAbbaDualOutPath(path.join(os.tmpdir(), 'reports', 'x.json')), /reports/);
  assert.equal(isReportsPath(path.join('x', 'Reports', 'y.json')), true);
  assert.equal(isReportsPath(''), false);
  assert.match(formatAbbaDualUsage(), /plan-only/);
  assert.match(formatAbbaDualUsage(), /--execute/);
});

test('M47 CLI plan-only default: prints schedule, writes plan result, launches nothing', async (t) => {
  const dir = tmpDir(t);
  const outPath = path.join(dir, 'plan.json');
  const { deps, out, err } = makeIo();
  let sampled = 0;
  const code = await main(['--out', outPath], {
    ...deps,
    runSampleFn: async () => { sampled += 1; return passingSampleResult({}); },
  });
  assert.equal(code, ABBA_DUAL_CLI_EXIT.OK);
  assert.equal(sampled, 0, 'plan-only mode must not execute any arm');
  const result = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(result.schema, ABBA_DUAL_RESULT_SCHEMA);
  assert.equal(result.mode, 'plan-only');
  assert.equal(result.executed, false);
  assert.equal(result.valid, true);
  assert.equal(result.windowValid, false);
  assert.equal(result.comparison, null);
  assert.equal(result.plannedCount, ABBA_MIN_PAIRS * 4);
  assert.equal(result.schedule.valid, true);
  assert.deepEqual(result.schedule.runs.slice(0, 4).map((r) => r.arm), ['orig', 'air', 'air', 'orig']);
  assert.equal(result.runsOutDir, path.join(dir, 'runs'));
  assert.ok(result.reasons.some((r) => r.includes('plan-only')));
  assert.ok(out.some((l) => l.includes('plan-only')));
  assert.deepEqual(err, []);

  // --window-valid in plan mode records the claim but still executes nothing.
  const claimedPath = path.join(dir, 'plan-claimed.json');
  const io2 = makeIo();
  const code2 = await main(['--out', claimedPath, '--window-valid'], {
    ...io2.deps,
    runSampleFn: async () => { sampled += 1; return passingSampleResult({}); },
  });
  assert.equal(code2, ABBA_DUAL_CLI_EXIT.OK);
  assert.equal(sampled, 0);
  const claimed = JSON.parse(fs.readFileSync(claimedPath, 'utf8'));
  assert.equal(claimed.cleanWindowClaimed, true);
  assert.equal(claimed.windowValid, false);
  assert.equal(claimed.executed, false);

  // --require-valid-window fails a plan-only run (plan is never windowValid).
  const io3 = makeIo();
  const code3 = await main(['--out', path.join(dir, 'plan-req.json'), '--require-valid-window'], io3.deps);
  assert.equal(code3, ABBA_DUAL_CLI_EXIT.INVALID_RESULT);
});

test('M47 CLI plan-only below the formal minimum pairs refuses (exit 2, no write)', async (t) => {
  const dir = tmpDir(t);
  const outPath = path.join(dir, 'too-few.json');
  const { deps, err } = makeIo();
  const code = await main(['--pairs', '3', '--out', outPath], deps);
  assert.equal(code, ABBA_DUAL_CLI_EXIT.INVALID_ARGUMENTS);
  assert.equal(fs.existsSync(outPath), false);
  assert.ok(err.some((l) => l.includes('invalid ABBA plan')));
});

test('M47 CLI --execute with mocked runSample: both arms sampled per schedule, comparison reduced, windowValid needs the claim', async (t) => {
  const dir = tmpDir(t);
  const fileA = writeArmOptions(dir, 'orig.json', { gameId: 'orig-game', timeoutMs: 5000 });
  const fileB = writeArmOptions(dir, 'air.json', { gameId: 'air-game', timeoutMs: 5000 });
  const seen = [];
  const runSampleFn = async (options) => {
    seen.push({ ...options });
    return passingSampleResult(options);
  };

  // Without --window-valid: valid numbers, reference-only window.
  const outPath = path.join(dir, 'executed.json');
  const io = makeIo();
  const code = await main(
    ['--execute', '--arm-a-options', fileA, '--arm-b-options', fileB, '--out', outPath],
    { ...io.deps, runSampleFn, sleep: async () => {} },
  );
  assert.equal(code, ABBA_DUAL_CLI_EXIT.OK, io.err.join('\n'));
  assert.equal(seen.length, ABBA_MIN_PAIRS * 4);
  // Per-run paths derived under <out-dir>/runs/run-<NNNN>-<arm>/report.json.
  assert.ok(seen[0].reportPath.endsWith(path.join('runs', 'run-0000-orig', 'report.json')));
  assert.ok(seen[1].reportPath.endsWith(path.join('runs', 'run-0001-air', 'report.json')));
  assert.equal(new Set(seen.map((s) => s.reportPath)).size, seen.length, 'per-run paths must be unique');
  assert.equal(seen[0].gameId, 'orig-game');
  assert.equal(seen[1].gameId, 'air-game');

  const result = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(result.mode, 'executed');
  assert.equal(result.valid, true);
  assert.equal(result.windowValid, false);
  assert.equal(result.cleanWindowClaimed, false);
  assert.equal(result.executedCount, ABBA_MIN_PAIRS * 4);
  assert.equal(result.comparison.phases.frameMs.orig.p50, 10);
  assert.equal(result.comparison.phases.frameMs.air.p50, 20);
  assert.equal(result.comparison.phases.backdropMs.orig.n, 0);
  assert.equal(result.comparison.phases.backdropMs.orig.p50, null);
  assert.equal(result.comparison.phases.backdropMs.air.p50, 5);
  assert.equal(result.comparison.formalGate, false);
  assert.ok(io.out.some((l) => l.includes('valid=true')));

  // With --window-valid + --require-valid-window: exit 0 and windowValid true.
  const claimedPath = path.join(dir, 'executed-claimed.json');
  const io2 = makeIo();
  const code2 = await main(
    ['--execute', '--arm-a-options', fileA, '--arm-b-options', fileB, '--out', claimedPath, '--window-valid', '--require-valid-window'],
    { ...io2.deps, runSampleFn, sleep: async () => {} },
  );
  assert.equal(code2, ABBA_DUAL_CLI_EXIT.OK, io2.err.join('\n'));
  const claimed = JSON.parse(fs.readFileSync(claimedPath, 'utf8'));
  assert.equal(claimed.valid, true);
  assert.equal(claimed.windowValid, true);
  assert.equal(claimed.comparison.windowValid, true);

  // --require-valid-window without the claim: executed but exit 1.
  const io3 = makeIo();
  const code3 = await main(
    ['--execute', '--arm-a-options', fileA, '--arm-b-options', fileB, '--out', path.join(dir, 'executed-req.json'), '--require-valid-window'],
    { ...io3.deps, runSampleFn, sleep: async () => {} },
  );
  assert.equal(code3, ABBA_DUAL_CLI_EXIT.INVALID_RESULT);
});

test('M47 CLI --execute refuses bad arm-option files before any run (exit 2)', async (t) => {
  const dir = tmpDir(t);
  const good = writeArmOptions(dir, 'good.json', { gameId: 'g' });
  const badJson = path.join(dir, 'bad.json');
  fs.writeFileSync(badJson, '{not json', 'utf8');
  const arrayJson = path.join(dir, 'array.json');
  fs.writeFileSync(arrayJson, '[1,2]', 'utf8');
  const refusedKeys = writeArmOptions(dir, 'evil.json', { reportPath: '/tmp/evil.json' });

  let sampled = 0;
  const runSampleFn = async () => { sampled += 1; return passingSampleResult({}); };
  const attempt = async (extra, fileA, fileB) => {
    const io = makeIo();
    const code = await main(
      ['--execute', '--arm-a-options', fileA, '--arm-b-options', fileB, '--out', path.join(dir, `out-${sampled}-${extra}.json`)],
      { ...io.deps, runSampleFn, sleep: async () => {} },
    );
    return { code, errText: io.err.join('\n') };
  };

  assert.equal((await attempt('missing-json', path.join(dir, 'missing.json'), good)).code, ABBA_DUAL_CLI_EXIT.INVALID_ARGUMENTS);
  assert.equal((await attempt('bad-json', badJson, good)).code, ABBA_DUAL_CLI_EXIT.INVALID_ARGUMENTS);
  assert.equal((await attempt('array-json', arrayJson, good)).code, ABBA_DUAL_CLI_EXIT.INVALID_ARGUMENTS);
  const refused = await attempt('refused-keys', refusedKeys, good);
  assert.equal(refused.code, ABBA_DUAL_CLI_EXIT.INVALID_ARGUMENTS);
  assert.match(refused.errText, /reportPath/);
  assert.equal(sampled, 0, 'refused configurations must not execute any arm');
});

test('M47 CLI --execute: a failed sample aborts the comparison (exit 1, valid:false, comparison null)', async (t) => {
  const dir = tmpDir(t);
  const fileA = writeArmOptions(dir, 'a.json', { gameId: 'orig-game' });
  const fileB = writeArmOptions(dir, 'b.json', { gameId: 'air-game' });
  let calls = 0;
  const runSampleFn = async () => {
    calls += 1;
    if (calls === 5) {
      return {
        exitCode: 1,
        report: { schema: 'air-sample-runner/1', pass: false, timings: { frameMs: 1 }, reasons: ['sample not ready: boom'] },
      };
    }
    return passingSampleResult({});
  };
  const outPath = path.join(dir, 'aborted.json');
  const io = makeIo();
  const code = await main(
    ['--execute', '--arm-a-options', fileA, '--arm-b-options', fileB, '--out', outPath, '--window-valid'],
    { ...io.deps, runSampleFn, sleep: async () => {} },
  );
  assert.equal(code, ABBA_DUAL_CLI_EXIT.INVALID_RESULT);
  const result = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(result.valid, false);
  assert.equal(result.windowValid, false);
  assert.equal(result.comparison, null);
  assert.equal(result.executedCount, 4);
  assert.equal(calls, 5);
  assert.ok(result.reasons.some((r) => r.includes('run 4')));
});

test('M47 CLI argument refusals exit 2 without writes (unknown flag, reports out, --execute missing files, bad deps)', async (t) => {
  const dir = tmpDir(t);
  const outPath = path.join(dir, 'never.json');

  const io1 = makeIo();
  assert.equal(await main(['--bogus', '--out', outPath], io1.deps), ABBA_DUAL_CLI_EXIT.INVALID_ARGUMENTS);
  assert.equal(fs.existsSync(outPath), false);

  const io2 = makeIo();
  assert.equal(
    await main(['--execute', '--out', outPath], { ...io2.deps, runSampleFn: async () => passingSampleResult({}) }),
    ABBA_DUAL_CLI_EXIT.INVALID_ARGUMENTS,
  );
  assert.equal(fs.existsSync(outPath), false);

  const io3 = makeIo();
  assert.equal(await main(['--out', path.join(dir, 'reports', 'x.json')], io3.deps), ABBA_DUAL_CLI_EXIT.INVALID_ARGUMENTS);

  const io4 = makeIo();
  assert.equal(await main(['--help'], io4.deps), ABBA_DUAL_CLI_EXIT.OK);
  assert.ok(io4.out.some((l) => l.includes('Usage:')));

  // Non-function injected deps refuse instead of crashing.
  const io5 = makeIo();
  assert.equal(await main([], { ...io5.deps, runSampleFn: 'nope' }), ABBA_DUAL_CLI_EXIT.INVALID_ARGUMENTS);
  assert.equal(
    await main([], { stdout: 'nope', stderr: () => {} }),
    ABBA_DUAL_CLI_EXIT.INVALID_ARGUMENTS,
  );
});
