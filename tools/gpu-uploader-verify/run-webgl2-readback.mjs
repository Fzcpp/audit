#!/usr/bin/env node
// Orchestrates real WebGL2 getBufferSubData readback verification on Tencent Cloud.
//
// Discipline:
//  - Never starts a local browser. Chromium runs ONLY on audit-tencent over SSH (BatchMode=yes).
//  - Runs inside /usr/local/bin/audit-with-browser-lock with AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900.
//  - Chromium executable /opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome
//    with args ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'].
//  - Playwright resolved from /opt/audit-runner-tools/node_modules inside remote-worker.mjs.
//  - Remote work dir created with `mktemp -d` under ~/audit-work and always `rm -rf` cleaned in finally,
//    with post-cleanup check confirming directory removed and no leftover Chromium processes from this run.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_ROOT = path.resolve(HERE, '..', '..');

export const DEFAULT_OUT = path.join(AUDIT_ROOT, 'reports', 'gpu-uploader', 'webgl2-readback-verify.json');

const UPLOAD_FILES = [
  'src/gpu-uploader/state-cache.mjs',
  'src/gpu-uploader/buffer-uploader.mjs',
  'src/gpu-uploader/renderer-stats.mjs',
  'src/gpu-uploader/index.mjs',
  'tools/gpu-uploader-verify/browser-scenario.mjs',
  'tools/gpu-uploader-verify/remote-worker.mjs',
];

export const HOST_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function takeValue(argv, i, flag) {
  const value = argv[i + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

export function parseArgs(argv) {
  const opts = { host: 'audit-tencent', out: DEFAULT_OUT, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--host') { opts.host = takeValue(argv, i, a); i += 1; }
    else if (a.startsWith('--host=')) opts.host = a.slice('--host='.length);
    else if (a === '--out') { opts.out = takeValue(argv, i, a); i += 1; }
    else if (a.startsWith('--out=')) opts.out = a.slice('--out='.length);
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (typeof opts.out !== 'string' || opts.out.trim() === '') {
    throw new Error('--out requires a non-empty path');
  }
  if (!opts.help && (typeof opts.host !== 'string' || !HOST_ALIAS_PATTERN.test(opts.host))) {
    throw new Error(`Invalid SSH host alias: ${opts.host}`);
  }
  return opts;
}

export const REQUIRED_LAUNCH_ARGS = Object.freeze([
  '--no-sandbox',
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
]);
export const REQUIRED_CHROMIUM_EXECUTABLE = '/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome';
export const REQUIRED_BROWSER_LOCK_TIMEOUT_SEC = 900;

function sectionPasses(result) {
  const sections = result && result.sections;
  if (!sections || typeof sections !== 'object') return false;
  return sections.instanceVbo?.pass === true
    && sections.orderVbo?.pass === true
    && sections.vaoDrawAcrossGrowth?.pass === true
    && sections.multiContextAndContextLoss?.pass === true
    && (sections.instanceVbo.glErrors === undefined
      || (Array.isArray(sections.instanceVbo.glErrors) && sections.instanceVbo.glErrors.every((code) => code === 0)));
}

export function evaluateRemoteWorkerPass(raw) {
  try {
    if (!raw || typeof raw !== 'object') return false;
    if (raw.pass !== true) return false;
    if (!raw.result || raw.result.pass !== true) return false;
    if (!sectionPasses(raw.result)) return false;
    if (raw.fatalError !== null) return false;
    if (!Array.isArray(raw.pageErrors) || raw.pageErrors.length !== 0) return false;
    if (!Array.isArray(raw.consoleErrors) || raw.consoleErrors.length !== 0) return false;
    if (raw.browserProcessExitedAfterClose !== true) return false;
    if (!Array.isArray(raw.browserProcessPids) || raw.browserProcessPids.length === 0) return false;
    if (!raw.browserProcessPids.every((pid) => Number.isInteger(pid) && pid > 0)) return false;
    if (!Array.isArray(raw.remainingBrowserProcessPidsAfterClose) || raw.remainingBrowserProcessPidsAfterClose.length !== 0) return false;
    const env = raw.environment;
    if (!env || typeof env !== 'object') return false;
    if (env.browserLockTimeoutSec !== REQUIRED_BROWSER_LOCK_TIMEOUT_SEC) return false;
    if (env.chromiumExecutable !== REQUIRED_CHROMIUM_EXECUTABLE) return false;
    if (!Array.isArray(env.chromiumLaunchArgs)) return false;
    if (!REQUIRED_LAUNCH_ARGS.every((arg) => env.chromiumLaunchArgs.includes(arg))) return false;
    const unmasked = raw.result.gpu?.unmaskedRenderer;
    if (typeof unmasked !== 'string' || !unmasked.includes('ANGLE')) return false;
    return true;
  } catch {
    return false;
  }
}

export function heapAllocSummaryIsConsistent(summary) {
  try {
    if (!summary || typeof summary !== 'object') return false;
    const reductions = summary.reductions;
    if (!reductions || typeof reductions !== 'object' || Object.keys(reductions).length === 0) return false;
    for (const entry of Object.values(reductions)) {
      if (!entry || typeof entry !== 'object') return false;
      const { beforeHeapBytesPerOp: before, afterHeapBytesPerOp: after, reductionPercent, meets40PercentTarget } = entry;
      if (!Number.isFinite(before) || !Number.isFinite(after) || !(before > 0) || !(after >= 0)) return false;
      const recomputed = Number(((1 - after / before) * 100).toFixed(2));
      if (reductionPercent !== recomputed) return false;
      if (meets40PercentTarget !== ((1 - after / before) >= 0.4)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function runCmd(cmd, args, timeoutMs = 60000) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    exitCode: res.status,
    signal: res.signal || null,
    error: res.error ? String(res.error.message || res.error) : null,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
  };
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function queryChromePids(host) {
  const r = runCmd('ssh', [
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host,
    "pgrep -f '/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome' || true",
  ], 30000);
  if (r.exitCode !== 0) return [];
  return r.stdout.split(/\s+/).map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).map(Number);
}

function loadHeapAllocSummary() {
  const p = path.join(AUDIT_ROOT, 'reports', 'gpu-uploader', 'heap-alloc-bench.json');
  if (!fs.existsSync(p)) return null;
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8').replace(/\r\n?/g, '\n'));
    return {
      sourceReport: 'reports/gpu-uploader/heap-alloc-bench.json',
      generatedAt: j.generatedAt,
      nodeVersion: j.nodeVersion,
      platform: j.platform,
      method: j.method,
      baselineRef: j.baselineRef,
      reductions: j.results ? j.results.reductions : null,
      logicalModelVerification: j.results ? j.results.logicalModelVerification : null,
      environmentNote: 'Heap allocation figures measured locally on Node with --expose-gc --max-semi-space-size=32 (non-recording escape-sink GL stub); WebGL2 readback results measured remotely on audit-tencent Chromium.',
    };
  } catch {
    return null;
  }
}

export async function runWebGL2ReadbackVerify(options = {}) {
  const host = options.host === undefined ? 'audit-tencent' : options.host;
  if (typeof host !== 'string' || !HOST_ALIAS_PATTERN.test(host)) {
    throw new Error(`Invalid SSH host alias: ${host}`);
  }
  const log = options.onLog || ((line) => console.error(line));
  const startedAt = new Date().toISOString();

  const localStage = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-uploader-verify-stage-'));
  const sourceSha256 = {};
  for (const rel of UPLOAD_FILES) {
    const srcAbs = path.join(AUDIT_ROOT, rel);
    const dstAbs = path.join(localStage, rel);
    fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
    fs.copyFileSync(srcAbs, dstAbs);
    sourceSha256[rel] = sha256File(dstAbs);
  }

  let remoteDir = null;
  let raw = null;
  let scpRawResult = null;
  let remoteScriptExitCode = null;
  let remoteStdout = '';
  let remoteStderr = '';
  const preChromePids = [];
  let postChromePids = [];
  let cleanupInfo = {
    remoteDir: null,
    remoteDirCreated: false,
    rmRfExitCode: null,
    remoteTmpDirRemoved: false,
    preRunChromePids: [],
    postRunChromePids: [],
    leftoverChromePidsFromRun: [],
    leftoverChromeCountFromRun: 0,
  };

  try {
    const pre = runCmd('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host, 'echo ok'], 30000);
    if (pre.exitCode !== 0 || pre.stdout !== 'ok') {
      throw new Error(`SSH precheck to ${host} failed: exit=${pre.exitCode} stderr=${pre.stderr}`);
    }

    const mk = runCmd('ssh', [
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host,
      'mkdir -p "$HOME/audit-work" && mktemp -d "$HOME/audit-work/gpu-uploader-verify-XXXXXX"',
    ], 30000);
    if (mk.exitCode !== 0 || !/^\/home\/[A-Za-z0-9_-]+\/audit-work\/gpu-uploader-verify-[A-Za-z0-9]+$/.test(mk.stdout)) {
      throw new Error(`Unexpected remote mktemp result: exit=${mk.exitCode} stdout=${mk.stdout} stderr=${mk.stderr}`);
    }
    remoteDir = mk.stdout;
    cleanupInfo.remoteDir = remoteDir;
    cleanupInfo.remoteDirCreated = true;
    log(`[gpu-uploader-verify] remote temp dir: ${remoteDir}`);

    preChromePids.push(...queryChromePids(host));
    cleanupInfo.preRunChromePids = preChromePids.slice();

    const mkdirRel = runCmd('ssh', [
      '-o', 'BatchMode=yes', host,
      `mkdir -p '${remoteDir}/src/gpu-uploader' '${remoteDir}/tools/gpu-uploader-verify'`,
    ], 30000);
    if (mkdirRel.exitCode !== 0) throw new Error(`Remote mkdir failed: ${mkdirRel.stderr}`);

    for (const rel of UPLOAD_FILES) {
      const remoteTarget = `${host}:${remoteDir}/${rel}`;
      const scp = runCmd('scp', ['-q', '-o', 'BatchMode=yes', path.join(localStage, rel), remoteTarget], 120000);
      if (scp.exitCode !== 0) throw new Error(`scp failed for ${rel}: ${scp.stderr}`);
    }

    const remoteCmd = [
      'export AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900',
      'export PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright',
      'export NODE_PATH=/opt/audit-runner-tools/node_modules',
      `/usr/local/bin/audit-with-browser-lock timeout 600 /usr/local/bin/node '${remoteDir}/tools/gpu-uploader-verify/remote-worker.mjs' '${remoteDir}' '${remoteDir}/raw.json'`,
    ].join(' && ');

    log('[gpu-uploader-verify] running Chromium + WebGL2 readback inside audit-with-browser-lock ...');
    const exec = runCmd('ssh', [
      '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', host, remoteCmd,
    ], 780000);
    remoteScriptExitCode = exec.exitCode;
    remoteStdout = exec.stdout;
    remoteStderr = exec.stderr;

    scpRawResult = runCmd('scp', [
      '-q', '-o', 'BatchMode=yes', `${host}:${remoteDir}/raw.json`, path.join(localStage, 'raw.json'),
    ], 120000);
    if (scpRawResult.exitCode === 0) {
      raw = JSON.parse(fs.readFileSync(path.join(localStage, 'raw.json'), 'utf8').replace(/\r\n?/g, '\n'));
    }
  } finally {
    if (remoteDir) {
      const rm = runCmd('ssh', ['-o', 'BatchMode=yes', host, `rm -rf -- '${remoteDir}'`], 30000);
      cleanupInfo.rmRfExitCode = rm.exitCode;
      const check = runCmd('ssh', ['-o', 'BatchMode=yes', host, `if [ -e '${remoteDir}' ]; then echo present; else echo absent; fi`], 30000);
      cleanupInfo.remoteTmpDirRemoved = check.exitCode === 0 && check.stdout === 'absent';
      postChromePids = queryChromePids(host);
      cleanupInfo.postRunChromePids = postChromePids.slice();
      const preSet = new Set(preChromePids);
      cleanupInfo.sharedHostNewPgrepPids = postChromePids.filter((pid) => !preSet.has(pid));
      const exactLeftover = raw && Array.isArray(raw.remainingBrowserProcessPidsAfterClose)
        ? raw.remainingBrowserProcessPidsAfterClose
        : [];
      log(`[gpu-uploader-verify] cleaned remote dir (${cleanupInfo.remoteTmpDirRemoved ? 'removed' : 'STILL PRESENT'}), leftover run-chromium PIDs=${exactLeftover.length} (shared-host pgrep delta=${cleanupInfo.sharedHostNewPgrepPids.length})`);
    }
    fs.rmSync(localStage, { recursive: true, force: true });
  }

  const finishedAt = new Date().toISOString();
  const heapAllocBenchmark = loadHeapAllocSummary();
  const remoteWorkerPass = evaluateRemoteWorkerPass(raw);
  // Exact per-run Chromium process cleanup is attributed via CDP-tracked browser process PIDs
  // (the host is shared, so pgrep PID-set diffs can include other workers' concurrent browsers).
  const runChromeLeftoverCount = raw && Array.isArray(raw.remainingBrowserProcessPidsAfterClose)
    ? raw.remainingBrowserProcessPidsAfterClose.length
    : 1;
  cleanupInfo.sharedHostPgrepNote = 'preRun/postRun chrome PIDs from pgrep on shared host may include other agents browsers outside this run; exact per-run Chromium cleanup is verified via CDP browser process PIDs below.';
  cleanupInfo.runChromiumPidsTracked = raw && Array.isArray(raw.browserProcessPids) ? raw.browserProcessPids : [];
  cleanupInfo.leftoverChromiumPidsFromRunExact = raw && Array.isArray(raw.remainingBrowserProcessPidsAfterClose) ? raw.remainingBrowserProcessPidsAfterClose : null;
  cleanupInfo.leftoverChromeCountFromRun = runChromeLeftoverCount;
  cleanupInfo.leftoverChromePidsFromRun = cleanupInfo.leftoverChromiumPidsFromRunExact || [];
  const cleanupPass = Boolean(
    cleanupInfo.remoteDirCreated
    && cleanupInfo.rmRfExitCode === 0
    && cleanupInfo.remoteTmpDirRemoved
    && cleanupInfo.leftoverChromeCountFromRun === 0
  );
  const overallPass = Boolean(
    remoteWorkerPass
    && remoteScriptExitCode === 0
    && cleanupPass
    && heapAllocSummaryIsConsistent(heapAllocBenchmark),
  );

  return {
    mission: 'M110 (M111) GPU uploader VBO growth retention & real WebGL2 getBufferSubData readback verification',
    generatedAt: finishedAt,
    startedAt,
    pass: overallPass,
    environmentNote: `【实测】环境说明：在腾讯云 audit-tencent（${raw && raw.environment ? raw.environment.remoteOs : 'Linux x86_64'}）上，通过 ssh -o BatchMode=yes 传输未改写的 src/gpu-uploader/*.mjs 源码，在 audit-with-browser-lock（AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900）串行锁内启动真实 Chromium ${raw && raw.environment ? raw.environment.chromiumVersion : ''}（executablePath=${raw && raw.environment ? raw.environment.chromiumExecutable : ''}，launch args=${JSON.stringify(raw && raw.environment ? raw.environment.chromiumLaunchArgs : [])}），Playwright ${raw && raw.environment ? raw.environment.playwrightVersion : ''} 来自 /opt/audit-runner-tools/node_modules；GPU/ANGLE 渲染器为 SwiftShader 软件渲染。页面内通过 loopback HTTP 加载原生 ES 模块（无打包重写），执行 gl.getBufferSubData 全字节读回逐字节比对、instrumentGL 调用计数与 VAO 实际绘制验证。`,
    evidenceScopeNote: '证据边界：本报告是 src/gpu-uploader（buffer-uploader / state-cache / instrumentGL）模块级真 WebGL2 功能正确性与上传调用形态实证，不是 M1 全链路组装正式窗，也不作为 windowValid=true 性能计时基线。heapBytesPerOp 为本地 Node（--expose-gc --max-semi-space-size=32）非录制 GL 桩实测。',
    environmentSummary: raw ? raw.environment : null,
    cleanup: cleanupInfo,
    remoteExecution: {
      hostAlias: host,
      remoteScriptExitCode,
      scpRawExitCode: scpRawResult ? scpRawResult.exitCode : null,
      stdoutTail: remoteStdout.split('\n').slice(-20),
      stderrTail: remoteStderr.split('\n').slice(-30),
    },
    sourceSha256,
    remoteWorker: raw,
    heapAllocBenchmark,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node tools/gpu-uploader-verify/run-webgl2-readback.mjs [--host audit-tencent] [--out reports/gpu-uploader/webgl2-readback-verify.json]');
    process.exit(0);
  }
  runWebGL2ReadbackVerify({ host: opts.host })
    .then((report) => {
      const outPath = path.resolve(opts.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      console.log(JSON.stringify({
        outPath,
        pass: report.pass,
        chromiumVersion: report.environmentSummary ? report.environmentSummary.chromiumVersion : null,
        unmaskedRenderer: report.remoteWorker && report.remoteWorker.result ? report.remoteWorker.result.gpu.unmaskedRenderer : null,
        cleanup: report.cleanup,
      }, null, 2));
      process.exit(report.pass ? 0 : 1);
    })
    .catch((err) => {
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    });
}
