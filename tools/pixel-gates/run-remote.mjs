#!/usr/bin/env node
// Orchestrate a pixel-gates run on Tencent Cloud (audit-tencent) from Windows or Linux WITHOUT
// ever launching a browser locally.
// - Uploads our scope files (prototypes/pixel-gates, tools/pixel-gates, minimal read-only batch data
//   files) plus read-only baseline src/gl/renderer.js and src/background.js via tar+ssh stream.
// - Executes on remote inside /usr/local/bin/audit-with-browser-lock with timeout 240 and
//   PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright, once (1 Chromium at a time).
// - Downloads pixel-gates-results.json and PNG artifacts into --out (default reports/pixel-gates).
// - Cleans up remote ~/audit-work/m47-pixel-gates/ after retrieving outputs (unless --keep-remote).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveTyporaRoot } from '../m0/paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(__dirname, '..', '..');
const REMOTE_DIR = process.env.M47_REMOTE_DIR || '/home/ubuntu/audit-work/m47-pixel-gates';
const SSH_TARGET = 'audit-tencent';

export function parseArgs(argv = process.argv.slice(2)) {
  const out = {
    out: path.join(AUDIT_DIR, 'reports', 'pixel-gates'),
    typoraRoot: '',
    samples: 64,
    state: 'base',
    keepRemote: false,
    skipCleanup: false,
  };
  let cursor = 0;
  const takeValue = (flag) => {
    const value = argv[cursor + 1];
    if (value === undefined) throw new Error(`${flag} requires a value`);
    cursor += 1;
    return value;
  };
  const parseSamples = (raw) => {
    if (!/^\d+$/.test(String(raw))) throw new Error('--samples must be a non-negative integer');
    return Number.parseInt(raw, 10);
  };
  for (cursor = 0; cursor < argv.length; cursor += 1) {
    const t = argv[cursor];
    if (t === '--out') out.out = path.resolve(takeValue('--out'));
    else if (t === '--typora-root') out.typoraRoot = path.resolve(takeValue('--typora-root'));
    else if (t === '--samples') out.samples = parseSamples(takeValue('--samples'));
    else if (t === '--state') out.state = takeValue('--state');
    else if (t === '--keep-remote') out.keepRemote = true;
    else if (t === '--help' || t === '-h') out.help = true;
    else throw new Error(`unknown argument: ${t}`);
  }
  if (out.state !== 'base' && out.state !== 'updated') throw new Error('--state must be base|updated');
  if (!Number.isInteger(out.samples) || out.samples < 0) throw new Error('--samples must be a non-negative integer');
  if (!out.typoraRoot) out.typoraRoot = resolveTyporaRoot();
  return out;
}

function run(cmd, args, options = {}) {
  return execFileSync(cmd, args, {
    encoding: options.encoding || 'utf8',
    stdio: options.stdio || ['ignore', 'pipe', 'pipe'],
    maxBuffer: options.maxBuffer || 64 * 1024 * 1024,
    ...options,
  });
}

function runWithInput(cmd, args, inputBuffer) {
  return run(cmd, args, { input: inputBuffer, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'], timeout: 600000 });
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log('Usage: node tools/pixel-gates/run-remote.mjs [--out <dir>] [--typora-root <dir>] [--samples N] [--state base|updated] [--keep-remote]');
    return;
  }

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'm47-pixel-gates-stage-'));
  try {
    const auditDest = path.join(staging, 'audit');
    for (const rel of [
      'prototypes/pixel-gates',
      'tools/pixel-gates',
    ]) {
      const src = path.join(AUDIT_DIR, rel);
      const dst = path.join(auditDest, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(src, dst, { recursive: true });
    }
    fs.mkdirSync(path.join(auditDest, 'prototypes', 'batch'), { recursive: true });
    for (const name of [
      'instance-layout.mjs', 'clip-intern.mjs', 'param-table.mjs', 'instance-pool.mjs', 'scene-spec.mjs', 'shader-source.mjs',
      'fixture.html', 'fixture.css',
    ]) {
      fs.copyFileSync(
        path.join(AUDIT_DIR, 'prototypes', 'batch', name),
        path.join(auditDest, 'prototypes', 'batch', name),
      );
    }

    const typDest = path.join(staging, 'typ-root');
    fs.mkdirSync(path.join(typDest, 'src', 'gl'), { recursive: true });
    fs.copyFileSync(path.join(args.typoraRoot, 'src', 'gl', 'renderer.js'), path.join(typDest, 'src', 'gl', 'renderer.js'));
    fs.copyFileSync(path.join(args.typRoot ? args.typRoot : args.typoraRoot, 'src', 'background.js'), path.join(typDest, 'src', 'background.js'));
    fs.writeFileSync(path.join(typDest, 'package.json'), '{"name":"typ-root-readonly","type":"module","private":true}\n', 'utf8');

    run('ssh', ['-o', 'BatchMode=yes', SSH_TARGET, `mkdir -p ${REMOTE_DIR} && rm -rf ${REMOTE_DIR}/audit ${REMOTE_DIR}/typ-root ${REMOTE_DIR}/out`], { stdio: 'inherit' });
    // Stream tar over ssh using execFileSync with pipe on Windows (tar.exe handles binary stdout).
    const tarBytes = execFileSync('tar', ['-cf', '-', '-C', staging, 'audit', 'typ-root'], {
      stdio: ['ignore', 'pipe', 'inherit'],
      maxBuffer: 128 * 1024 * 1024,
    });
    runWithInput('ssh', ['-o', 'BatchMode=yes', SSH_TARGET, `tar -xf - -C ${REMOTE_DIR}`], tarBytes);

    const remoteCmd = [
      `cd ${REMOTE_DIR}`,
      'export PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright',
      'export NODE_PATH=/opt/audit-runner-tools/node_modules',
      'export AUDIT_NODE_MODULES_DIR=/opt/audit-runner-tools/node_modules',
      '/usr/local/bin/audit-with-browser-lock timeout 240 /usr/local/bin/node audit/tools/pixel-gates/run-pixel-gates.mjs ' +
        `--out ${REMOTE_DIR}/out --typora-root ${REMOTE_DIR}/typ-root --audit-root ${REMOTE_DIR}/audit --samples ${args.samples} --state ${args.state}`,
    ].join(' && ');
    try {
      run('ssh', ['-o', 'BatchMode=yes', SSH_TARGET, remoteCmd], { stdio: 'inherit', timeout: 700000 });
    } catch (err) {
      console.error('[run-remote] remote execution failed, attempting to fetch partial logs/files');
      try { run('ssh', ['-o', 'BatchMode=yes', SSH_TARGET, `ls -la ${REMOTE_DIR}/out || true`], { stdio: 'inherit' }); } catch { /* ignore */ }
      throw err;
    }

    const localOut = args.out;
    fs.mkdirSync(localOut, { recursive: true });
    run('scp', ['-r', '-o', 'BatchMode=yes', `${SSH_TARGET}:${REMOTE_DIR}/out/.`, localOut], { stdio: 'inherit' });

    if (!args.keepRemote) {
      run('ssh', ['-o', 'BatchMode=yes', SSH_TARGET, `rm -rf ${REMOTE_DIR} && (ps -eo pid,args | grep "[c]hromium.*m47-pixel-gates" | grep -v "ps -eo" && echo "WARNING leftover chrome" || echo "no m47 chromium processes left")`], { stdio: 'inherit' });
      console.log(`[run-remote] cleaned remote ${REMOTE_DIR}`);
    } else {
      console.log(`[run-remote] kept remote ${REMOTE_DIR}`);
    }
    console.log(`[run-remote] results downloaded to ${localOut}`);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
}
