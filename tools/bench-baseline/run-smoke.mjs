import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { acquireSlotLock, releaseSlotLockByRename, listActiveSlots, sleepMs } from './os-tools.mjs';
import { getMainCheckoutRoot } from './paths.mjs';

export async function waitAndAcquireSlot({ teamDir, task = 'm34-baseline-smoke', timeoutMs = 15 * 60 * 1000 }) {
  const lockPath = path.join(teamDir, 'chrome.lock');
  const slotsDir = path.join(teamDir, 'slots');
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const chromeLockExists = fs.existsSync(lockPath);
    const active = listActiveSlots(slotsDir).count;
    if (!chromeLockExists && active < 2) {
      const token = crypto.randomBytes(12).toString('hex');
      const safeTask = `${task}-${process.pid}`;
      const slot = acquireSlotLock({ slotsDir, owner: 'audit-m34', task: safeTask, pid: process.pid, token });
      if (slot.ok) {
        if (fs.existsSync(lockPath)) {
          const rel = releaseSlotLockByRename(slot.lockPath, { pid: process.pid, token });
          throw new Error(`建 slot 后检测到 chrome.lock 出现，已释放 slot: ${JSON.stringify(rel)}`);
        }
        return { slot, identity: { pid: process.pid, token } };
      }
    }
    await sleepMs(10000);
  }
  throw new Error('等待 slot 超时');
}

export async function runSmokeInSlot(options = {}) {
  const mainRoot = getMainCheckoutRoot();
  const teamDir = path.join(mainRoot, '.team');
  const acquired = await waitAndAcquireSlot({ teamDir, task: 'm34-smoke' });
  const { slot, identity } = acquired;
  const workDir = path.resolve(options.workDir || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'out', 'baseline-smoke'));
  fs.mkdirSync(workDir, { recursive: true });
  const jsonOut = path.join(workDir, 'smoke-result.json');
  const buildOut = path.join(workDir, 'build', 'clash-royale');
  let exitCode = 1;
  let slotRelease = null;
  try {
    const args = [
      fileURLToPath(new URL('./runner.mjs', import.meta.url)),
      '--smoke',
      '--build-out', buildOut,
      '--json-out', jsonOut,
      '--cold-pairs', String(options.coldPairs ?? 1),
      '--steady-pairs', String(options.steadyPairs ?? 1),
      '--steady-cycles', String(options.steadyCycles ?? 1),
      '--trace-pairs', String(options.tracePairs ?? 1),
      ...(options.skipTraceDiagnostic ? ['--skip-trace-diagnostic'] : []),
    ];
    exitCode = await new Promise((resolve) => {
      const child = spawn(process.execPath, args, { stdio: 'inherit', env: { ...process.env } });
      child.on('exit', (code) => resolve(code ?? 1));
    });
  } finally {
    slotRelease = releaseSlotLockByRename(slot.lockPath, identity);
  }
  const result = fs.existsSync(jsonOut) ? JSON.parse(fs.readFileSync(jsonOut, 'utf8')) : null;
  return { exitCode, slotRelease, slotName: slot.name, result, jsonOut };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  runSmokeInSlot().then(
    (r) => {
      process.stdout.write(`SMOKE exitCode=${r.exitCode} slotReleased=${r.slotRelease?.ok} releasedName=${r.slotRelease?.releasedName}\n`);
      process.exitCode = r.exitCode;
    },
    (e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exitCode = 1; },
  );
}
