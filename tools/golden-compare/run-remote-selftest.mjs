#!/usr/bin/env node
/**
 * 编排脚本（在本机用纯 Node `child_process` 调 ssh/scp，绝不启动本机浏览器）：
 * 把 golden-compare 源码、3 个真实 conformance case 目录与官方持久化 golden JSON
 * 上传到腾讯云 `audit-tencent:~/audit-work/m57-golden-cmp/`，远端运行 `remote-browser-suite.mjs`，
 * 拉回完整 JSON / PNG 证据到 `audit/reports/golden-selftest/`，最后在 `finally` 里 `rm -rf` 远端临时目录
 * 并核查无残留 Chromium 进程。
 *
 * 用法（在 audit/ 下）：
 *   AUDIT_TYPORA_ROOT=<path-to-typora-wt-audit> node tools/golden-compare/run-remote-selftest.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(__dirname, '..', '..');
const MAIN_ROOT = path.resolve(AUDIT_DIR, '..');
const REMOTE_DIR = 'audit-work/m57-golden-cmp';
const CASE_IDS = ['flex-button-zfill', 'hud-topbar-row', 'ui-controls'];

function getMainCheckoutRoot(auditDir) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(auditDir),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    return commonDir ? path.dirname(path.resolve(commonDir)) : null;
  } catch {
    return null;
  }
}

function resolveTyporaRoot() {
  const mainCheckoutRoot = getMainCheckoutRoot(AUDIT_DIR);
  const candidates = [
    process.env.AUDIT_TYPORA_ROOT,
    path.join(MAIN_ROOT, 'typora-wt-audit'),
    mainCheckoutRoot && path.join(mainCheckoutRoot, 'typora-wt-audit'),
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(path.join(c, 'package.json'))) return c;
  throw new Error('找不到 typora-wt-audit 根目录');
}

function sh(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function cleanupRemote() {
  try {
    const out = sh('ssh', [
      '-o', 'BatchMode=yes', 'audit-tencent',
      `rm -rf ~/${REMOTE_DIR} && echo CLEANED && ps -eo pid,args | grep -E 'ms-playwright|chrome-linux|headless_shell' | grep -v grep || true`,
    ]);
    return out.trim();
  } catch (err) {
    return 'cleanup error: ' + String(err.message || err);
  }
}

function main() {
  const typoraRoot = resolveTyporaRoot();
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'm57-stage-'));
  const outDir = path.join(AUDIT_DIR, 'reports', 'golden-selftest');
  fs.mkdirSync(outDir, { recursive: true });

  let remoteCheckOutput = '';
  try {
    const sGolden = path.join(stage, 'golden');
    const sCases = path.join(stage, 'cases');
    const sCode = path.join(stage, 'code');
    fs.mkdirSync(sGolden, { recursive: true });
    fs.mkdirSync(sCases, { recursive: true });
    fs.mkdirSync(sCode, { recursive: true });

    for (const id of CASE_IDS) {
      fs.copyFileSync(path.join(typoraRoot, 'golden', `${id}.json`), path.join(sGolden, `${id}.json`));
      fs.cpSync(path.join(typoraRoot, 'conformance', 'cases', id), path.join(sCases, id), { recursive: true });
    }
    for (const f of ['compare-metrics.mjs', 'run-golden-compare.mjs', 'remote-browser-suite.mjs']) {
      fs.copyFileSync(path.join(__dirname, f), path.join(sCode, f));
    }

    sh('ssh', ['-o', 'BatchMode=yes', 'audit-tencent', `rm -rf ~/${REMOTE_DIR} && mkdir -p ~/${REMOTE_DIR}/pkg`]);
    sh('scp', ['-r', '-o', 'BatchMode=yes', path.join(stage, 'golden'), path.join(stage, 'cases'), path.join(stage, 'code'), `audit-tencent:~/${REMOTE_DIR}/pkg/`]);

    const env = [
      'PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright',
      'NODE_PATH=/opt/audit-runner-tools/node_modules',
    ].join(' ');
    const remoteCmd = `cd ~/${REMOTE_DIR}/pkg/code && ${env} /usr/local/bin/node remote-browser-suite.mjs --workdir ~/${REMOTE_DIR}/pkg`;
    let suiteOk = true;
    try {
      const stdout = sh('ssh', ['-o', 'BatchMode=yes', 'audit-tencent', remoteCmd]);
      console.log(stdout);
    } catch (err) {
      suiteOk = false;
      console.error('[remote-selftest] 远端套件返回非零退出码:\n' + String(err.stdout || '') + '\n' + String(err.stderr || ''));
    }

    if (!suiteOk) {
      throw new Error('远端套件执行失败（已打印上方 stdout/stderr）；远端临时目录将在 finally 中清理');
    }
    sh('scp', ['-o', 'BatchMode=yes', `audit-tencent:~/${REMOTE_DIR}/pkg/remote-results.json`, path.join(outDir, 'remote-results.json')]);
    fs.rmSync(path.join(outDir, 'remote-artifacts'), { recursive: true, force: true });
    sh('scp', ['-r', '-o', 'BatchMode=yes', `audit-tencent:~/${REMOTE_DIR}/pkg/results`, path.join(outDir, 'remote-artifacts')]);

    const remoteReport = JSON.parse(fs.readFileSync(path.join(outDir, 'remote-results.json'), 'utf8').replace(/\r\n?/g, '\n'));
    const summary = {
      ok: suiteOk && remoteReport.overallPass === true,
      browserVersion: remoteReport.browserVersion,
      cases: remoteReport.cases.map((c) => ({
        id: c.id,
        positivePass: c.positive.pass,
        positiveAgainstPersistedGolden: c.positive.againstPersistedGoldenMetadata?.pass ?? null,
        allNegativesRejected: c.allNegativesRejected,
        allNegativesCaughtExpected: c.allNegativesCaughtExpected,
      })),
    };
    fs.writeFileSync(path.join(outDir, 'remote-run-status.json'), JSON.stringify({ ...summary, suiteOk }, null, 2) + '\n', 'utf8');
    console.log('[remote-selftest] summary: ' + JSON.stringify(summary));
    if (!summary.ok) process.exitCode = 1;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
    remoteCheckOutput = cleanupRemote();
    console.log('[remote-selftest] 远端清理与进程核查: ' + remoteCheckOutput);
  }
}

main();
