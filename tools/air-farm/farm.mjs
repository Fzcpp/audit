#!/usr/bin/env node
// air-farm 主模块与 CLI（纯 Node 20 标准库，import 零副作用）。
//
// 子命令：
//   node-tests    将本地 .test.mjs 确定性分片上传到远端 /tmp/air1-farm/jobs/<jobId> 并行纯 Node 执行，回收 TAP 与真实退出码
//   static-audit  本地纯 Node 静态规则扫描（air-core / node-only / strict-webgl2）
//   job-status    查看远端 /tmp/air1-farm/jobs 下任务目录、时长与内存
//   clean         清理远端 /tmp/air1-farm/jobs 下过老任务目录及命令行属于该根目录的超时 node 进程
//
// 远端职责边界：远端为 Ubuntu 4 vCPU / 7.5GB 内存，已核实无 cargo/rustup，故本工具只做纯 Node 测试、
// 纯 JS 计算与静态审计，不做 Rust/cargo 编译，也不默认启动浏览器。远端工作根严格限定 /tmp/air1-farm。

import { readdirSync, readFileSync, statSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  REMOTE_ROOT,
  DEFAULT_INCLUDE,
  assertSafeJobId,
  assertSafeRelPath,
  makeJobId,
  remoteJobDir,
  collectTestFiles,
  filterFilesByPatterns,
  splitShards,
  collectPackFiles,
} from './pack.mjs';
import { parseTapSummary } from './tap.mjs';
import { auditCoreSource } from './static-rules.mjs';
import { createSshRunner, shellQuote } from './ssh-runner.mjs';

export { REMOTE_ROOT } from './pack.mjs';

export class CliError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliError';
    this.exitCode = 2;
  }
}

const HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

const SUBCOMMAND_FLAGS = {
  'node-tests': {
    booleans: ['keep'],
    values: ['dir', 'shards', 'pattern', 'timeout-ms', 'include', 'max-pack-mb', 'out', 'host', 'node-bin'],
  },
  'static-audit': {
    booleans: [],
    values: ['dir', 'mode', 'out', 'host'],
  },
  'job-status': {
    booleans: [],
    values: ['host'],
  },
  clean: {
    booleans: [],
    values: ['older-than-min', 'host'],
  },
};

const toInt = (raw, flag, { min = 1 } = {}) => {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new CliError(`--${flag} 必须是非负整数，收到 ${JSON.stringify(raw)}`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) {
    throw new CliError(`--${flag} 必须 >= ${min}，收到 ${raw}`);
  }
  return n;
};

export function parseArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new CliError('缺少子命令（支持 node-tests / static-audit / job-status / clean）');
  }
  const command = argv[0];
  if (!Object.prototype.hasOwnProperty.call(SUBCOMMAND_FLAGS, command)) {
    throw new CliError(`未知子命令 ${JSON.stringify(command)}（支持 node-tests / static-audit / job-status / clean）`);
  }
  const spec = SUBCOMMAND_FLAGS[command];
  const options = { command };
  if (command === 'node-tests') {
    Object.assign(options, { shards: 4, timeoutMs: 180000, keep: false, include: [...DEFAULT_INCLUDE], maxPackMb: 64 });
  } else if (command === 'static-audit') {
    options.mode = 'air-core';
  } else if (command === 'clean') {
    options.olderThanMin = 60;
  }
  options.host = 'audit-tencent';

  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (typeof token !== 'string' || !token.startsWith('--')) {
      throw new CliError(`不支持的参数 ${JSON.stringify(token)}（位置参数仅允许子命令名）`);
    }
    const eq = token.indexOf('=');
    const name = (eq >= 0 ? token.slice(2, eq) : token.slice(2));
    if (spec.booleans.includes(name)) {
      if (eq >= 0) throw new CliError(`布尔参数 --${name} 不接受值`);
      if (name === 'keep') options.keep = true;
      continue;
    }
    if (!spec.values.includes(name)) {
      throw new CliError(`子命令 ${command} 不支持未知参数 --${name}`);
    }
    let value;
    if (eq >= 0) {
      value = token.slice(eq + 1);
    } else {
      value = argv[i + 1];
      if (typeof value !== 'string' || value.startsWith('--')) {
        throw new CliError(`参数 --${name} 缺少值`);
      }
      i += 1;
    }
    if (!value) throw new CliError(`参数 --${name} 的值不能为空`);

    if (name === 'shards') options.shards = toInt(value, name, { min: 1 });
    else if (name === 'timeout-ms') options.timeoutMs = toInt(value, name, { min: 1 });
    else if (name === 'max-pack-mb') {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) throw new CliError(`--max-pack-mb 必须 > 0，收到 ${value}`);
      options.maxPackMb = n;
    } else if (name === 'older-than-min') options.olderThanMin = toInt(value, name, { min: 0 });
    else if (name === 'mode') {
      if (!['air-core', 'node-only', 'strict-webgl2'].includes(value)) {
        throw new CliError(`--mode 必须是 air-core / node-only / strict-webgl2，收到 ${JSON.stringify(value)}`);
      }
      options.mode = value;
    } else if (name === 'include') {
      const list = value.split(',').map((s) => s.trim()).filter(Boolean);
      if (!list.length) throw new CliError('--include 列表不能为空');
      options.include = list;
    } else if (name === 'pattern') {
      options.pattern = options.pattern ? `${options.pattern},${value}` : value;
    } else if (name === 'host') {
      if (!HOST_RE.test(value)) throw new CliError(`非法 --host ${JSON.stringify(value)}`);
      options.host = value;
    } else if (name === 'node-bin') {
      if (!/^\/[A-Za-z0-9/._-]+$/.test(value)) throw new CliError(`非法 --node-bin ${JSON.stringify(value)}`);
      options.nodeBinRemote = value;
    } else {
      const camel = name.replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
      options[camel] = value;
    }
  }

  if (command === 'node-tests' || command === 'static-audit') {
    if (!options.dir) throw new CliError(`子命令 ${command} 缺少必填参数 --dir`);
  }
  return options;
}

// --out 守卫：大小写不敏感拒绝写入任何 reports/ 段（保护 audit/reports 已入库基线），默认落 OS Temp。
export function assertSafeOutPath(outPath) {
  const abs = path.resolve(String(outPath));
  const segments = abs.split(path.sep);
  if (segments.some((seg) => seg.toLowerCase() === 'reports')) {
    throw new Error(`refusing to write report under reports/ directory: ${abs}`);
  }
  return abs;
}

const resolveOutPath = (out, label, nowMs) => {
  if (out) return assertSafeOutPath(out);
  return path.join(os.tmpdir(), 'air1-farm-reports', `${label}-${nowMs}.json`);
};

const writeJsonReport = (outPath, report) => {
  const abs = assertSafeOutPath(outPath);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return abs;
};

export function runStaticAudit({ dir, mode = 'air-core' } = {}) {
  if (!dir || typeof dir !== 'string') throw new Error('runStaticAudit: dir is required');
  if (!['air-core', 'node-only', 'strict-webgl2'].includes(mode)) {
    throw new Error(`runStaticAudit: unsupported mode ${JSON.stringify(mode)}`);
  }
  const root = path.resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`runStaticAudit: dir does not exist: ${root}`);
  }
  const skipDirs = new Set(['node_modules', '.git', 'out', 'reports', 'target', 'verify-output']);
  const files = [];
  const walk = (absDir, relDir) => {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) walk(path.join(absDir, entry.name), rel);
      } else if (entry.isFile() && /\.(?:mjs|js)$/.test(entry.name)) {
        files.push(rel);
      }
    }
  };
  walk(root, '');
  files.sort();
  const violations = [];
  for (const rel of files) {
    const text = readFileSync(path.join(root, ...rel.split('/')), 'utf8');
    violations.push(...auditCoreSource(rel, text, { mode }));
  }
  return {
    ok: violations.length === 0,
    mode,
    scannedFiles: files.length,
    violationCount: violations.length,
    violations,
  };
}

const parseShardBlocks = (stdout, shardCount) => {
  const results = new Map();
  const re = /=== AIR_FARM_SHARD (\d+) TAP_BEGIN ===\n([\s\S]*?)\n?=== AIR_FARM_SHARD \1 TAP_END ===\n=== AIR_FARM_SHARD \1 CODE_BEGIN ===\n([\s\S]*?)\n?=== AIR_FARM_SHARD \1 CODE_END ===/g;
  let m;
  while ((m = re.exec(stdout || '')) !== null) {
    results.set(Number(m[1]), { tapText: m[2], codeText: m[3].trim() });
  }
  const out = [];
  for (let i = 0; i < shardCount; i += 1) {
    out.push(results.get(i) || null);
  }
  return out;
};

export function buildShardRunScript({ dirs, shardFiles, timeoutMs, nodeBin }) {
  const node = shellQuote(nodeBin);
  const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
  const lines = [
    'set -u',
    `printf 'AIR_FARM_NODE_VERSION=%s\\n' "$(${node} --version 2>/dev/null || echo unknown)"`,
    'run_one() {',
    '  job_dir="$1"',
    '  shard_tag="$2"',
    '  shift 2',
    '  (',
    '    cd "$job_dir" || { echo 125 > "$job_dir/exit-$shard_tag.code"; exit 125; }',
    `    timeout -k 10 ${timeoutSec} ${node} --test --test-concurrency=1 --test-reporter=tap "$@" > "$job_dir/shard$shard_tag.tap" 2>&1`,
    '    rc=$?',
    '    echo "$rc" > "exit-$shard_tag.code"',
    '  )',
    '}',
    'pids=""',
  ];
  dirs.forEach((dir, i) => {
    if (!shardFiles[i].length) return;
    const quoted = [shellQuote(dir), shellQuote(String(i)), ...shardFiles[i].map((f) => shellQuote(assertSafeRelPath(f)))].join(' ');
    lines.push(`run_one ${quoted} &`);
    lines.push('pids="$pids $!"');
  });
  lines.push('for p in $pids; do wait "$p" || true; done');
  lines.push(`printf '=== AIR_FARM_JOB_BASE ===\\n'`);
  lines.push(`printf '%s\\n' ${shellQuote(REMOTE_ROOT)}`);
  dirs.forEach((dir, i) => {
    lines.push(`printf '=== AIR_FARM_SHARD ${i} TAP_BEGIN ===\\n'`);
    lines.push(`cat -- ${shellQuote(`${dir}/shard${i}.tap`)} 2>/dev/null || true`);
    lines.push(`printf '\\n=== AIR_FARM_SHARD ${i} TAP_END ===\\n'`);
    lines.push(`printf '=== AIR_FARM_SHARD ${i} CODE_BEGIN ===\\n'`);
    lines.push(`cat -- ${shellQuote(`${dir}/exit-${i}.code`)} 2>/dev/null || printf 'missing'`);
    lines.push(`printf '\\n=== AIR_FARM_SHARD ${i} CODE_END ===\\n'`);
  });
  return `${lines.join('\n')}\n`;
}

const assertSafeJobDirBase = (dir) => {
  if (dir !== `${REMOTE_ROOT}/jobs`) {
    throw new Error(`remote jobs base must be exactly ${REMOTE_ROOT}/jobs`);
  }
  return dir;
};

export async function runNodeTests(options = {}, deps = {}) {
  const startedAt = (deps.nowMs ?? Date.now());
  const nowMs = (deps.nowMs ?? Date.now());
  const dir = path.resolve(options.dir || '');
  if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`node-tests: --dir 不存在或不是目录: ${dir}`);
  }
  const shardsCount = options.shards ?? 4;
  if (!Number.isInteger(shardsCount) || shardsCount < 1) {
    throw new Error(`node-tests: shards 必须为正整数，收到 ${shardsCount}`);
  }
  const timeoutMs = options.timeoutMs ?? 180000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error(`node-tests: timeoutMs 必须为正整数`);
  }
  const keep = Boolean(options.keep);
  const host = options.host || 'audit-tencent';
  if (!HOST_RE.test(host)) throw new Error(`非法 host ${JSON.stringify(host)}`);
  const nodeBin = options.nodeBinRemote || '/usr/local/bin/node';
  if (!/^\/[A-Za-z0-9/._-]+$/.test(nodeBin)) throw new Error(`非法 nodeBinRemote ${JSON.stringify(nodeBin)}`);

  const runner = deps.runner || createSshRunner({
    host,
    nodeBinRemote: nodeBin,
    spawnSyncImpl: deps.spawnSyncImpl,
    execFileSyncImpl: deps.execFileSyncImpl,
    execImpl: deps.execImpl,
  });

  const testRoot = path.join(dir, 'test');
  const allTestFiles = collectTestFiles(testRoot).map((rel) => `test/${rel}`);
  const filtered = filterFilesByPatterns(allTestFiles, options.pattern);
  const shardFiles = splitShards(filtered, shardsCount);

  const includeNoTest = (options.include || DEFAULT_INCLUDE).filter((entry) => String(entry).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '') !== 'test');
  const commonPack = collectPackFiles(dir, includeNoTest, { maxPackMb: options.maxPackMb ?? 64 });
  const commonSet = new Set(commonPack);

  const baseId = makeJobId('t', nowMs);
  const jobIds = shardFiles.map((_files, i) => assertSafeJobId(`${baseId}-s${i}`));
  const dirs = jobIds.map((id) => remoteJobDir(id));

  let remoteNodeVersion = 'unknown';
  const shards = [];
  const cleanErrors = [];
  let cleanupDone = false;

  const cleanup = () => {
    if (cleanupDone || keep) return;
    cleanupDone = true;
    for (const id of jobIds) {
      try {
        runner.removeRemoteJob(id);
      } catch (err) {
        cleanErrors.push(String(err && err.message ? err.message : err));
      }
    }
  };

  try {
    const verRes = runner.runRemoteScript(`${shellQuote(nodeBin)} --version`, { timeoutMs: 30000 });
    if (verRes.status === 0 && verRes.stdout.trim()) remoteNodeVersion = verRes.stdout.trim().split(/\r?\n/)[0];

    for (let i = 0; i < shardFiles.length; i += 1) {
      const files = shardFiles[i];
      if (!files.length) continue;
      const packList = [...commonSet].concat(files.filter((f) => !commonSet.has(f))).sort();
      runner.uploadDir(dir, dirs[i], packList, { timeoutMs: Math.max(timeoutMs, 120000) });
    }

    const script = buildShardRunScript({ dirs, shardFiles, timeoutMs, nodeBin });
    const execTimeoutMs = timeoutMs + 90000;
    const runRes = runner.runRemoteScript(script, { timeoutMs: execTimeoutMs });

    const verMatch = /AIR_FARM_NODE_VERSION=([^\r\n]+)/.exec(runRes.stdout || '');
    if (verMatch && verMatch[1].trim() && verMatch[1].trim() !== 'unknown') {
      remoteNodeVersion = verMatch[1].trim();
    }
    const blocks = parseShardBlocks(runRes.stdout || '', shardsCount);

    const totals = { tests: 0, pass: 0, fail: 0, skipped: 0 };
    let allOk = filtered.length > 0;
    if (runRes.status !== 0) allOk = false;

    for (let i = 0; i < shardFiles.length; i += 1) {
      const files = shardFiles[i];
      if (!files.length) {
        shards.push({
          index: i,
          jobId: jobIds[i],
          remoteDir: dirs[i],
          files,
          empty: true,
          skipped: true,
          code: 0,
          tap: { ok: true, tests: 0, pass: 0, fail: 0, skipped: 0 },
          ok: true,
          remoteStdoutExit: runRes.status,
        });
        continue;
      }
      const block = blocks[i];
      let code = null;
      let tapText = '';
      if (block) {
        tapText = block.tapText;
        if (/^\d+$/.test(block.codeText)) code = Number(block.codeText);
      }
      const tap = block ? parseTapSummary(tapText) : { ok: false, reason: 'missing shard output block' };
      const shardOk = code === 0 && tap.ok === true && tap.fail === 0 && tap.tests > 0;
      if (!shardOk) allOk = false;
      if (tap.tests !== null) totals.tests += tap.tests;
      if (tap.pass !== null) totals.pass += tap.pass;
      if (tap.fail !== null) totals.fail += tap.fail;
      if (typeof tap.skipped === 'number') totals.skipped += tap.skipped;
      shards.push({
        index: i,
        jobId: jobIds[i],
        remoteDir: dirs[i],
        files,
        empty: false,
        code,
        tap,
        ok: shardOk,
        stdoutTail: shardOk ? undefined : tapText.slice(-2000),
      });
    }

    cleanup();
    const report = {
      ok: allOk && cleanErrors.length === 0,
      dir,
      host,
      remoteRoot: REMOTE_ROOT,
      remoteNodeVersion,
      remoteScriptStatus: runRes.status,
      remoteStderr: runRes.stderr ? runRes.stderr.slice(0, 2000) : '',
      requestedFiles: filtered.length,
      totalDiscoveredFiles: allTestFiles.length,
      durationMs: (deps.nowMs ?? Date.now()) - nowMs,
      remoteCleaned: !keep && cleanErrors.length === 0,
      cleanupErrors: cleanErrors,
      totals,
      shards,
    };
    const outPath = resolveOutPath(options.out, 'node-tests', startedAt);
    writeJsonReport(outPath, report);
    report.reportPath = outPath;
    return report;
  } catch (err) {
    cleanup();
    throw err;
  }
}

export function runJobStatus(options = {}, deps = {}) {
  const host = options.host || 'audit-tencent';
  if (!HOST_RE.test(host)) throw new Error(`非法 host ${JSON.stringify(host)}`);
  const runner = deps.runner || createSshRunner({ host });
  const jobsDir = assertSafeJobDirBase(`${REMOTE_ROOT}/jobs`);
  const script = [
    `jobs_dir=${shellQuote(jobsDir)}`,
    'if [ -d "$jobs_dir" ]; then',
    '  find "$jobs_dir" -mindepth 1 -maxdepth 1 -type d -printf "%f|%T@\\n" 2>/dev/null | sort',
    'fi',
    'echo "=== MEM ==="',
    'free -m',
    'echo "=== NOW ==="',
    'date +%s',
  ].join('\n');
  const res = runner.runRemoteScript(script, { timeoutMs: 30000 });
  const jobs = [];
  let memory = '';
  let nowSec = Math.floor(Date.now() / 1000);
  if (res.status === 0) {
    const parts = res.stdout.split('=== MEM ===');
    const dirPart = parts[0] || '';
    const rest = parts[1] || '';
    const nowParts = rest.split('=== NOW ===');
    memory = nowParts[0].trim();
    const n = Number((nowParts[1] || '').trim());
    if (Number.isFinite(n) && n > 0) nowSec = n;
    for (const line of dirPart.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const sep = trimmed.lastIndexOf('|');
      if (sep <= 0) continue;
      const name = trimmed.slice(0, sep);
      const mtimeSec = Number(trimmed.slice(sep + 1));
      try {
        assertSafeJobId(name);
      } catch {
        continue;
      }
      const ageSeconds = Number.isFinite(mtimeSec) ? Math.max(0, Math.floor(nowSec - mtimeSec)) : null;
      jobs.push({ id: name, remoteDir: remoteJobDir(name), ageSeconds, mtimeEpoch: mtimeSec });
    }
  }
  return {
    ok: res.status === 0,
    host,
    remoteRoot: REMOTE_ROOT,
    jobsRoot: jobsDir,
    status: res.status,
    jobs,
    memory,
    stderr: res.stderr || '',
  };
}

export function runClean(options = {}, deps = {}) {
  const host = options.host || 'audit-tencent';
  if (!HOST_RE.test(host)) throw new Error(`非法 host ${JSON.stringify(host)}`);
  const olderThanMin = options.olderThanMin ?? 60;
  if (!Number.isInteger(olderThanMin) || olderThanMin < 0) {
    throw new Error(`clean: olderThanMin 必须是非负整数，收到 ${String(olderThanMin)}`);
  }
  const jobsDir = assertSafeJobDirBase(`${REMOTE_ROOT}/jobs`);
  const runner = deps.runner || createSshRunner({ host });
  // 路径写死 /tmp/air1-farm/jobs；杀进程仅限命令行包含 /tmp/air1-farm/jobs/ 且运行超过 15 分钟的 node 进程。
  const script = [
    `jobs_dir=${shellQuote(jobsDir)}`,
    'if [ -d "$jobs_dir" ]; then',
    `  find /tmp/air1-farm/jobs -mindepth 1 -maxdepth 1 -type d -mmin +${olderThanMin} -exec rm -rf -- {} +`,
    'fi',
    'for pid_dir in /proc/[0-9]*; do',
    '  [ -d "$pid_dir" ] || continue',
    '  pid="${pid_dir#/proc/}"',
    '  comm=$(cat "$pid_dir/comm" 2>/dev/null || true)',
    '  case "$comm" in node*) ;; *) continue ;; esac',
    '  cmdline=$(tr "\\000" " " < "$pid_dir/cmdline" 2>/dev/null || true)',
    '  case "$cmdline" in */tmp/air1-farm/jobs/*) ;; *) continue ;; esac',
    '  etimes=$(ps -o etimes= -p "$pid" 2>/dev/null | tr -d " " || echo 0)',
    '  case "$etimes" in ""|*[!0-9]*) continue ;; esac',
    '  if [ "$etimes" -gt 900 ]; then kill -TERM "$pid" 2>/dev/null || true; fi',
    'done',
    'echo CLEAN_DONE',
  ].join('\n');
  const res = runner.runRemoteScript(script, { timeoutMs: 60000 });
  return {
    ok: res.status === 0 && res.stdout.includes('CLEAN_DONE'),
    host,
    jobsRoot: jobsDir,
    olderThanMin,
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

export const runCli = async (argv, deps = {}) => {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    if (err instanceof CliError) {
      deps.stderr?.write(`${err.message}\n`);
      return 2;
    }
    throw err;
  }
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  try {
    if (options.command === 'node-tests') {
      const report = await runNodeTests(options, deps);
      stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return report.ok ? 0 : 1;
    }
    if (options.command === 'static-audit') {
      const report = runStaticAudit(options);
      const outPath = resolveOutPath(options.out, 'static-audit', (deps.nowMs ?? Date.now()));
      writeJsonReport(outPath, report);
      stdout.write(`${JSON.stringify({ ...report, reportPath: outPath }, null, 2)}\n`);
      return report.ok ? 0 : 1;
    }
    if (options.command === 'job-status') {
      const report = runJobStatus(options, deps);
      stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return report.ok ? 0 : 1;
    }
    if (options.command === 'clean') {
      const report = runClean(options, deps);
      stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return report.ok ? 0 : 1;
    }
    stderr.write(`未知子命令 ${options.command}\n`);
    return 2;
  } catch (err) {
    stderr.write(`air-farm 执行失败: ${err && err.message ? err.message : String(err)}\n`);
    return 1;
  }
};

export async function main(argv = process.argv.slice(2)) {
  const code = await runCli(argv);
  process.exitCode = code;
  return code;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  main();
}
