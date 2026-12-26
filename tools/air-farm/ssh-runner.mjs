// SSH 执行与 tar 上传层：默认目标 audit-tencent，远端写/读/删严格限制在 REMOTE_ROOT 下。
// 所有子进程 exec 均可通过 options.spawnSyncImpl / execFileSyncImpl / execImpl 注入，单测无需真实 SSH。
// 登录只走本机 SSH 别名与免密密钥（BatchMode=yes），命令与日志绝不携带密码、私钥或 token。

import { spawnSync, execFileSync } from 'node:child_process';
import path from 'node:path';
import { REMOTE_ROOT, assertSafeJobId, assertSafeRelPath, remoteJobDir } from './pack.mjs';

const SSH_BASE_ARGS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'];
const HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/;

export function shellQuote(value) {
  const s = String(value);
  if (s.includes('\0')) {
    throw new Error('shellQuote: NUL byte is not allowed');
  }
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export function assertUnderRemoteRoot(remotePath) {
  if (typeof remotePath !== 'string' || !remotePath.startsWith(`${REMOTE_ROOT}/`) || remotePath.includes('\0') || remotePath.includes('\\')) {
    throw new Error(`remote path must be strictly under ${REMOTE_ROOT}/: ${JSON.stringify(remotePath)}`);
  }
  const rest = remotePath.slice(REMOTE_ROOT.length + 1);
  if (!rest || rest.endsWith('/')) {
    throw new Error(`remote path must name a file or subdirectory under ${REMOTE_ROOT}/: ${JSON.stringify(remotePath)}`);
  }
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`remote path traversal segment rejected: ${JSON.stringify(remotePath)}`);
    }
  }
  return remotePath;
}

export function createSshRunner(options = {}) {
  const host = options.host || 'audit-tencent';
  if (typeof host !== 'string' || !HOST_RE.test(host)) {
    throw new Error(`invalid ssh host alias: ${JSON.stringify(host)}`);
  }
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const execFileSyncImpl = options.execFileSyncImpl || execFileSync;
  const execImpl = options.execImpl || null;
  const nodeBinRemote = options.nodeBinRemote || '/usr/local/bin/node';
  const maxBuffer = 64 * 1024 * 1024;

  const runRemoteScript = (remoteBash, runOpts = {}) => {
    if (typeof remoteBash !== 'string' || !remoteBash.length) {
      throw new Error('runRemoteScript: remoteBash must be a non-empty string');
    }
    const timeoutMs = runOpts.timeoutMs ?? 300000;
    const inputBuffer = runOpts.inputBuffer;
    const args = inputBuffer === undefined
      ? [...SSH_BASE_ARGS, host, 'bash', '-s']
      : [...SSH_BASE_ARGS, host, remoteBash];
    const input = inputBuffer === undefined ? remoteBash : inputBuffer;
    const spawnOpts = { input, encoding: 'utf8', timeout: timeoutMs, maxBuffer, windowsHide: true };
    let r;
    if (execImpl) {
      r = execImpl('ssh', args, spawnOpts);
    } else {
      r = spawnSyncImpl('ssh', args, spawnOpts);
    }
    return {
      status: typeof r?.status === 'number' ? r.status : 1,
      stdout: r?.stdout == null ? '' : String(r.stdout),
      stderr: r?.stderr != null && r.stderr !== '' ? String(r.stderr) : (r?.error ? String(r.error.message || r.error) : ''),
      signal: r?.signal ?? null,
    };
  };

  const uploadDir = (localDir, remoteDir, fileRelPaths, uploadOpts = {}) => {
    assertUnderRemoteRoot(remoteDir);
    if (typeof localDir !== 'string' || !localDir) {
      throw new Error('uploadDir: localDir must be a non-empty path');
    }
    if (!Array.isArray(fileRelPaths)) {
      throw new Error('uploadDir: fileRelPaths must be an array');
    }
    const rels = fileRelPaths.map((rel) => assertSafeRelPath(rel));
    const timeoutMs = uploadOpts.timeoutMs ?? 300000;

    if (!rels.length) {
      const mkdirRes = runRemoteScript(`mkdir -p -- ${shellQuote(remoteDir)}`, { timeoutMs });
      if (mkdirRes.status !== 0) {
        throw new Error(`remote mkdir failed (${mkdirRes.status}): ${mkdirRes.stderr.slice(0, 500)}`);
      }
      return { uploaded: 0, bytes: 0 };
    }

    const tarRes = spawnSyncImpl('tar', ['-cf', '-', '-T', '-'], {
      cwd: path.resolve(localDir),
      input: `${rels.join('\n')}\n`,
      maxBuffer: 128 * 1024 * 1024,
      windowsHide: true,
    });
    if (!tarRes || tarRes.status !== 0 || !tarRes.stdout) {
      const msg = tarRes && tarRes.stderr ? String(tarRes.stderr) : 'no tar output';
      throw new Error(`local tar pack failed (${tarRes ? tarRes.status : 'null'}): ${msg.slice(0, 500)}`);
    }
    const tarBuffer = Buffer.isBuffer(tarRes.stdout) ? tarRes.stdout : Buffer.from(tarRes.stdout);
    const remoteCmd = `mkdir -p -- ${shellQuote(remoteDir)} && tar -xf - -C ${shellQuote(remoteDir)}`;
    const upRes = runRemoteScript(remoteCmd, { inputBuffer: tarBuffer, timeoutMs });
    if (upRes.status !== 0) {
      throw new Error(`remote tar extract failed (${upRes.status}): ${upRes.stderr.slice(0, 500)}`);
    }
    return { uploaded: rels.length, bytes: tarBuffer.length };
  };

  const downloadText = (remotePath, downloadOpts = {}) => {
    assertUnderRemoteRoot(remotePath);
    const res = runRemoteScript(`cat -- ${shellQuote(remotePath)}`, { timeoutMs: downloadOpts.timeoutMs ?? 60000 });
    if (res.status !== 0) {
      throw new Error(`downloadText failed for ${remotePath} (${res.status}): ${res.stderr.slice(0, 300)}`);
    }
    return res.stdout;
  };

  const removeRemoteJob = (id) => {
    assertSafeJobId(id);
    const dir = remoteJobDir(id);
    assertUnderRemoteRoot(dir);
    const res = runRemoteScript(`rm -rf -- ${shellQuote(dir)}`, { timeoutMs: 60000 });
    if (res.status !== 0) {
      throw new Error(`removeRemoteJob failed for ${id} (${res.status}): ${res.stderr.slice(0, 300)}`);
    }
    return { removed: dir };
  };

  return {
    host,
    nodeBinRemote,
    runRemoteScript,
    uploadDir,
    downloadText,
    removeRemoteJob,
    execFileSyncImpl,
  };
}
