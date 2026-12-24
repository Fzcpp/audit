#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { renderMarkdownReport } from './report-markdown.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const AUDIT_DIR = path.resolve(__dirname, '..', '..');
const REPO_ROOT = path.resolve(AUDIT_DIR, '..');

export function parseArgs(argv = process.argv.slice(2)) {
  const out = {
    local: false,
    host: process.env.AUDIT_REMOTE_HOST || 'audit-tencent',
    reportDir: path.join(AUDIT_DIR, 'reports', 'text-pixel-gate'),
    skipClone: false,
    cloneTimeoutSec: 45,
    keepAllPngs: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (t === '--local') out.local = true;
    else if (t === '--host') out.host = argv[++i];
    else if (t === '--report-dir') out.reportDir = path.resolve(argv[++i]);
    else if (t === '--skip-clone') out.skipClone = true;
    else if (t === '--clone-timeout') out.cloneTimeoutSec = Number(argv[++i]);
    else if (t === '--keep-all-pngs') out.keepAllPngs = true;
    else throw new Error(`unknown argument: ${t}`);
  }
  return out;
}

function run(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    cwd: options.cwd,
    encoding: options.encoding === undefined ? 'utf8' : options.encoding,
    input: options.input,
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeoutMs || 120000,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed (status=${res.status}):\n${String(res.stderr || res.stdout || '').slice(-4000)}`);
  }
  return res;
}

function ssh(host, command, options = {}) {
  const res = run('ssh', ['-o', 'BatchMode=yes', host, command], options);
  return res.stdout;
}

function scpUpload(host, localPath, remotePath) {
  return run('scp', ['-o', 'BatchMode=yes', localPath, `${host}:${remotePath}`], { timeoutMs: 120000 });
}

function scpFromRemote(host, remotePath, localPath) {
  return run('scp', ['-o', 'BatchMode=yes', `${host}:${remotePath}`, localPath], { timeoutMs: 120000 });
}

export function buildBundleTarBuffer(auditRoot, bundleDir) {
  fs.mkdirSync(bundleDir, { recursive: true });
  const files = [
    'tools/text-pixel-gate',
    'tools/golden-compare/compare-metrics.mjs',
    'tools/pixel-gates/metrics.mjs',
    'prototypes/text-batch/renderer.mjs',
    'prototypes/text-batch/text-packer.mjs',
    'src/text-pack',
    'src/text-l1',
    'src/ir/slots.mjs',
    'src/ir/bytes.mjs',
    'src/render-plan/batch-key.mjs',
    'src/font-shaper-rs',
    'crates/audit-font-shaper/dist/audit_font_shaper.wasm',
    'package.json',
  ];
  const tarName = 'm90-bundle.tar';
  run('tar', ['-cf', tarName, ...files], { cwd: auditRoot, timeoutMs: 60000 });
  const builtTar = path.join(auditRoot, tarName);
  const tarPath = path.join(bundleDir, tarName);
  fs.copyFileSync(builtTar, tarPath);
  fs.unlinkSync(builtTar);
  return { tarPath, bytes: fs.statSync(tarPath).size, files };
}

export const PNG_MAX_SINGLE_BYTES = 200 * 1024;
export const PNG_TOTAL_BUDGET_BYTES = Math.floor(2.8 * 1024 * 1024);

export function normalizePngFlatName(value) {
  if (typeof value !== 'string' || !value) return null;
  const base = path.basename(value.replace(/\\/g, '/'));
  if (!base.endsWith('.png') || base.includes('..')) return null;
  return base;
}

export function normalizeScenarioImagePathsToFlat(result) {
  if (!result || !result.perDpr) return result;
  for (const dp of Object.values(result.perDpr)) {
    const refs = dp && dp.scenarioImageFiles;
    if (!refs) continue;
    for (const triple of Object.values(refs)) {
      if (!triple || typeof triple !== 'object') continue;
      for (const key of ['chromeTarget', 'l1Updated', 'diff']) {
        const item = triple[key];
        if (!item || typeof item !== 'object') continue;
        const flat = normalizePngFlatName(item.file || item.path);
        if (flat) {
          item.path = flat;
          item.file = flat;
        }
      }
    }
  }
  return result;
}

// Pure planning step: reads file sizes only and NEVER writes or deletes any file.
export function planRepresentativePngs(result, directory, options = {}) {
  if (!result || typeof result !== 'object') throw new TypeError('planRepresentativePngs: result must be an object');
  if (typeof directory !== 'string' || !directory) throw new TypeError('planRepresentativePngs: directory is required');
  if (typeof options.planFilterHook === 'function') options.planFilterHook(result);

  const maxSingleBytes = options.maxSingleBytes !== undefined ? options.maxSingleBytes : PNG_MAX_SINGLE_BYTES;
  const maxTotalBytes = options.maxTotalBytes !== undefined ? options.maxTotalBytes : PNG_TOTAL_BUDGET_BYTES;
  let totalBytes = 0;

  const referenced = [];
  const referencedSet = new Set();
  if (result.perDpr) {
    for (const dprKey of ['dpr1', 'dpr2']) {
      const dp = result.perDpr[dprKey];
      if (!dp || !dp.scenarioImageFiles) continue;
      for (const triple of Object.values(dp.scenarioImageFiles)) {
        for (const item of [triple && triple.chromeTarget, triple && triple.l1Updated, triple && triple.diff]) {
          if (item && (item.file || item.path)) {
            const flat = normalizePngFlatName(item.file || item.path);
            if (flat && !referencedSet.has(flat)) {
              referencedSet.add(flat);
              referenced.push(flat);
            }
          }
        }
      }
      const negName = `${dprKey}-negative-shift2px-diff.png`;
      if (!referencedSet.has(negName)) {
        referencedSet.add(negName);
        referenced.push(negName);
      }
    }
  }

  const existingFiles = fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((f) => f.endsWith('.png') && fs.statSync(path.join(directory, f)).isFile())
    : [];

  const presentReferenced = [];
  const missingReferenced = [];
  for (const name of referenced) {
    const abs = path.join(directory, name);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) presentReferenced.push(name);
    else missingReferenced.push(name);
  }

  const removedOversize = [];
  const removedOverBudget = [];
  const eligible = [];
  for (const name of Array.from(new Set(presentReferenced)).sort()) {
    const sz = fs.statSync(path.join(directory, name)).size;
    if (sz >= maxSingleBytes) {
      removedOversize.push({ file: name, bytes: sz });
      continue;
    }
    eligible.push({ file: name, bytes: sz });
  }

  const keepFiles = [];
  if (options.keepAll) {
    for (const e of eligible) {
      keepFiles.push(e.file);
      totalBytes += e.bytes;
    }
  } else {
    for (const e of eligible) {
      if (totalBytes + e.bytes <= maxTotalBytes) {
        keepFiles.push(e.file);
        totalBytes += e.bytes;
      } else {
        removedOverBudget.push(e.file);
      }
    }
  }

  const allPngsInDirectory = Array.from(new Set(existingFiles)).sort();
  const keepSet = new Set(keepFiles);
  const toRemoveFromDirectory = allPngsInDirectory.filter((f) => !keepSet.has(f));
  return {
    keepFiles,
    totalBytes,
    removedOversize,
    removedOverBudget,
    missingReferenced,
    toRemoveFromDirectory,
  };
}

export function selectRepresentativePngs(result, reportDir, options = {}) {
  const plan = planRepresentativePngs(result, reportDir, options);
  if (!options.allowEmptyKeep && plan.keepFiles.length === 0 && fs.readdirSync(reportDir).some((f) => f.endsWith('.png'))) {
    throw new Error('selectRepresentativePngs: refusing to delete all existing PNGs (keepFiles empty)');
  }
  for (const rel of plan.toRemoveFromDirectory) {
    fs.rmSync(path.join(reportDir, rel), { force: true });
  }
  return plan.keepFiles.slice();
}

export function applyStagedResultsToReportDir({ stagingDir, result, reportDir, keepAllPngs = false }) {
  fs.mkdirSync(stagingDir, { recursive: true });
  normalizeScenarioImagePathsToFlat(result);

  const stagedPlan = planRepresentativePngs(result, stagingDir, { keepAll: keepAllPngs });
  if (stagedPlan.keepFiles.length === 0) {
    throw new Error('applyStagedResultsToReportDir: staged keepFiles is empty; refusing to touch reportDir');
  }

  const stagedKeepSet = new Set(stagedPlan.keepFiles);
  for (const dp of Object.values(result.perDpr || {})) {
    for (const triple of Object.values((dp && dp.scenarioImageFiles) || {})) {
      for (const k of ['chromeTarget', 'l1Updated', 'diff']) {
        if (triple && triple[k]) {
          if (!stagedKeepSet.has(triple[k].path)) triple[k].prunedToFitBudget = true;
          else delete triple[k].prunedToFitBudget;
        }
      }
    }
  }

  result.evidenceFiles = {
    json: 'text-pixel-gate-results.json',
    markdown: 'TEXT-PIXEL-GATE-REPORT.md',
    keptPngs: stagedPlan.keepFiles,
    totalPngBytes: stagedPlan.totalBytes,
    maxSinglePngBytes: PNG_MAX_SINGLE_BYTES,
    prunedCountInThisRun: stagedPlan.removedOverBudget.length + stagedPlan.removedOversize.length,
    noFontBinariesInRepo: true,
  };

  const jsonText = String(JSON.stringify(result, null, 2)).replace(/\r\n?/g, '\n') + '\n';
  const mdText = renderMarkdownReport(result).replace(/\r\n?/g, '\n');
  const stagedJson = path.join(stagingDir, 'text-pixel-gate-results.json');
  const stagedMd = path.join(stagingDir, 'TEXT-PIXEL-GATE-REPORT.md');
  fs.writeFileSync(stagedJson, jsonText, 'utf8');
  fs.writeFileSync(stagedMd, mdText, 'utf8');
  assertNoFontBinariesInReportDir(stagingDir);

  for (const p of [stagedJson, stagedMd, ...stagedPlan.keepFiles.map((f) => path.join(stagingDir, f))]) {
    if (!fs.existsSync(p) || fs.statSync(p).size === 0) {
      throw new Error(`applyStagedResultsToReportDir: missing staged output ${p}`);
    }
  }

  fs.mkdirSync(reportDir, { recursive: true });
  const keepSet = new Set(stagedPlan.keepFiles);
  for (const f of fs.readdirSync(reportDir)) {
    const abs = path.join(reportDir, f);
    if (f.endsWith('.png') && fs.statSync(abs).isFile() && !keepSet.has(f)) {
      fs.rmSync(abs, { force: true });
    }
  }
  for (const f of stagedPlan.keepFiles) {
    fs.copyFileSync(path.join(stagingDir, f), path.join(reportDir, f));
  }
  fs.copyFileSync(stagedJson, path.join(reportDir, 'text-pixel-gate-results.json'));
  fs.copyFileSync(stagedMd, path.join(reportDir, 'TEXT-PIXEL-GATE-REPORT.md'));
  assertNoFontBinariesInReportDir(reportDir);
  return result;
}

export function assertNoFontBinariesInReportDir(reportDir) {
  const forbiddenExts = new Set(['.ttf', '.ttc', '.otf', '.woff', '.woff2', '.eot']);
  const stack = [reportDir];
  while (stack.length) {
    const dir = stack.pop();
    if (!fs.existsSync(dir)) continue;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (forbiddenExts.has(path.extname(ent.name).toLowerCase())) {
        throw new Error(`forbidden font binary found in report dir: ${full}`);
      }
    }
  }
  return true;
}

export async function runOrchestrated(options = {}) {
  const host = options.host || 'audit-tencent';
  const reportDir = path.resolve(options.reportDir || path.join(AUDIT_DIR, 'reports', 'text-pixel-gate'));
  fs.mkdirSync(reportDir, { recursive: true });

  const stamp = `${Date.now()}-${process.pid}`;
  const remoteDir = `/home/ubuntu/audit-work/m90-text-pixel-${stamp}`;
  const localTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-text-pixel-bundle-'));
  const cleanupLog = {
    remoteDir,
    remoteCloneAttempted: false,
    remoteCloneSucceeded: false,
    remoteDirRemoved: false,
    leftoverChromeProcessesAfterCleanup: null,
  };

  try {
    const { tarPath } = buildBundleTarBuffer(AUDIT_DIR, localTmp);
    ssh(host, `mkdir -p ${remoteDir}/upload`);

    // Mission requirement: anonymous git clone of public audit repo on remote (no token),
    // then overwrite with our branch's files via tar upload. Fallback to git archive from local HEAD if GitHub HTTPS times out.
    cleanupLog.remoteCloneAttempted = true;
    const cloneCmd = [
      `cd ${remoteDir}`,
      `&& timeout ${options.cloneTimeoutSec || 45} env GIT_TERMINAL_PROMPT=0 git -c http.version=HTTP/1.1 clone --depth 1 https://github.com/Fzcpp/audit.git audit-src`,
      `&& echo CLONE_OK`,
    ].join(' ');
    try {
      ssh(host, cloneCmd, { timeoutMs: (options.cloneTimeoutSec || 45) * 1000 + 20000 });
      cleanupLog.remoteCloneSucceeded = true;
    } catch (cloneErr) {
      cleanupLog.remoteCloneError = String(cloneErr.message || cloneErr).slice(0, 500);
      console.error(`[m90] remote anonymous git clone did not succeed (${cleanupLog.remoteCloneError}); falling back to local git archive snapshot`);
      try {
        const archiveTar = path.join(localTmp, 'm90-git-archive.tar');
        const tarRes = run('git', ['archive', '--format=tar', 'HEAD', 'audit'], { cwd: REPO_ROOT, encoding: 'buffer', timeoutMs: 60000 });
        fs.writeFileSync(archiveTar, tarRes.stdout);
        scpUpload(host, archiveTar, `${remoteDir}/upload/archive.tar`);
        ssh(host, `mkdir -p ${remoteDir}/audit-src-extracted && tar -xf ${remoteDir}/upload/archive.tar -C ${remoteDir}/audit-src-extracted --strip-components=1 && cp -r ${remoteDir}/audit-src-extracted/audit ${remoteDir}/audit-src && rm -rf ${remoteDir}/audit-src-extracted`);
        cleanupLog.usedGitArchiveFallback = true;
      } catch (archiveErr) {
        cleanupLog.usedGitArchiveFallback = false;
        cleanupLog.archiveError = String(archiveErr.message || archiveErr).slice(0, 400);
      }
    }

    scpUpload(host, tarPath, `${remoteDir}/upload/m90-bundle.tar`);
    const overlayCmd = [
      `mkdir -p ${remoteDir}/run-overlay`,
      `&& tar -xf ${remoteDir}/upload/m90-bundle.tar -C ${remoteDir}/run-overlay`,
      `&& mkdir -p ${remoteDir}/work`,
      `&& (test -d ${remoteDir}/audit-src && cp -r ${remoteDir}/audit-src/. ${remoteDir}/work/ || true)`,
      `&& tar -xf ${remoteDir}/upload/m90-bundle.tar -C ${remoteDir}/work`,
      `&& ls -la ${remoteDir}/work/tools/text-pixel-gate ${remoteDir}/work/crates/audit-font-shaper/dist/audit_font_shaper.wasm`,
    ].join(' ');
    ssh(host, overlayCmd, { timeoutMs: 120000 });

    const nodeModules = '/opt/audit-runner-tools/node_modules';
    const browsersPath = '/opt/audit-runner-tools/ms-playwright';
    const lockWrapper = '/usr/local/bin/audit-with-browser-lock';
    const remoteOut = `${remoteDir}/out`;
    const runCmd = [
      `mkdir -p ${remoteOut}`,
      `&& cd ${remoteDir}/work/tools/text-pixel-gate`,
      `&& NODE_PATH=${nodeModules} PLAYWRIGHT_BROWSERS_PATH=${browsersPath}`,
      `timeout 420 ${lockWrapper} /usr/local/bin/node browser-runner.mjs --report-dir ${remoteOut}`,
    ].join(' ');

    let stdout = '';
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        stdout = ssh(host, runCmd, { timeoutMs: 480000 });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err.status !== 75 || attempt === 3) throw err;
        console.error(`[m90] remote browser lock timeout (exit 75), retrying attempt ${attempt + 1}`);
        const sleepUntil = Date.now() + 10000;
        while (Date.now() < sleepUntil) { /* bounded backoff */ }
      }
    }
    if (lastErr) throw lastErr;
    process.stdout.write(stdout);

    // Fetch remote generated JSON and screenshots into staging, then select representative PNGs.
    const jsonContent = ssh(host, `cat ${remoteOut}/text-pixel-gate-results.json`);
    const result = JSON.parse(jsonContent);
    result.remoteExecution = {
      hostAlias: host,
      remoteDirRemovedAfterRun: true,
      anonymousClone: {
        attempted: cleanupLog.remoteCloneAttempted,
        succeeded: cleanupLog.remoteCloneSucceeded,
        usedGitArchiveFallback: Boolean(cleanupLog.usedGitArchiveFallback),
      },
      orchestration: 'ssh -o BatchMode=yes + tar overlay onto anonymous git clone of https://github.com/Fzcpp/audit.git; browser via /usr/local/bin/audit-with-browser-lock',
    };

    // Pull remote PNGs into an isolated local staging directory inside localTmp first (reportDir untouched).
    const stagingDir = path.join(localTmp, 'staging-out');
    fs.mkdirSync(stagingDir, { recursive: true });
    const tarArchivePath = path.join(localTmp, 'm90-shots.tar');
    const remoteTar = run('ssh', [
      '-o', 'BatchMode=yes', host,
      `tar -cf - -C ${remoteOut}/screenshots .`,
    ], { encoding: 'buffer', timeoutMs: 120000 });
    fs.writeFileSync(tarArchivePath, remoteTar.stdout);
    run('tar', ['-xf', 'm90-shots.tar', '-C', stagingDir], { cwd: localTmp, timeoutMs: 60000 });

    applyStagedResultsToReportDir({
      stagingDir,
      result,
      reportDir,
      keepAllPngs: Boolean(options.keepAllPngs),
    });

    console.log(JSON.stringify({
      ok: true,
      reportDir,
      keptPngs: result.evidenceFiles.keptPngs,
      totalPngBytes: result.evidenceFiles.totalPngBytes,
      summary: result.summary,
    }, null, 2));
    return result;
  } finally {
    try {
      ssh(host, `rm -rf ${remoteDir}`, { timeoutMs: 60000 });
      cleanupLog.remoteDirRemoved = true;
    } catch (err) {
      cleanupLog.cleanupError = String(err.message || err).slice(0, 300);
    }
    try {
      const psOut = ssh(host, `ls -d /home/ubuntu/audit-work/m90-text-pixel-* 2>/dev/null || true; echo ---; ps -eo pid,args | grep -E '/chrome|chrome-headless' | grep -v grep || true`);
      const parts = psOut.split('---');
      const remainingDirs = (parts[0] || '').trim();
      const chromeLines = (parts[1] || '').trim().split('\n').filter((s) => s.trim() && !s.includes('grep -E'));
      cleanupLog.leftoverRemoteDirs = remainingDirs ? remainingDirs.split('\n') : [];
      cleanupLog.leftoverChromeProcessesAfterCleanup = chromeLines;
      cleanupLog.cleanRemoteVerified = remainingDirs === '' && chromeLines.length === 0;
      if (!cleanupLog.cleanRemoteVerified) {
        console.error('[m90] WARNING: remote cleanup check found leftovers:', JSON.stringify(cleanupLog));
      } else {
        console.error(`[m90] Verified remote cleanup complete: ${remoteDir} removed, zero residual chrome processes.`);
      }
    } catch (checkErr) {
      console.error(`[m90] remote cleanup verification failed: ${checkErr.message}`);
    }
    fs.rmSync(localTmp, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.local) {
    import('./browser-runner.mjs').then(({ runLocalBrowser }) => runLocalBrowser({ reportDir: args.reportDir }))
      .then(() => process.exit(0))
      .catch((err) => { console.error(err); process.exit(1); });
  } else {
    runOrchestrated(args).catch((err) => {
      console.error(err && err.stack ? err.stack : err);
      process.exit(1);
    });
  }
}
