import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  makeGoodReport,
  makeValidOuterMeta,
  makeValidMeasurementBundle,
  cloneBundle,
} from './helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const PRODUCE_CLI = path.join(AUDIT_DIR, 'tools', 'm1', 'produce-formal-gate-report.mjs');
const EVALUATE_CLI = path.join(AUDIT_DIR, 'tools', 'm1', 'evaluate-formal-gate-report.mjs');
const FIXED_GENERATED_AT = '2026-12-25T00:00:00.000Z';

function withTempDir(t, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-m1-producer-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return fn(dir);
}

function runProduce(args, options = {}) {
  return spawnSync(process.execPath, [PRODUCE_CLI, ...args], {
    cwd: options.cwd || AUDIT_DIR,
    encoding: 'utf8',
    input: options.input,
    timeout: 30000,
  });
}

function runEvaluate(args) {
  return spawnSync(process.execPath, [EVALUATE_CLI, ...args], {
    cwd: AUDIT_DIR,
    encoding: 'utf8',
    timeout: 30000,
  });
}

function writeInputs(dir, { outerMeta = makeValidOuterMeta(), bundle = makeValidMeasurementBundle() } = {}) {
  const outerPath = path.join(dir, 'outerMeta.json');
  const bundlePath = path.join(dir, 'bundle.json');
  fs.writeFileSync(outerPath, JSON.stringify(outerMeta), 'utf8');
  fs.writeFileSync(bundlePath, JSON.stringify(bundle), 'utf8');
  return { outerPath, bundlePath };
}

test('CLI: 合法输入写出报告与 verdict（exit 0），产出报告被 evaluate-formal-gate-report.mjs 判 PASS', (t) => {
  withTempDir(t, (dir) => {
    const { outerPath, bundlePath } = writeInputs(dir);
    const outPath = path.join(dir, 'out', 'report.json');
    const verdictPath = path.join(dir, 'out', 'verdict.json');
    const res = runProduce([
      '--outer-meta', outerPath,
      '--bundle', bundlePath,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', outPath,
      '--verdict-out', verdictPath,
    ]);
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.ok(res.stderr.includes('verdict: formalPass=true'), res.stderr);
    assert.equal(res.stdout, '');

    const report = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.deepEqual(report, makeGoodReport());
    const verdict = JSON.parse(fs.readFileSync(verdictPath, 'utf8'));
    assert.equal(verdict.formalPass, true);
    assert.equal(verdict.summary.passedCount, 17);
    assert.deepEqual(verdict.rejectedReasons, []);

    const evalRes = runEvaluate(['--report', outPath]);
    assert.equal(evalRes.status, 0, `stdout=${evalRes.stdout}\nstderr=${evalRes.stderr}`);
    const evalOut = JSON.parse(evalRes.stdout);
    assert.equal(evalOut.formalPass, true);
    assert.deepEqual(evalOut.rejectedReasons, []);
  });
});

test('CLI: --out - 输出报告到 stdout；伴随输入文件补齐 environment/evidenceLayers/disclosure', (t) => {
  withTempDir(t, (dir) => {
    const bundle = cloneBundle((b) => {
      delete b.environment;
      delete b.evidenceLayers;
      delete b.disclosure;
    });
    const { outerPath, bundlePath } = writeInputs(dir, { bundle });
    const good = makeGoodReport();
    const envPath = path.join(dir, 'environment.json');
    const evidencePath = path.join(dir, 'evidenceLayers.json');
    const disclosurePath = path.join(dir, 'disclosure.json');
    fs.writeFileSync(envPath, JSON.stringify(good.environment), 'utf8');
    fs.writeFileSync(evidencePath, JSON.stringify(good.evidenceLayers), 'utf8');
    fs.writeFileSync(disclosurePath, JSON.stringify(good.disclosure), 'utf8');

    const res = runProduce([
      '--outer-meta', outerPath,
      '--bundle', bundlePath,
      '--environment', envPath,
      '--evidence-layers', evidencePath,
      '--disclosure', disclosurePath,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', '-',
    ]);
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.deepEqual(JSON.parse(res.stdout), makeGoodReport());
    assert.ok(res.stderr.includes('verdict: formalPass=true'), res.stderr);
  });
});

test('CLI: --verdict-out - --verdict-format markdown 输出 evaluator Markdown 摘要', (t) => {
  withTempDir(t, (dir) => {
    const { outerPath, bundlePath } = writeInputs(dir);
    const outPath = path.join(dir, 'report.json');
    const res = runProduce([
      '--outer-meta', outerPath,
      '--bundle', bundlePath,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', outPath,
      '--verdict-out', '-',
      '--verdict-format', 'markdown',
    ]);
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.ok(res.stdout.includes('# M1'));
    assert.ok(res.stdout.includes('PASS'));
    assert.ok(fs.existsSync(outPath));
  });
});

test('CLI: --bundle - 从 stdin 读取 bundle', (t) => {
  withTempDir(t, (dir) => {
    const { outerPath } = writeInputs(dir);
    const res = runProduce(
      ['--outer-meta', outerPath, '--bundle', '-', '--generated-at', FIXED_GENERATED_AT, '--out', '-'],
      { input: JSON.stringify(makeValidMeasurementBundle()) },
    );
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.deepEqual(JSON.parse(res.stdout), makeGoodReport());
  });
});

test('CLI: 默认拒绝写 reports/（相对/绝对 --out、--verdict-out、覆盖输入），exit 2 且零落盘', (t) => {
  withTempDir(t, (dir) => {
    const { outerPath, bundlePath } = writeInputs(dir);
    const baseArgs = ['--outer-meta', outerPath, '--bundle', bundlePath, '--generated-at', FIXED_GENERATED_AT];

    const relativeTarget = path.join('reports', 'm1', 'm237-should-not-exist.json');
    const relRes = runProduce([...baseArgs, '--out', relativeTarget]);
    assert.equal(relRes.status, 2, `stdout=${relRes.stdout}\nstderr=${relRes.stderr}`);
    assert.ok(relRes.stderr.includes('reports/'), relRes.stderr);
    assert.equal(fs.existsSync(path.join(AUDIT_DIR, relativeTarget)), false);

    const absTarget = path.join(AUDIT_DIR, 'reports', 'm1', 'm237-should-not-exist-abs.json');
    const absRes = runProduce([...baseArgs, '--out', absTarget]);
    assert.equal(absRes.status, 2, `stdout=${absRes.stdout}\nstderr=${absRes.stderr}`);
    assert.equal(fs.existsSync(absTarget), false);

    const okOut = path.join(dir, 'ok-report.json');
    const verdictRel = path.join('reports', 'm1', 'm237-verdict-should-not-exist.json');
    const mixedRes = runProduce([...baseArgs, '--out', okOut, '--verdict-out', verdictRel]);
    assert.equal(mixedRes.status, 2, `stdout=${mixedRes.stdout}\nstderr=${mixedRes.stderr}`);
    assert.equal(fs.existsSync(okOut), false, 'verdict-out 被拒绝时不应先写出 --out');
    assert.equal(fs.existsSync(path.join(AUDIT_DIR, verdictRel)), false);

    const overwriteRes = runProduce([...baseArgs, '--out', bundlePath]);
    assert.equal(overwriteRes.status, 2, `stdout=${overwriteRes.stdout}\nstderr=${overwriteRes.stderr}`);
    assert.ok(overwriteRes.stderr.includes('overwrite input'), overwriteRes.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(bundlePath, 'utf8')), makeValidMeasurementBundle());
  });
});

test('CLI: 现有 reports/mountir、gl-gate、text-pixel-gate 作为 --bundle 被拒绝 exit 2 且不产出报告', (t) => {
  withTempDir(t, (dir) => {
    const outPath = path.join(dir, 'should-not-exist.json');
    for (const rel of [
      'reports/mountir/mountir-results.json',
      'reports/gl-gate/gl-gate-verify.json',
      'reports/text-pixel-gate/text-pixel-gate-results.json',
    ]) {
      const res = runProduce(['--outer-meta', 'reports/baseline/outerMeta-attempt-5.json', '--bundle', rel, '--out', outPath]);
      assert.equal(res.status, 2, `${rel}: stdout=${res.stdout}\nstderr=${res.stderr}`);
      assert.ok(res.stderr.includes('bundle-schema-unsupported'), `${rel}: ${res.stderr}`);
      assert.equal(fs.existsSync(outPath), false, rel);
    }
  });
});

test('CLI: 缺字段/窗口声明矛盾输入 exit 2 并输出结构化 errors，不落盘', (t) => {
  withTempDir(t, (dir) => {
    const outPath = path.join(dir, 'rejected.json');
    const missingBox = cloneBundle((b) => { delete b.box; });
    const first = writeInputs(dir, { bundle: missingBox });
    const res = runProduce(['--outer-meta', first.outerPath, '--bundle', first.bundlePath, '--out', outPath]);
    assert.equal(res.status, 2, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.ok(res.stderr.includes('missing-measurement'), res.stderr);
    assert.ok(res.stderr.includes('"path": "box"'), res.stderr);
    assert.equal(fs.existsSync(outPath), false);

    const conflictBundle = cloneBundle((b) => { b.windowValid = false; });
    const second = writeInputs(dir, { bundle: conflictBundle });
    const res2 = runProduce(['--outer-meta', second.outerPath, '--bundle', second.bundlePath, '--out', outPath]);
    assert.equal(res2.status, 2, `stdout=${res2.stdout}\nstderr=${res2.stderr}`);
    assert.ok(res2.stderr.includes('bundle-window-conflict'), res2.stderr);
    assert.equal(fs.existsSync(outPath), false);
  });
});

test('CLI: bundle disclosure.golden.goldenKind 非 official-golden/缺失 exit 2 且不落盘', (t) => {
  withTempDir(t, (dir) => {
    const outPath = path.join(dir, 'should-not-exist.json');

    const domMirrorBundle = cloneBundle((b) => { b.disclosure.golden.goldenKind = 'dom-mirror'; });
    const first = writeInputs(dir, { bundle: domMirrorBundle });
    const res = runProduce(['--outer-meta', first.outerPath, '--bundle', first.bundlePath, '--out', outPath]);
    assert.equal(res.status, 2, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.ok(res.stderr.includes('golden-kind-invalid'), res.stderr);
    assert.ok(res.stderr.includes('disclosure.golden.goldenKind'), res.stderr);
    assert.equal(fs.existsSync(outPath), false);

    const missingBundle = cloneBundle((b) => { delete b.disclosure.golden.goldenKind; });
    const second = writeInputs(dir, { bundle: missingBundle });
    const res2 = runProduce(['--outer-meta', second.outerPath, '--bundle', second.bundlePath, '--out', outPath]);
    assert.equal(res2.status, 2, `stdout=${res2.stdout}\nstderr=${res2.stderr}`);
    assert.ok(res2.stderr.includes('disclosure.golden.goldenKind'), res2.stderr);
    assert.ok(res2.stderr.includes('missing-field'), res2.stderr);
    assert.equal(fs.existsSync(outPath), false);
  });
});

test('CLI: 硬门超阈测量仍产出报告但 exit 1 且 verdict 标 REJECT', (t) => {
  withTempDir(t, (dir) => {
    const slow = cloneBundle((b) => {
      b.coldMount.frameMs = { max: 25.5, samples: [20, 22, 25.5] };
    });
    const { outerPath, bundlePath } = writeInputs(dir, { bundle: slow });
    const outPath = path.join(dir, 'report-reject.json');
    const verdictPath = path.join(dir, 'verdict-reject.json');
    const res = runProduce([
      '--outer-meta', outerPath,
      '--bundle', bundlePath,
      '--generated-at', FIXED_GENERATED_AT,
      '--out', outPath,
      '--verdict-out', verdictPath,
    ]);
    assert.equal(res.status, 1, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    const report = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(report.coldMount.frameMs.max, 25.5);
    const verdict = JSON.parse(fs.readFileSync(verdictPath, 'utf8'));
    assert.equal(verdict.formalPass, false);
    assert.equal(verdict.accepted, false);
    const gateFailed = verdict.rejectedReasons.find((r) => r.code === 'gate-failed');
    assert.ok(gateFailed, JSON.stringify(verdict.rejectedReasons));
    assert.ok(gateFailed.failedGateIds.includes('cold-mount-frame-ms'));

    const evalRes = runEvaluate(['--report', outPath]);
    assert.equal(evalRes.status, 1, `stdout=${evalRes.stdout}\nstderr=${evalRes.stderr}`);
  });
});

test('CLI: 用法错误/文件缺失/非法 JSON/stdout 冲突返回 exit 2，--help 返回 0', (t) => {
  withTempDir(t, (dir) => {
    const noArgs = runProduce([]);
    assert.equal(noArgs.status, 2);
    assert.ok(noArgs.stderr.includes('missing --outer-meta'));

    const unknown = runProduce(['--outer-meta', 'x', '--bundle', 'y', '--nope']);
    assert.equal(unknown.status, 2);
    assert.ok(unknown.stderr.includes('unknown argument'));

    const missingFile = runProduce(['--outer-meta', path.join(dir, 'nope.json'), '--bundle', 'reports/m1/batch-prototype.json']);
    assert.equal(missingFile.status, 2);
    assert.ok(missingFile.stderr.includes('cannot read input'));

    const malformedPath = path.join(dir, 'bad.json');
    fs.writeFileSync(malformedPath, '{not json', 'utf8');
    const malformed = runProduce(['--outer-meta', malformedPath, '--bundle', 'reports/m1/batch-prototype.json']);
    assert.equal(malformed.status, 2);
    assert.ok(malformed.stderr.includes('invalid JSON'));

    const { outerPath, bundlePath } = writeInputs(dir);
    const bothStdout = runProduce(['--outer-meta', outerPath, '--bundle', bundlePath, '--out', '-', '--verdict-out', '-']);
    assert.equal(bothStdout.status, 2);
    assert.ok(bothStdout.stderr.includes('stdout'));

    const help = runProduce(['--help']);
    assert.equal(help.status, 0);
    assert.ok(help.stdout.includes('produce-formal-gate-report.mjs'));
    assert.ok(help.stdout.includes('--outer-meta'));
  });
});
