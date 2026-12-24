import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { sha256Buffer, sha256File } from './paths.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.bin': 'application/octet-stream',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

export const BUNDLE_MARKERS = Object.freeze({
  runtime: ['u_uvClamp', '__typoraEnableScrollLayerOffsetCache', '__typoraLayoutTrace'],
  compat: ['__typoraDisableDispatchFastPath', '__typoraDisableRefreshHoverFastPath', 'mutationEpoch'],
});

export function buildClashRoyaleBaseline({ typoraRoot, gamesRoot, outDir, viewport = '390x844' }) {
  const srcDir = path.join(gamesRoot, 'clash-royale', 'site');
  const buildScript = path.join(typoraRoot, 'tools', 'build-game.mjs');
  const startedAtMs = Date.now();
  const baselineWasmSrc = path.join(typoraRoot, 'layout-kernel', 'dist', 'layout_kernel.wasm');
  const res = spawnSync(process.execPath, [
    buildScript,
    'clash-royale',
    '--src', srcDir,
    '--out', outDir,
    '--viewport', viewport,
    '--wasm', './layout_kernel.wasm',
  ], {
    cwd: typoraRoot,
    encoding: 'utf8',
    timeout: 180000,
    env: { ...process.env, TYPORA_GAMES_ROOT: gamesRoot },
  });
  const endedAtMs = Date.now();
  if (res.status !== 0) {
    throw new Error(`build-game.mjs failed exit=${res.status} signal=${res.signal}\n${res.stdout}\n${res.stderr}`);
  }
  fs.copyFileSync(baselineWasmSrc, path.join(outDir, 'layout_kernel.wasm'));
  const readInfo = (rel) => {
    const p = path.join(outDir, rel);
    if (!fs.existsSync(p)) throw new Error(`构建产物缺失: ${p}（bundle 可能未打出）`);
    const buf = fs.readFileSync(p);
    const st = fs.statSync(p);
    return {
      rel,
      bytes: buf.length,
      mtimeMs: st.mtimeMs,
      mtimeIso: new Date(st.mtimeMs).toISOString(),
      sha256: sha256Buffer(buf),
      text: buf.toString('utf8'),
    };
  };
  const runtime = readInfo('typora-runtime.js');
  const compat = readInfo('typora-compat.js');
  const boot = readInfo('typora-boot.js');
  const html = readInfo('index.html');
  const compiled = readInfo('compiled.json');
  const gameBundle = readInfo('game.iife.js');
  const builtWasmPath = path.join(outDir, 'layout_kernel.wasm');
  const copiedWasm = fs.existsSync(builtWasmPath) ? readInfo('layout_kernel.wasm') : null;
  const baselineWasmPath = path.join(typoraRoot, 'layout-kernel', 'dist', 'layout_kernel.wasm');
  const baselineWasm = {
    path: baselineWasmPath,
    bytes: fs.statSync(baselineWasmPath).size,
    sha256: sha256File(baselineWasmPath),
  };

  const runtimeMarkers = Object.fromEntries(BUNDLE_MARKERS.runtime.map((m) => [m, runtime.text.includes(m)]));
  const compatMarkers = Object.fromEntries(BUNDLE_MARKERS.compat.map((m) => [m, compat.text.includes(m)]));
  const bootUsesBundle = boot.text.includes('compatBundle: "./typora-compat.js"')
    && boot.text.includes('import { startTypora } from "./typora-runtime.js"');
  const bootWasmUrlMatch = /wasmUrl:\s*"([^"]+)"/.exec(boot.text);
  const wasmUrlInBoot = bootWasmUrlMatch ? bootWasmUrlMatch[1] : null;

  const markerPass = Object.values(runtimeMarkers).every(Boolean) && Object.values(compatMarkers).every(Boolean);
  const freshMtimePass = [runtime.mtimeMs, compat.mtimeMs, boot.mtimeMs, compiled.mtimeMs, gameBundle.mtimeMs]
    .every((t) => t >= startedAtMs - 5000);

  const stripText = ({ text: _text, ...rest }) => rest;
  const wasmUrlSelfContained = wasmUrlInBoot === './layout_kernel.wasm';
  const copiedWasmExactMatch = !!copiedWasm && copiedWasm.sha256 === baselineWasm.sha256;
  return {
    command: [process.execPath, buildScript, 'clash-royale', '--src', srcDir, '--out', outDir, '--viewport', viewport, '--wasm', './layout_kernel.wasm'],
    cwd: typoraRoot,
    outDir: path.resolve(outDir),
    srcDir,
    viewport,
    startedAtIso: new Date(startedAtMs).toISOString(),
    endedAtIso: new Date(endedAtMs).toISOString(),
    startedAtMs,
    endedAtMs,
    durationMs: endedAtMs - startedAtMs,
    exitCode: res.status,
    stdout: res.stdout.trim(),
    stderrTail: res.stderr.trim().slice(-2000),
    files: {
      runtime: stripText(runtime),
      compat: stripText(compat),
      boot: stripText(boot),
      html: stripText(html),
      compiled: stripText(compiled),
      gameBundle: stripText(gameBundle),
      copiedWasm: copiedWasm ? stripText(copiedWasm) : null,
    },
    baselineWasm,
    wasmShaMatchesBaselineSource: baselineWasm.sha256,
    copiedWasmMatchesBaselineWasm: copiedWasmExactMatch,
    wasmUrlInBoot,
    wasmUrlSelfContained,
    wasmLoadedOverHttpPath: wasmUrlSelfContained ? 'layout_kernel.wasm' : null,
    bootUsesBundle,
    runtimeMarkers,
    compatMarkers,
    markerPass,
    freshMtimePass,
    sha256VerificationPass: Boolean(markerPass && freshMtimePass && bootUsesBundle && copiedWasmExactMatch && wasmUrlSelfContained),
  };
}

export function verifyPrebuiltClashRoyaleBaseline({ typoraRoot, gamesRoot, outDir, viewport = '390x844', expectedBuild = null }) {
  const readInfo = (rel) => {
    const p = path.join(outDir, rel);
    if (!fs.existsSync(p)) throw new Error(`锁外构建产物缺失: ${p}`);
    const buf = fs.readFileSync(p);
    const st = fs.statSync(p);
    return { rel, bytes: buf.length, mtimeMs: st.mtimeMs, mtimeIso: new Date(st.mtimeMs).toISOString(), sha256: sha256Buffer(buf), text: buf.toString('utf8') };
  };
  const runtime = readInfo('typora-runtime.js');
  const compat = readInfo('typora-compat.js');
  const boot = readInfo('typora-boot.js');
  const copiedWasm = readInfo('layout_kernel.wasm');
  const compiled = readInfo('compiled.json');
  const gameBundle = readInfo('game.iife.js');
  const baselineWasmPath = path.join(typoraRoot, 'layout-kernel', 'dist', 'layout_kernel.wasm');
  const baselineWasm = {
    path: baselineWasmPath,
    bytes: fs.statSync(baselineWasmPath).size,
    sha256: sha256File(baselineWasmPath),
  };
  const runtimeMarkers = Object.fromEntries(BUNDLE_MARKERS.runtime.map((m) => [m, runtime.text.includes(m)]));
  const compatMarkers = Object.fromEntries(BUNDLE_MARKERS.compat.map((m) => [m, compat.text.includes(m)]));
  const markerPass = Object.values(runtimeMarkers).every(Boolean) && Object.values(compatMarkers).every(Boolean);
  const bootUsesBundle = boot.text.includes('compatBundle: "./typora-compat.js"')
    && boot.text.includes('import { startTypora } from "./typora-runtime.js"');
  const wasmUrlInBoot = /wasmUrl:\s*"([^"]+)"/.exec(boot.text)?.[1] || null;
  const wasmUrlSelfContained = wasmUrlInBoot === './layout_kernel.wasm';
  const copiedWasmExactMatch = copiedWasm.sha256 === baselineWasm.sha256;
  const expectedHashesMatch = expectedBuild
    ? (expectedBuild.files?.runtime?.sha256 === runtime.sha256
        && expectedBuild.files?.compat?.sha256 === compat.sha256
        && expectedBuild.files?.compiled?.sha256 === compiled.sha256
        && expectedBuild.files?.gameBundle?.sha256 === gameBundle.sha256)
    : true;
  const stripText = ({ text: _text, ...rest }) => rest;
  return {
    reusedPrebuiltFromLockOutside: true,
    lockOutsideBuildMtime: expectedBuild ? { startedAt: expectedBuild.startedAtIso, endedAt: expectedBuild.endedAtIso, outDir: expectedBuild.outDir } : null,
    outDir: path.resolve(outDir),
    viewport,
    files: {
      runtime: stripText(runtime),
      compat: stripText(compat),
      boot: stripText(boot),
      compiled: stripText(compiled),
      gameBundle: stripText(gameBundle),
      copiedWasm: stripText(copiedWasm),
    },
    baselineWasm,
    copiedWasmMatchesBaselineWasm: copiedWasmExactMatch,
    wasmUrlInBoot,
    wasmUrlSelfContained,
    bootUsesBundle,
    runtimeMarkers,
    compatMarkers,
    markerPass,
    expectedHashesMatch,
    freshMtimePass: expectedBuild ? (expectedBuild.freshMtimePass === true) : true,
    sha256VerificationPass: Boolean(markerPass && bootUsesBundle && copiedWasmExactMatch && wasmUrlSelfContained && expectedHashesMatch),
  };
}

export function createMemorySnapshotFromDir(outDir) {
  const map = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = '/' + path.relative(outDir, full).split(path.sep).join('/');
        map.set(rel, fs.readFileSync(full));
      }
    }
  };
  walk(outDir);
  return map;
}

export function startSnapshotServer(snapshotMap, extraRoutes = {}) {
  const servedCounts = new Map();
  const servedShaMismatch = [];
  const requestedUrls = [];
  const server = http.createServer((req, res) => {
    try {
      const rawUrl = req.url || '/';
      const u = new URL(rawUrl, 'http://127.0.0.1');
      let pathname = decodeURIComponent(u.pathname);
      if (pathname === '/') pathname = '/index.html';
      requestedUrls.push(pathname);
      const extra = extraRoutes[pathname];
      const body = extra ? extra.body : snapshotMap.get(pathname);
      if (!body) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('not found');
        return;
      }
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      const servedSha = sha256Buffer(buf);
      const sourceBody = snapshotMap.get(pathname);
      if (sourceBody) {
        const expectedSha = sha256Buffer(sourceBody);
        if (servedSha !== expectedSha) servedShaMismatch.push({ pathname, servedSha, expectedSha });
      }
      servedCounts.set(pathname, (servedCounts.get(pathname) || 0) + 1);
      const ext = path.extname(pathname).toLowerCase();
      res.writeHead(200, {
        'content-type': extra?.contentType || MIME[ext] || 'application/octet-stream',
        'content-length': buf.length,
        'cache-control': 'no-store',
        'cross-origin-resource-policy': 'same-origin',
      });
      res.end(buf);
    } catch (e) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(String(e && e.message || e));
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        server,
        servedCounts,
        servedShaMismatch,
        requestedUrls,
        close: () => new Promise((r) => {
          try { server.closeAllConnections?.(); } catch { /* ignore */ }
          server.close(() => r());
        }),
      });
    });
  });
}

export function randomToken(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}
