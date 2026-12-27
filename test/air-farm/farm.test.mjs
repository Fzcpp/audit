import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CliError,
  parseArgs,
  runCli,
  runStaticAudit,
  runNodeTests,
  runJobStatus,
  runClean,
  assertSafeOutPath,
} from '../../tools/air-farm/farm.mjs';
import { REMOTE_ROOT } from '../../tools/air-farm/pack.mjs';

const withTempDir = async (fn) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'air-farm-farm-'));
  try {
    return await fn(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};

const makeProject = (tmp, relFiles) => {
  mkdirSync(path.join(tmp, 'test'), { recursive: true });
  for (const rel of relFiles) {
    const full = path.join(tmp, ...rel.split('/'));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, rel.includes('fail')
      ? "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('bad', () => assert.equal(1, 2));\n"
      : "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n");
  }
};

const makeTap = ({ tests = 2, pass = 2, fail = 0, skipped = 0, omit = null } = {}) => {
  const lines = ['TAP version 13', '1..' + tests];
  const fields = { tests, pass, fail, skipped };
  for (const key of ['tests', 'pass', 'fail', 'skipped']) {
    if (key === omit) continue;
    lines.push(`# ${key} ${fields[key]}`);
  }
  return `${lines.join('\n')}\n`;
};

// mock runner：绝不真实 SSH。模拟远端脚本输出分片块并记录每次远端命令用于路径守卫断言。
const makeMockRunner = ({ shardResults = {}, failUpload = false, statusStdout = '', cleanOk = true } = {}) => {
  const scripts = [];
  const uploads = [];
  const removed = [];
  const assertSafePathsInText = (text) => {
    assert.ok(typeof text === 'string');
    assert.ok(!text.includes('/etc/passwd'), 'must never touch /etc/passwd');
    assert.ok(!text.includes('~/'), 'must never use home shorthand');
  };
  return {
    host: 'audit-tencent',
    scripts,
    uploads,
    removed,
    runRemoteScript(script, opts) {
      scripts.push({ script, opts });
      assertSafePathsInText(script);
      if (script.trim().endsWith('--version') && !script.includes('run_one')) {
        return { status: 0, stdout: 'v22.14.0\n', stderr: '', signal: null };
      }
      if (script.includes('run_one')) {
        if (failUpload) return { status: 1, stdout: '', stderr: 'unexpected run', signal: null };
        assert.ok(script.includes('run_one'), 'script must define run_one');
        assert.ok(script.includes('.code'), 'script must persist exit code files');
        let out = 'AIR_FARM_NODE_VERSION=v22.14.0\n';
        const re = /run_one\s+'([^']+)'\s+'(\d+)'/g;
        let m;
        while ((m = re.exec(script)) !== null) {
          const dir = m[1];
          const idx = Number(m[2]);
          assert.ok(dir.startsWith(`${REMOTE_ROOT}/jobs/`), `job dir must be inside ${REMOTE_ROOT}/jobs`);
          const preset = shardResults[idx] || { code: 0, tap: makeTap() };
          const tapText = preset.tap ?? '';
          out += `=== AIR_FARM_SHARD ${idx} TAP_BEGIN ===\n${tapText}\n=== AIR_FARM_SHARD ${idx} TAP_END ===\n`;
          out += `=== AIR_FARM_SHARD ${idx} CODE_BEGIN ===\n${preset.missingCode ? 'missing' : preset.code}\n=== AIR_FARM_SHARD ${idx} CODE_END ===\n`;
        }
        return { status: shardResults[99]?.runnerStatus ?? 0, stdout: out, stderr: '', signal: null };
      }
      if (script.includes('free -m')) {
        return { status: 0, stdout: statusStdout || 't1-s0|1000\n../evil|1000\nt2-s1|1005\n=== MEM ===\n              total        used\nMem:           7685         600\n=== NOW ===\n2000\n', stderr: '', signal: null };
      }
      if (script.includes('CLEAN_DONE')) {
        return { status: cleanOk ? 0 : 1, stdout: 'CLEAN_DONE\n', stderr: '', signal: null };
      }
      return { status: 0, stdout: '', stderr: '', signal: null };
    },
    uploadDir(localDir, remoteDir, files) {
      assertSafePathsInText(remoteDir);
      assert.ok(remoteDir.startsWith(`${REMOTE_ROOT}/jobs/`), `upload dir must be in ${REMOTE_ROOT}/jobs`);
      if (failUpload) throw new Error('simulated upload failure');
      uploads.push({ localDir, remoteDir, files });
      return { uploaded: files.length, bytes: 123 };
    },
    downloadText(p) {
      assertSafePathsInText(p);
      return '';
    },
    removeRemoteJob(id) {
      removed.push(id);
      assert.match(id, /^[a-z0-9][a-z0-9-]{0,46}$/);
      return { removed: `${REMOTE_ROOT}/jobs/${id}` };
    },
  };
};

test('parseArgs 解析 node-tests 默认值与全部 flag', () => {
  const def = parseArgs(['node-tests', '--dir', '/tmp/x']);
  assert.equal(def.command, 'node-tests');
  assert.equal(def.dir, '/tmp/x');
  assert.equal(def.shards, 4);
  assert.equal(def.timeoutMs, 180000);
  assert.equal(def.keep, false);
  assert.equal(def.host, 'audit-tencent');
  assert.deepEqual(def.include, ['src', 'tools', 'test', 'crates', 'package.json']);

  const custom = parseArgs([
    'node-tests', '--dir=/a/b', '--shards', '3', '--pattern', 'a,b/*', '--timeout-ms=5000',
    '--keep', '--include', 'src,test', '--out', '/tmp/r.json', '--host', 'my-host',
  ]);
  assert.equal(custom.dir, '/a/b');
  assert.equal(custom.shards, 3);
  assert.equal(custom.pattern, 'a,b/*');
  assert.equal(custom.timeoutMs, 5000);
  assert.equal(custom.keep, true);
  assert.deepEqual(custom.include, ['src', 'test']);
  assert.equal(custom.out, '/tmp/r.json');
  assert.equal(custom.host, 'my-host');
});

test('parseArgs 解析 static-audit / job-status / clean', () => {
  const sa = parseArgs(['static-audit', '--dir', '/tmp/a', '--mode', 'node-only']);
  assert.equal(sa.command, 'static-audit');
  assert.equal(sa.mode, 'node-only');
  assert.equal(parseArgs(['static-audit', '--dir', '/tmp/a']).mode, 'air-core');
  assert.deepEqual(parseArgs(['job-status']), { command: 'job-status', host: 'audit-tencent' });
  assert.equal(parseArgs(['clean']).olderThanMin, 60);
  assert.equal(parseArgs(['clean', '--older-than-min', '15']).olderThanMin, 15);
});

test('parseArgs 非法参数一律抛 CliError（exitCode=2）', () => {
  const badArgvs = [
    [],
    ['unknown'],
    ['node-tests'],
    ['node-tests', '--dir', '/a', '--shards', '0'],
    ['node-tests', '--dir', '/a', '--shards', '-1'],
    ['node-tests', '--dir', '/a', '--shards', 'abc'],
    ['node-tests', '--dir', '/a', '--shards'],
    ['node-tests', '--dir', '/a', '--bogus', '1'],
    ['node-tests', '--dir', '/a', '--keep=true'],
    ['static-audit', '--dir', '/a', '--mode', 'weird'],
    ['static-audit'],
    ['job-status', '--shards', '2'],
    ['clean', '--older-than-min', '-5'],
    ['clean', 'extra'],
  ];
  for (const argv of badArgvs) {
    assert.throws(() => parseArgs(argv), (err) => err instanceof CliError && err.exitCode === 2, JSON.stringify(argv));
  }
});

test('runCli 捕获 CliError 并返回退出码 2（不抛穿）', async () => {
  let stderrText = '';
  const code = await runCli(['node-tests', '--shards', '0'], {
    stderr: { write: (s) => { stderrText += s; } },
    stdout: { write: () => {} },
  });
  assert.equal(code, 2);
  assert.ok(stderrText.includes('--shards'));
});

test('assertSafeOutPath 大小写不敏感拒绝 reports 目录', () => {
  assert.throws(() => assertSafeOutPath(path.join(os.tmpdir(), 'reports', 'x.json')), /reports/);
  assert.throws(() => assertSafeOutPath(path.join(os.tmpdir(), 'REPORTS', 'x.json')), /reports/);
  assert.throws(() => assertSafeOutPath(path.join(os.tmpdir(), 'RePoRtS', 'x.json')), /reports/);
  const ok = assertSafeOutPath(path.join(os.tmpdir(), 'air-farm-out', 'x.json'));
  assert.ok(ok.endsWith('x.json'));
});

test('runStaticAudit 纯本地扫描：air-core 抓 node:fs 与 document，node-only 放行 node:fs', () => {
  withTempDir((tmp) => {
    writeFileSync(path.join(tmp, 'a.mjs'), 'import fs from "node:fs";\nexport const ok = 1;\n');
    writeFileSync(path.join(tmp, 'b.js'), 'document.title = "hi";\n');
    mkdirSync(path.join(tmp, 'node_modules'));
    writeFileSync(path.join(tmp, 'node_modules', 'skip.mjs'), 'document.title = "skip";\n');

    const airCore = runStaticAudit({ dir: tmp, mode: 'air-core' });
    assert.equal(airCore.ok, false);
    assert.equal(airCore.scannedFiles, 2);
    assert.ok(airCore.violations.some((v) => v.file === 'a.mjs' && v.rule === 'no-node-import' && v.line === 1));
    assert.ok(airCore.violations.some((v) => v.file === 'b.js' && v.rule === 'no-dom-globals'));

    const nodeOnly = runStaticAudit({ dir: tmp, mode: 'node-only' });
    assert.equal(nodeOnly.violations.some((v) => v.rule === 'no-node-import'), false);
    assert.equal(nodeOnly.violations.some((v) => v.rule === 'no-dom-globals'), true);
  });
});

test('runCli static-audit 干净 exit 0、有违规 exit 1、写报告到 --out 且绝不写 reports/', async () => {
  return withTempDir(async (tmp) => {
    const srcDir = path.join(tmp, 'clean-src');
    mkdirSync(srcDir);
    writeFileSync(path.join(srcDir, 'ok.mjs'), 'export const a = 1;\n');
    const outClean = path.join(tmp, 'out', 'clean.json');
    let printed = '';
    const code0 = await runCli(['static-audit', '--dir', srcDir, '--out', outClean], {
      stdout: { write: (s) => { printed += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(code0, 0);
    assert.ok(existsSync(outClean));
    assert.equal(JSON.parse(readFileSync(outClean, 'utf8')).ok, true);
    assert.ok(printed.includes('"ok": true'));

    writeFileSync(path.join(srcDir, 'bad.mjs'), 'import fs from "node:fs";\n');
    const code1 = await runCli(['static-audit', '--dir', srcDir, '--out', path.join(tmp, 'bad.json')], {
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(code1, 1);

    const protectedOut = path.join(tmp, 'reports', 'blocked.json');
    const codeBlock = await runCli(['static-audit', '--dir', srcDir, '--out', protectedOut], {
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.notEqual(codeBlock, 0);
    assert.equal(existsSync(protectedOut), false);
  });
});

test('node-tests 通过 mock runner 跑通：分片上传、run_one 与退出码文件、TAP 汇总、默认清理与报告写 OS Temp', async () => {
  return withTempDir(async (tmp) => {
    makeProject(tmp, ['test/a/x.test.mjs', 'test/a/y.test.mjs', 'test/b/z.test.mjs']);
    const runner = makeMockRunner({
      shardResults: {
        0: { code: 0, tap: makeTap({ tests: 2, pass: 2, fail: 0 }) },
        1: { code: 0, tap: makeTap({ tests: 3, pass: 3, fail: 0 }) },
      },
    });
    const report = await runNodeTests(
      { dir: tmp, shards: 2, pattern: 'test/a,test/b', timeoutMs: 60000 },
      { runner, nowMs: 1766000123456 },
    );
    assert.equal(report.ok, true);
    assert.deepEqual(report.totals, { tests: 5, pass: 5, fail: 0, skipped: 0 });
    assert.equal(report.shards.length, 2);
    assert.equal(report.remoteNodeVersion, 'v22.14.0');
    assert.equal(runner.uploads.length, 2);
    for (const u of runner.uploads) {
      assert.ok(u.remoteDir.startsWith(`${REMOTE_ROOT}/jobs/`));
      assert.ok(u.files.includes('test/a/x.test.mjs') || u.files.includes('test/a/y.test.mjs') || u.files.includes('test/b/z.test.mjs'));
      assert.ok(!u.files.some((f) => f.startsWith('reports/') || f.includes('node_modules')));
    }
    const runScript = runner.scripts.find((s) => s.script.includes('run_one')).script;
    assert.ok(runScript.includes('run_one'));
    assert.ok(runScript.includes('exit-'));
    assert.equal(runner.removed.length, 2);
    assert.equal(report.remoteCleaned, true);
    assert.ok(report.reportPath.startsWith(os.tmpdir()), `report must be in OS temp: ${report.reportPath}`);
    assert.ok(existsSync(report.reportPath));
  });
});

test('node-tests fail-closed：code!=0 / fail>0 / tests=0 / TAP 缺字段 / 缺 code / 空测试列表 全部 ok=false', async () => {
  return withTempDir(async (tmp) => {
    makeProject(tmp, ['test/a.test.mjs', 'test/b.test.mjs']);
    const scenarios = [
      { 0: { code: 1, tap: makeTap({ tests: 2, pass: 1, fail: 1 }) } },
      { 0: { code: 0, tap: makeTap({ tests: 2, pass: 1, fail: 1 }) } },
      { 0: { code: 0, tap: makeTap({ tests: 0, pass: 0, fail: 0 }) } },
      { 0: { code: 0, tap: makeTap({ omit: 'fail' }) } },
      { 0: { code: 0, tap: makeTap({ omit: 'tests' }) } },
      { 0: { missingCode: true, tap: makeTap() } },
      { 0: { code: 0, tap: makeTap() }, 1: { code: 137, tap: makeTap({ tests: 1, pass: 0, fail: 0 }) } },
    ];
    for (const sc of scenarios) {
      const runner = makeMockRunner({ shardResults: sc });
      const report = await runNodeTests(
        { dir: tmp, shards: 2, out: path.join(tmp, `r-${Math.random().toString(36).slice(2)}.json`) },
        { runner, nowMs: 1766000999000 },
      );
      assert.equal(report.ok, false, `scenario must fail: ${JSON.stringify(sc)}`);
      assert.ok(runner.removed.length >= 2, 'remote jobs must still be cleaned on failure');
    }

    const emptyRunner = makeMockRunner();
    const emptyReport = await runNodeTests(
      { dir: tmp, shards: 2, pattern: 'nonexistent-pattern', out: path.join(tmp, 'empty.json') },
      { runner: emptyRunner, nowMs: 1766000999001 },
    );
    assert.equal(emptyReport.ok, false, 'zero selected tests must not produce a pass');
  });
});

test('node-tests --keep 保留远端目录，上传异常时仍清理已建 job', async () => {
  return withTempDir(async (tmp) => {
    makeProject(tmp, ['test/a.test.mjs']);
    const keepRunner = makeMockRunner();
    const keepReport = await runNodeTests(
      { dir: tmp, shards: 1, keep: true, out: path.join(tmp, 'keep.json') },
      { runner: keepRunner, nowMs: 1766000777000 },
    );
    assert.equal(keepReport.ok, true);
    assert.equal(keepRunner.removed.length, 0);
    assert.equal(keepReport.remoteCleaned, false);

    const failRunner = makeMockRunner({ failUpload: true });
    await assert.rejects(
      runNodeTests({ dir: tmp, shards: 2, out: path.join(tmp, 'fail.json') }, { runner: failRunner, nowMs: 1766000777001 }),
      /simulated upload failure/,
    );
    assert.ok(failRunner.removed.length >= 1, 'cleanup must run on upload failure');
  });
});

test('job-status 解析合法 job 目录（跳过非法目录名）与内存信息', () => {
  const runner = makeMockRunner();
  const status = runJobStatus({}, { runner });
  assert.equal(status.ok, true);
  assert.deepEqual(status.jobs.map((j) => j.id), ['t1-s0', 't2-s1']);
  assert.equal(status.jobs[0].ageSeconds, 1000);
  assert.ok(status.jobs[0].remoteDir.startsWith(`${REMOTE_ROOT}/jobs/`));
  assert.ok(status.memory.includes('Mem:'));
});

test('clean 使用写死的 /tmp/air1-farm/jobs 白名单与 mmin 过滤，进程清理仅限含该路径的 node', () => {
  const runner = makeMockRunner();
  const res = runClean({ olderThanMin: 30 }, { runner });
  assert.equal(res.ok, true);
  const cmd = runner.scripts[0].script;
  assert.ok(cmd.includes("'/tmp/air1-farm/jobs'") || cmd.includes('/tmp/air1-farm/jobs'));
  assert.ok(cmd.includes('find /tmp/air1-farm/jobs -mindepth 1 -maxdepth 1 -type d -mmin +30 -exec rm -rf -- {} +'));
  assert.ok(cmd.includes('/tmp/air1-farm/jobs/'));
  assert.ok(cmd.includes('-gt 900'));
  assert.ok(!cmd.includes('$HOME') && !cmd.includes('~/'));
  assert.throws(() => runClean({ olderThanMin: -1 }, { runner }));
  assert.throws(() => runClean({ olderThanMin: 1.5 }, { runner }));
});

test('runCli node-tests 透传子任务成败：全过 exit 0，某片非零 exit 1，用法错误 exit 2', async () => {
  await withTempDir(async (tmp) => {
    makeProject(tmp, ['test/x.test.mjs', 'test/y.test.mjs']);
    const outPass = path.join(tmp, 'out-pass.json');
    const code0 = await runCli(
      ['node-tests', '--dir', tmp, '--shards', '2', '--out', outPass],
      { runner: makeMockRunner(), stdout: { write: () => {} }, stderr: { write: () => {} }, nowMs: 1766000555000 },
    );
    assert.equal(code0, 0);
    assert.equal(JSON.parse(readFileSync(outPass, 'utf8')).ok, true);

    const outFail = path.join(tmp, 'out-fail.json');
    const code1 = await runCli(
      ['node-tests', '--dir', tmp, '--shards', '2', '--out', outFail],
      {
        runner: makeMockRunner({ shardResults: { 1: { code: 1, tap: makeTap({ tests: 2, pass: 1, fail: 1 }) } } }),
        stdout: { write: () => {} },
        stderr: { write: () => {} },
        nowMs: 1766000555001,
      },
    );
    assert.equal(code1, 1);
    assert.equal(JSON.parse(readFileSync(outFail, 'utf8')).ok, false);

    const code2 = await runCli(['node-tests', '--dir', tmp, '--shards', '0'], {
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(code2, 2);
  });
});

test('clean 白名单守卫：外部传入 root/jobsDir 等额外字段一律忽略，命令只含固定 /tmp/air1-farm/jobs', () => {
  const runner = makeMockRunner();
  runClean({ olderThanMin: 5, root: '/home/ubuntu', jobsDir: '/tmp', dir: '/etc' }, { runner });
  const cmd = runner.scripts[0].script;
  assert.ok(!cmd.includes('/home/ubuntu'));
  assert.ok(!cmd.includes("'/tmp'"));
  assert.ok(!cmd.includes('/etc'));
  assert.ok(cmd.includes('find /tmp/air1-farm/jobs -mindepth 1 -maxdepth 1 -type d -mmin +5 -exec rm -rf -- {} +'));
});
