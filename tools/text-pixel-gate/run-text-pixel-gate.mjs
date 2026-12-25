#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { renderMarkdownReport } from './report-markdown.mjs';
import { normalizeSceneDefinitions, resolveDprList } from './slot-geometry.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const AUDIT_DIR = path.resolve(__dirname, '..', '..');
const REPO_ROOT = path.resolve(AUDIT_DIR, '..');

function requireNextArg(argv, i, flag) {
  const v = argv[i + 1];
  if (v === undefined) throw new Error(`${flag} requires a value`);
  return v;
}

export function parseArgs(argv = process.argv.slice(2)) {
  const out = {
    local: false,
    host: process.env.AUDIT_REMOTE_HOST || 'audit-tencent',
    reportDir: path.join(AUDIT_DIR, 'reports', 'text-pixel-gate'),
    skipClone: false,
    cloneTimeoutSec: 45,
    keepAllPngs: false,
    dprs: [1, 2],
    scenes: null,
    sceneFile: null,
    appendScenes: false,
    includeBoundaryFixtures: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (t === '--local') out.local = true;
    else if (t === '--include-boundary-fixtures') out.includeBoundaryFixtures = true;
    else if (t === '--host') out.host = requireNextArg(argv, i++, t);
    else if (t === '--report-dir') out.reportDir = path.resolve(requireNextArg(argv, i++, t));
    else if (t === '--skip-clone') out.skipClone = true;
    else if (t === '--clone-timeout') {
      const n = Number(requireNextArg(argv, i++, t));
      if (!Number.isFinite(n) || n <= 0) throw new RangeError(`--clone-timeout must be a positive number of seconds, got ${String(n)}`);
      out.cloneTimeoutSec = n;
    } else if (t === '--keep-all-pngs') out.keepAllPngs = true;
    else if (t === '--dprs') out.dprs = resolveDprList(requireNextArg(argv, i++, t));
    else if (t === '--scenes') {
      const raw = requireNextArg(argv, i++, t);
      const ids = raw.split(',').map((s) => s.trim()).filter(Boolean);
      if (ids.length === 0) throw new Error('--scenes requires a non-empty comma-separated list of scene ids');
      out.scenes = ids;
    } else if (t === '--scene-file') out.sceneFile = path.resolve(requireNextArg(argv, i++, t));
    else if (t === '--append-scenes') out.appendScenes = true;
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

export function computeBundleFileList(auditRoot) {
  const roots = [
    'tools/text-pixel-gate',
    'src/text-pack',
    'src/text-l1',
    'src/font-shaper-rs',
  ];
  const seeds = [
    ...roots,
    'tools/golden-compare/compare-metrics.mjs',
    'tools/pixel-gates/metrics.mjs',
    'prototypes/text-batch/renderer.mjs',
    'prototypes/text-batch/text-packer.mjs',
    'src/ir/slots.mjs',
    'src/ir/bytes.mjs',
    'src/render-plan/batch-key.mjs',
    'package.json',
    'crates/audit-font-shaper/dist/audit_font_shaper.wasm',
  ];
  const included = new Set();
  const queue = [...seeds];

  const toPosixRel = (p) => path.relative(auditRoot, p).split(path.sep).join('/');
  const enqueueDir = (absDir) => {
    const rel = toPosixRel(absDir);
    if (included.has(rel)) return;
    included.add(rel);
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      const childAbs = path.join(absDir, ent.name);
      if (ent.isDirectory()) enqueueDir(childAbs);
      else if (ent.isFile()) enqueueFile(childAbs);
    }
  };
  const enqueueFile = (absFile) => {
    if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) {
      throw new Error(`computeBundleFileList: required bundle file missing: ${absFile}`);
    }
    const rel = toPosixRel(absFile);
    const already = included.has(rel);
    included.add(rel);
    if (already) return;
    if (rel.endsWith('.mjs') || rel.endsWith('.js')) {
      const src = fs.readFileSync(absFile, 'utf8');
      const re = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
      let m;
      while ((m = re.exec(src)) !== null) {
        const spec = m[1];
        if (spec.startsWith('./') || spec.startsWith('../')) {
          const targetAbs = path.resolve(path.dirname(absFile), spec);
          if (fs.existsSync(targetAbs) && fs.statSync(targetAbs).isFile()) enqueueFile(targetAbs);
        }
      }
    }
  };

  while (queue.length) {
    const rel = queue.shift();
    const abs = path.join(auditRoot, rel);
    if (!fs.existsSync(abs)) throw new Error(`computeBundleFileList: seed missing: ${rel}`);
    if (fs.statSync(abs).isDirectory()) enqueueDir(abs);
    else enqueueFile(abs);
  }

  return Array.from(included).sort();
}

export function buildBundleTarBuffer(auditRoot, bundleDir) {
  fs.mkdirSync(bundleDir, { recursive: true });
  const auditAbs = path.resolve(auditRoot);
  const bundleAbs = path.resolve(bundleDir);
  const files = computeBundleFileList(auditAbs);
  const tarName = 'm90-bundle.tar';
  const tarPath = path.join(bundleAbs, tarName);
  run('tar', ['--force-local', '-cf', tarPath, '-C', auditAbs, ...files], { cwd: bundleAbs, timeoutMs: 60000 });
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

  const byBucket = { l1Updated: [], diff: [], chromeTarget: [], negative: [] };
  const referencedSet = new Set();
  const pushRef = (bucket, rawRef) => {
    const flat = normalizePngFlatName(rawRef);
    if (!flat || referencedSet.has(flat)) return;
    referencedSet.add(flat);
    byBucket[bucket].push(flat);
  };
  if (result.perDpr && typeof result.perDpr === 'object') {
    const dprKeys = Object.keys(result.perDpr).sort((a, b) => {
      const na = Number(String(a).replace(/^dpr/, ''));
      const nb = Number(String(b).replace(/^dpr/, ''));
      if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
      return String(a).localeCompare(String(b));
    });
    for (const dprKey of dprKeys) {
      const dp = result.perDpr[dprKey];
      if (!dp || typeof dp !== 'object' || !dp.scenarioImageFiles) continue;
      for (const triple of Object.values(dp.scenarioImageFiles)) {
        if (!triple || typeof triple !== 'object') continue;
        if (triple.l1Updated && (triple.l1Updated.file || triple.l1Updated.path)) {
          pushRef('l1Updated', triple.l1Updated.file || triple.l1Updated.path);
        }
        if (triple.diff && (triple.diff.file || triple.diff.path)) {
          pushRef('diff', triple.diff.file || triple.diff.path);
        }
        if (triple.chromeTarget && (triple.chromeTarget.file || triple.chromeTarget.path)) {
          pushRef('chromeTarget', triple.chromeTarget.file || triple.chromeTarget.path);
        }
      }
    }
    for (const dprKey of dprKeys) {
      pushRef('negative', `${dprKey}-negative-shift2px-diff.png`);
    }
  }
  const referenced = [...byBucket.l1Updated, ...byBucket.diff, ...byBucket.chromeTarget, ...byBucket.negative];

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
  for (const name of Array.from(new Set(presentReferenced))) {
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

function shellQuote(value) {
  const s = String(value);
  if (!s) return "''";
  if (/^[A-Za-z0-9_.,=/:-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function numericExitStatus(err) {
  if (err && typeof err.status === 'number') return err.status;
  const m = String((err && err.message) || err || '').match(/status=(\d+)/);
  return m ? Number(m[1]) : 1;
}

export async function runOrchestrated(options = {}) {
  const io = options.io || {};
  const sshExec = io.ssh || (async (h, cmd, opts) => ssh(h, cmd, opts));
  const scpUp = io.scpUpload || (async (h, l, r) => scpUpload(h, l, r));
  const ioRun = io.run || (async (cmd, args, opts) => run(cmd, args, opts));
  const buildTar = io.buildBundle || ((root, dir) => buildBundleTarBuffer(root, dir));
  const sleepFn = io.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const checkedRun = async (cmd, args, opts) => {
    const res = await ioRun(cmd, args, opts);
    if (!res || res.status !== 0) {
      const detail = res ? String(res.stderr || res.stdout || '').slice(-2000) : 'no result';
      throw new Error(`${cmd} ${args.join(' ')} failed (status=${res && res.status}): ${detail}`);
    }
    return res;
  };

  const host = options.host || 'audit-tencent';
  const reportDir = path.resolve(options.reportDir || path.join(AUDIT_DIR, 'reports', 'text-pixel-gate'));
  const dprs = resolveDprList(options.dprs !== undefined ? options.dprs : [1, 2]);
  const skipClone = options.skipClone === true;
  const cloneTimeoutSec = options.cloneTimeoutSec || 45;

  let extraScenes = null;
  if (Array.isArray(options.extraScenes) && options.extraScenes.length) {
    extraScenes = normalizeSceneDefinitions(options.extraScenes);
  } else if (options.sceneFile) {
    const rawJson = JSON.parse(fs.readFileSync(options.sceneFile, 'utf8'));
    const arr = Array.isArray(rawJson) ? rawJson : rawJson.scenes;
    extraScenes = normalizeSceneDefinitions(arr);
  }

  const stamp = `${Date.now()}-${process.pid}`;
  const remoteDir = `/home/ubuntu/audit-work/m90-text-pixel-${stamp}`;
  const localTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-text-pixel-bundle-'));
  const cleanupLog = {
    remoteDir,
    skipClone,
    remoteCloneAttempted: false,
    remoteCloneSucceeded: false,
    usedGitArchiveFallback: false,
    remoteDirRemoved: false,
    leftoverChromeProcessesAfterCleanup: null,
  };
  let remoteExitCode = 0;

  try {
    const { tarPath } = buildTar(AUDIT_DIR, localTmp);
    await sshExec(host, `mkdir -p ${shellQuote(remoteDir)}/upload`);

    if (!skipClone) {
      cleanupLog.remoteCloneAttempted = true;
      const cloneCmd = [
        `cd ${remoteDir}`,
        `&& timeout ${cloneTimeoutSec} env GIT_TERMINAL_PROMPT=0 git -c http.version=HTTP/1.1 clone --depth 1 https://github.com/Fzcpp/audit.git audit-src`,
        `&& echo CLONE_OK`,
      ].join(' ');
      try {
        await sshExec(host, cloneCmd, { timeoutMs: cloneTimeoutSec * 1000 + 20000 });
        cleanupLog.remoteCloneSucceeded = true;
      } catch (cloneErr) {
        cleanupLog.remoteCloneError = String(cloneErr.message || cloneErr).slice(0, 500);
        console.error(`[m90] remote anonymous git clone did not succeed (${cleanupLog.remoteCloneError}); falling back to local git archive snapshot`);
        try {
          const archiveTar = path.join(localTmp, 'm90-git-archive.tar');
          const tarRes = await checkedRun('git', ['archive', '--format=tar', 'HEAD', 'audit'], { cwd: REPO_ROOT, encoding: 'buffer', timeoutMs: 60000 });
          fs.writeFileSync(archiveTar, tarRes.stdout);
          await scpUp(host, archiveTar, `${remoteDir}/upload/archive.tar`);
          await sshExec(host, `mkdir -p ${remoteDir}/audit-src-extracted && tar -xf ${remoteDir}/upload/archive.tar -C ${remoteDir}/audit-src-extracted && cp -r ${remoteDir}/audit-src-extracted/audit ${remoteDir}/audit-src && rm -rf ${remoteDir}/audit-src-extracted`, { timeoutMs: 60000 });
          cleanupLog.usedGitArchiveFallback = true;
        } catch (archiveErr) {
          cleanupLog.usedGitArchiveFallback = false;
          cleanupLog.archiveError = String(archiveErr.message || archiveErr).slice(0, 400);
          throw new Error(`runOrchestrated: remote git clone failed and local git archive fallback also failed: cloneErr=${cleanupLog.remoteCloneError}; archiveErr=${cleanupLog.archiveError}`);
        }
      }
    } else {
      console.error('[m90] --skip-clone enabled: using self-contained uploaded tar bundle as sole source provenance (no remote git clone).');
    }

    await scpUp(host, tarPath, `${remoteDir}/upload/m90-bundle.tar`);
    const overlayCmd = [
      `mkdir -p ${remoteDir}/run-overlay`,
      `&& tar -xf ${remoteDir}/upload/m90-bundle.tar -C ${remoteDir}/run-overlay`,
      `&& mkdir -p ${remoteDir}/work`,
      `&& (test -d ${remoteDir}/audit-src && cp -r ${remoteDir}/audit-src/. ${remoteDir}/work/ || true)`,
      `&& tar -xf ${remoteDir}/upload/m90-bundle.tar -C ${remoteDir}/work`,
      `&& ls -la ${remoteDir}/work/tools/text-pixel-gate ${remoteDir}/work/crates/audit-font-shaper/dist/audit_font_shaper.wasm`,
    ].join(' ');
    await sshExec(host, overlayCmd, { timeoutMs: 120000 });

    const runnerFlags = [];
    runnerFlags.push('--dprs', dprs.join(','));
    if (options.includeBoundaryFixtures === true) runnerFlags.push('--include-boundary-fixtures');
    if (Array.isArray(options.scenes) && options.scenes.length) {
      runnerFlags.push('--scenes', options.scenes.join(','));
    }
    if (extraScenes) {
      const remoteSceneFile = `${remoteDir}/extra-scenes.json`;
      await sshExec(host, `cat > ${shellQuote(remoteSceneFile)}`, { input: `${JSON.stringify(extraScenes, null, 2)}\n`, timeoutMs: 60000 });
      runnerFlags.push('--scene-file', remoteSceneFile);
      if (options.appendScenes !== false) runnerFlags.push('--append-scenes');
    } else if (options.appendScenes) {
      runnerFlags.push('--append-scenes');
    }

    const nodeModules = '/opt/audit-runner-tools/node_modules';
    const browsersPath = '/opt/audit-runner-tools/ms-playwright';
    const lockWrapper = '/usr/local/bin/audit-with-browser-lock';
    const remoteOut = `${remoteDir}/out`;
    const quotedFlags = runnerFlags.map(shellQuote).join(' ');
    const runCmd = [
      `mkdir -p ${remoteOut}`,
      `&& cd ${remoteDir}/work/tools/text-pixel-gate`,
      `&& NODE_PATH=${nodeModules} PLAYWRIGHT_BROWSERS_PATH=${browsersPath}`,
      `timeout 420 ${lockWrapper} /usr/local/bin/node browser-runner.mjs --report-dir ${shellQuote(remoteOut)} ${quotedFlags}`,
    ].join(' ');

    let stdout = '';
    let lastLockErr = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        stdout = await sshExec(host, runCmd, { timeoutMs: 480000 });
        lastLockErr = null;
        break;
      } catch (err) {
        const status = numericExitStatus(err);
        if (status === 75) {
          lastLockErr = err;
          if (attempt === 3) throw err;
          console.error(`[m90] remote browser lock timeout (exit 75), retrying attempt ${attempt + 1}`);
          await sleepFn(10000);
          continue;
        }
        // Non-75 non-zero exit may be a genuine pixel/textMismatches gate failure after JSON report was written.
        // Still fetch and persist the report so failures and exact residuals are never hidden; exit code is preserved below.
        remoteExitCode = status;
        stdout = String((err && err.stdout) || '');
        console.error(`[m90] remote browser-runner exited with status=${status}; fetching report to inspect exact failure metrics.`);
        break;
      }
    }
    if (lastLockErr) throw lastLockErr;
    if (stdout) process.stdout.write(stdout);

    const jsonContent = await sshExec(host, `cat ${remoteOut}/text-pixel-gate-results.json`);
    const result = JSON.parse(jsonContent);
    result.remoteExecution = {
      hostAlias: host,
      remoteDirRemovedAfterRun: true,
      remoteRunnerExitCode: remoteExitCode,
      anonymousClone: {
        attempted: cleanupLog.remoteCloneAttempted,
        succeeded: cleanupLog.remoteCloneSucceeded,
        usedGitArchiveFallback: Boolean(cleanupLog.usedGitArchiveFallback),
      },
      sourceProvenance: skipClone
        ? 'self-contained-tar-bundle-only (skip-clone: no git clone baseline merged)'
        : (cleanupLog.usedGitArchiveFallback
          ? 'local-git-archive-HEAD-plus-self-contained-tar-overlay'
          : 'anonymous-github-clone-plus-self-contained-tar-overlay'),
      dprsRequested: dprs,
      scenesRequested: Array.isArray(options.scenes) ? options.scenes.slice() : null,
      extraSceneIds: extraScenes ? extraScenes.map((s) => s.id) : [],
      orchestration: 'ssh -o BatchMode=yes + self-contained tar bundle overlay; browser via /usr/local/bin/audit-with-browser-lock',
    };

    const stagingDir = path.join(localTmp, 'staging-out');
    fs.mkdirSync(stagingDir, { recursive: true });
    const remoteTar = await ioRun('ssh', [
      '-o', 'BatchMode=yes', host,
      `tar -cf - -C ${remoteOut}/screenshots .`,
    ], { encoding: 'buffer', timeoutMs: 120000 });
    const tarBuffer = Buffer.isBuffer(remoteTar) ? remoteTar : Buffer.from(remoteTar.stdout || '');
    const tarArchivePath = path.join(localTmp, 'm90-shots.tar');
    fs.writeFileSync(tarArchivePath, tarBuffer);
    run('tar', ['--force-local', '-xf', tarArchivePath, '-C', stagingDir], { cwd: localTmp, timeoutMs: 60000 });

    applyStagedResultsToReportDir({
      stagingDir,
      result,
      reportDir,
      keepAllPngs: Boolean(options.keepAllPngs),
    });

    console.log(JSON.stringify({
      ok: remoteExitCode === 0,
      remoteRunnerExitCode: remoteExitCode,
      reportDir,
      keptPngs: result.evidenceFiles.keptPngs,
      totalPngBytes: result.evidenceFiles.totalPngBytes,
      summary: result.summary,
    }, null, 2));
    return result;
  } finally {
    try {
      await sshExec(host, `rm -rf ${remoteDir}`, { timeoutMs: 60000 });
      cleanupLog.remoteDirRemoved = true;
    } catch (err) {
      cleanupLog.cleanupError = String(err.message || err).slice(0, 300);
    }
    try {
      const psOut = String(await sshExec(host, `ls -d /home/ubuntu/audit-work/m90-text-pixel-* 2>/dev/null || true; echo ---; ps -eo pid,args | grep -E '/chrome|chrome-headless' | grep -v grep || true`));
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
    import('./browser-runner.mjs').then(({ runLocalBrowser, gateExitCode }) => runLocalBrowser({
      reportDir: args.reportDir,
      dprs: args.dprs,
      sceneIds: args.scenes || undefined,
      sceneFile: args.sceneFile || undefined,
      appendScenes: args.appendScenes,
      includeBoundaryFixtures: args.includeBoundaryFixtures,
    }).then((res) => process.exit(gateExitCode(res))))
      .catch((err) => { console.error(err); process.exit(1); });
  } else {
    import('./slot-geometry.mjs').then(({ gateExitCode }) => runOrchestrated(args).then((res) => {
      process.exit(gateExitCode(res));
    })).catch((err) => {
      console.error(err && err.stack ? err.stack : err);
      process.exit(1);
    });
  }
}
