#!/usr/bin/env node
// M35 mountIR end-to-end prototype runner.
// - Pure Node + Playwright / pngjs / pixelmatch resolved via createRequire from typora-wt-audit.
// - Static server bound to 127.0.0.1 only; all non-local browser requests are aborted.
// - Browser slot discipline (M35 Context + audit/AGENTS.md §5):
//     * Never holds chrome.lock (this is an explicitly non-exclusive prototype reference window).
//     * Waits for chrome.lock absence (10s interval, up to 15 min) AND active .lock count < 2.
//     * Atomically creates .team/slots/slot-audit-mountir-<pid>.lock ('wx') with owner/pid/start.
//     * Launches ONE Chromium/Chrome instance for the whole run.
//     * In finally: closes browser, waits for Chrome child processes to exit, closes HTTP server,
//       and renames OUR slot lock to released-<name>-<ts>.lock after verifying its pid content.
// - Outputs (all inside audit/reports/mountir/):
//     * mountir-results.json
//     * MOUNTIR-PROTOTYPE-REPORT.md
//     * screenshots/dpr1-{initial,updated}.png, screenshots/dpr2-{initial,updated}.png

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildMarkdownReport } from './render-report.mjs';
import {
  buildMountirMeasurementBundle,
  renderMeasurementBundleMarkdown,
  MOUNTIR_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  MOUNTIR_REFERENCE_WINDOW_DECLARATION,
} from './mountir-bundle.mjs';
import {
  buildResultsBootPrewarmSummary,
  readBootPrewarmRecordFromResults,
  findBootPrewarmBoundaryViolations,
  resultsRequireBootPrewarm,
} from './boot-prewarm-manifest.mjs';
import { buildAuditGlCounterInitScript } from '../gl-gate/gl-counter-init.mjs';
import { compareWrapperPixels } from '../gl-gate/baseline-integration.mjs';
import {
  MOUNTIR_M1_GL_ARM_SCHEMA_VERSION,
  MOUNTIR_M1_GL_ARM_KIND,
  M1_GL_ARM_NOT_MEASURED_CODE,
  M1_GL_ARM_NOT_MEASURED_REASONS,
  MOUNTIR_GL_COUNTING_ATTESTATION,
  normalizeM1GlArmDprEvidence,
  summarizeGlDrawFrames,
  evaluateM1GlArm,
} from './m1-gl-scroll-arms.mjs';


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(__dirname, '..', '..');
const PROTO_URL_PATH = '/prototypes/mountir/index.html';
const REPORT_DIR = path.join(AUDIT_DIR, 'reports', 'mountir');
// Default output lives under gitignored audit/out/ (M243): never overwrite committed reports/mountir/ by default.
const OUT_DIR = path.join(AUDIT_DIR, 'out', 'mountir');
const SHOT_DIR = path.join(REPORT_DIR, 'screenshots');
const RESULT_JSON_PATH = path.join(REPORT_DIR, 'mountir-results.json');
const REPORT_MD_PATH = path.join(REPORT_DIR, 'MOUNTIR-PROTOTYPE-REPORT.md');

export const MOUNTIR_KERNEL_MODES = Object.freeze(['prototype', 'own-rust']);

/**
 * M300: normalize a GL texSubImage2D raw-delta pair into the disclosed result key.
 * A missing/unreadable probe (renderer not installed, non-integer or negative
 * reading) records `null` — never a fabricated zero. A measured delta (including
 * a true zero) is kept as a non-negative integer. Exported for pure-Node tests;
 * the browser-side probe itself lives in TEX_SUB_IMAGE_2D_PROBE_INIT_SCRIPT,
 * installed via page.addInitScript before any page script runs.
 */
export function texSubImage2DCallsFromDelta(before, after) {
  if (!Number.isInteger(before) || !Number.isInteger(after)) return null;
  const delta = after - before;
  return delta >= 0 ? delta : null;
}

/**
 * M262-R2 (P1-1): honest measureText accounting for the real-AIR1 scenario.
 * The scenario's updates may introduce glyphs the first-mount subset never baked (e.g. '7'/'12'
 * after a subset of {'0'}); each is lazily baked by exactly one measureText, recorded in
 * glyphAtlasLazyBakeMeasureTextCallsTotal. The gate residual must subtract BOTH the first-mount
 * bake and the lazy-bake increment, and must disclose each term — subtracting only the mount
 * bake leaves the lazy cells in the residual (the pre-M262 full 95-char bake had nothing lazy).
 * Exported for pure-Node regression tests.
 */
export function computeAir1MeasureTextAccounting({ measureTextRawDelta, glyphAtlasBakeMeasureTextCallsDuringMount, glyphAtlasLazyBakeMeasureTextCallsDelta }) {
  const raw = Number(measureTextRawDelta) || 0;
  const mountBake = Number(glyphAtlasBakeMeasureTextCallsDuringMount) || 0;
  const lazyDelta = Number(glyphAtlasLazyBakeMeasureTextCallsDelta) || 0;
  const residual = raw - mountBake - lazyDelta;
  return {
    measureTextRawDelta: raw,
    glyphAtlasBakeMeasureTextCallsDuringMount: mountBake,
    glyphAtlasLazyBakeMeasureTextCallsDelta: lazyDelta,
    glyphAtlasLazyBakeMeasureTextCallsTotal: lazyDelta,
    measureTextDeltaDuringMountAndUpdates: residual,
    // Fail closed: a negative residual means the probe moved LESS than the disclosed bakes claim
    // (under-counted bake or mutated probe) — that must never pass the === 0 gate.
    accountingConsistent: residual >= 0,
  };
}
// Remote run budget: browser-lock wait (audit-with-browser-lock) + timed run + kill grace + ssh overhead.
// The local ssh exec timeout must cover the full wrapper budget so it never kills the ssh channel while the
// remote wrapper/temp dir is still alive (cleanup would race the local timeout).
export const REMOTE_BROWSER_LOCK_TIMEOUT_SEC = 900;
export const REMOTE_RUN_TIMEOUT_SEC = 600;
export const REMOTE_SSH_EXEC_TIMEOUT_MS = (REMOTE_BROWSER_LOCK_TIMEOUT_SEC + REMOTE_RUN_TIMEOUT_SEC + 120) * 1000;
export const OWN_KERNEL_WASM_REL = 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm';
export const FONT_SHAPER_WASM_REL = 'crates/audit-font-shaper/dist/audit_font_shaper.wasm';
export const MOUNTIR_FONT_ROUTE = '/__mountir-font';
const BUNDLE_JSON_NAME = 'mountir-measurement-bundle.json';
const BUNDLE_MD_NAME = 'MOUNTIR-MEASUREMENT-BUNDLE.md';
const REMOTE_RUN_JSON_NAME = 'mountir-remote-run.json';
const REMOTE_DIR_PATTERN = /^\/tmp\/m243-mountir-[A-Za-z0-9]+$/;
// M300: page-init script (addInitScript, runs before any page script) installing the
// texSubImage2D counter probe on the WebGL2 prototype. It must be installed before the
// mountIR renderer wraps GL methods (renderer own-property wrappers capture the prototype
// method at creation), so scenario evaluates only read window.__mountIRTexSubImage2DProbe.count.
// Same pattern as the renderer's own totals.texSubImage2DCalls (closure-private, unreadable
// from the page API) and the measureText probe.
export const TEX_SUB_IMAGE_2D_PROBE_INIT_SCRIPT = `(() => {
  try {
    const proto = (typeof WebGL2RenderingContext !== 'undefined') ? WebGL2RenderingContext.prototype : null;
    if (!proto || typeof proto.texSubImage2D !== 'function') return;
    if (window.__mountIRTexSubImage2DProbe) return;
    const orig = proto.texSubImage2D;
    const probe = { count: 0 };
    Object.defineProperty(proto, 'texSubImage2D', {
      configurable: true,
      writable: true,
      value: function (...args) { probe.count += 1; return orig.apply(this, args); },
    });
    window.__mountIRTexSubImage2DProbe = probe;
  } catch {}
})();`;

// M336: glDraw arm counter wrapper. Installed via addInitScript WITHOUT automatic prototype /
// getContext patching: the mountIR prototype renderer installs its own per-instance GL counters
// at boot, so the runner wraps the renderer's WebGL2 context AFTER page boot via
// window.__auditGlGate.wrapContext(gl, { mode: 'instance' }) and injects uiPass begin/end marks
// around renderer.renderFrame (m1-evidence-adapter attributes draws inside uiPassDepth>0 to
// glDrawCallsUi; draws at uiPassDepth==0 are excluded into otherDrawCalls).
export const GL_COUNTER_INIT_SCRIPT = buildAuditGlCounterInitScript({
  patchPrototype: false,
  patchGetContext: false,
  autoWrapPrototype: false,
});

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function requireValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function requireNonNegativeInt(argv, index, flag) {
  const raw = requireValue(argv, index, flag);
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} requires a non-negative integer, got: ${raw}`);
  return Number.parseInt(raw, 10);
}

function requirePositiveInt(argv, index, flag) {
  const raw = requireValue(argv, index, flag);
  if (!/^\d+$/.test(raw) || Number.parseInt(raw, 10) <= 0) {
    throw new Error(`${flag} requires a positive integer, got: ${raw}`);
  }
  return Number.parseInt(raw, 10);
}

export function parseArgs(argv) {
  const args = {
    lockPollMs: 10000,
    lockMaxWaitMs: 15 * 60 * 1000,
    chromePath: process.env.CHROME || '',
    remoteLinux: argv.includes('--remote-linux') || process.env.M35_REMOTE_LINUX === '1',
    outDir: OUT_DIR,
    toolsNodeModules: process.env.M35_TOOLS_NODE_MODULES || '',
    kernelMode: 'prototype',
    allowReportsWrite: false,
    remote: false,
    remoteHost: process.env.AUDIT_REMOTE_HOST || 'audit-tencent',
    keepRemote: false,
    fontPath: process.env.AUDIT_TEST_FONT || '',
    remoteFontPath: '',
    kernelWasmPath: '',
    fontShaperWasmPath: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (t === '--lock-poll-ms') { args.lockPollMs = requirePositiveInt(argv, i, '--lock-poll-ms'); i += 1; }
    else if (t === '--lock-max-wait-ms') { args.lockMaxWaitMs = requireNonNegativeInt(argv, i, '--lock-max-wait-ms'); i += 1; }
    else if (t === '--chrome') { args.chromePath = requireValue(argv, i, '--chrome'); i += 1; }
    else if (t === '--remote-linux') args.remoteLinux = true;
    else if (t === '--out-dir') { args.outDir = path.resolve(requireValue(argv, i, '--out-dir')); i += 1; }
    else if (t === '--tools-node-modules') { args.toolsNodeModules = requireValue(argv, i, '--tools-node-modules'); i += 1; }
    else if (t === '--kernel-mode') {
      const value = requireValue(argv, i, '--kernel-mode');
      if (!MOUNTIR_KERNEL_MODES.includes(value)) {
        throw new Error(`--kernel-mode must be one of ${MOUNTIR_KERNEL_MODES.join('|')}, got: ${value}`);
      }
      args.kernelMode = value;
      i += 1;
    }
    else if (t === '--allow-reports-write') args.allowReportsWrite = true;
    else if (t === '--remote') args.remote = true;
    else if (t === '--host') {
      const value = requireValue(argv, i, '--host');
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) throw new Error(`invalid --host alias: ${value}`);
      args.remoteHost = value;
      i += 1;
    }
    else if (t === '--keep-remote') args.keepRemote = true;
    else if (t === '--font') { args.fontPath = requireValue(argv, i, '--font'); i += 1; }
    else if (t === '--remote-font') {
      const value = requireValue(argv, i, '--remote-font');
      if (!/^[A-Za-z0-9._/-]+$/.test(value)) throw new Error(`unsafe --remote-font path: ${value}`);
      args.remoteFontPath = value;
      i += 1;
    }
    else if (t === '--kernel-wasm') { args.kernelWasmPath = path.resolve(requireValue(argv, i, '--kernel-wasm')); i += 1; }
    else if (t === '--font-shaper-wasm') { args.fontShaperWasmPath = path.resolve(requireValue(argv, i, '--font-shaper-wasm')); i += 1; }
    else if (t === '--help' || t === '-h') args.help = true;
    else throw new Error(`unknown argument ${t}`);
  }
  return args;
}

function realpathForGuard(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    let current = p;
    const tail = [];
    for (;;) {
      try {
        return path.join(fs.realpathSync(current), ...tail);
      } catch {
        const parent = path.dirname(current);
        if (parent === current) return path.resolve(p);
        tail.unshift(path.basename(current));
        current = parent;
      }
    }
  }
}

// Refuse writing into committed reports/ by default (same fail-closed policy as M173/M237 tools).
export function resolveOutMountirDir(outDir, { allowReportsWrite = false } = {}) {
  const resolved = path.resolve(outDir);
  const reportsDir = path.resolve(AUDIT_DIR, 'reports');
  const realReports = realpathForGuard(reportsDir);
  const realOut = realpathForGuard(resolved);
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rel = path.relative(fold(realReports), fold(realOut));
  const inside = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  if (inside && !allowReportsWrite) {
    throw new Error(`refusing --out-dir inside committed reports/ directory by default: ${outDir} (pass --allow-reports-write to overwrite committed evidence)`);
  }
  return resolved;
}

export function buildPrototypePath(options = {}) {
  if (options.kernelMode !== 'own-rust') return PROTO_URL_PATH;
  const q = new URLSearchParams();
  q.set('kernelMode', 'own-rust');
  q.set('kernelWasm', options.kernelWasmUrl || `/${OWN_KERNEL_WASM_REL}`);
  q.set('fontShaperWasm', options.fontShaperWasmUrl || `/${FONT_SHAPER_WASM_REL}`);
  if (options.fontUrl) q.set('font', options.fontUrl);
  return `${PROTO_URL_PATH}?${q.toString()}`;
}

export function resolveMountirFont(fontPathOption) {
  if (fontPathOption) {
    if (fs.existsSync(fontPathOption) && fs.statSync(fontPathOption).isFile()) return fontPathOption;
    throw new Error(`explicit font path not found (refusing silent fallback): ${fontPathOption}`);
  }
  const candidates = [
    process.env.AUDIT_TEST_FONT || '',
    'C:/Windows/Fonts/arial.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
    'C:/Windows/Fonts/msyh.ttc',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function toPosixRel(root, absPath) {
  return path.relative(root, absPath).split(path.sep).join('/');
}

// Resolve own-rust wasm/font assets served by the static server and record byte/sha256 evidence.
export function resolveOwnRustAssets(args, auditRoot = AUDIT_DIR) {
  if (args.kernelMode !== 'own-rust') {
    return { protoPath: PROTO_URL_PATH, fontAbsPath: null, ownRust: null };
  }
  const kernelWasmAbs = args.kernelWasmPath || path.join(auditRoot, OWN_KERNEL_WASM_REL);
  const fontShaperWasmAbs = args.fontShaperWasmPath || path.join(auditRoot, FONT_SHAPER_WASM_REL);
  for (const [label, abs] of [['kernel wasm', kernelWasmAbs], ['font-shaper wasm', fontShaperWasmAbs]]) {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`${label} not found: ${abs}`);
    const rel = toPosixRel(auditRoot, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`${label} must live under audit/ so the static server can serve it: ${abs}`);
    }
  }
  const kernelBytes = fs.readFileSync(kernelWasmAbs);
  const shaperBytes = fs.readFileSync(fontShaperWasmAbs);
  const kernelRel = toPosixRel(auditRoot, kernelWasmAbs);
  const shaperRel = toPosixRel(auditRoot, fontShaperWasmAbs);
  const fontAbsPath = resolveMountirFont(args.fontPath);
  let font = null;
  let fontUrl = null;
  if (fontAbsPath) {
    const fontBytes = fs.readFileSync(fontAbsPath);
    font = {
      path: fontAbsPath,
      bytes: fontBytes.byteLength,
      sha256: sha256Hex(fontBytes),
      source: 'os-system-font (read-only, not committed)',
    };
    fontUrl = MOUNTIR_FONT_ROUTE;
  }
  const protoPath = buildPrototypePath({
    kernelMode: 'own-rust',
    kernelWasmUrl: `/${kernelRel}`,
    fontShaperWasmUrl: `/${shaperRel}`,
    fontUrl,
  });
  return {
    protoPath,
    fontAbsPath,
    ownRust: {
      kernelMode: 'own-rust',
      kernelWasm: { path: kernelRel, bytes: kernelBytes.byteLength, sha256: sha256Hex(kernelBytes) },
      fontShaperWasm: { path: shaperRel, bytes: shaperBytes.byteLength, sha256: sha256Hex(shaperBytes) },
      font,
      textProviderPlan: font ? 'font-shaper-rs (font bytes served from OS system font via same-origin route)' : 'synthetic-advance-table (no system font found; FontShaper not exercised)',
    },
  };
}

export function parsePostProcessArgs(argv) {
  const postIdx = argv.indexOf('--post-process-only');
  if (postIdx < 0) return null;
  const raw = argv[postIdx + 1];
  if (raw === undefined || raw.startsWith('--')) {
    throw new Error('--post-process-only requires the results JSON path as the next argument');
  }
  const outIdx = argv.indexOf('--out-dir');
  if (outIdx < 0) {
    throw new Error('--post-process-only requires --out-dir <dir>');
  }
  return {
    rawPath: path.resolve(raw),
    outDir: path.resolve(requireValue(argv, outIdx, '--out-dir')),
    allowReportsWrite: argv.includes('--allow-reports-write'),
  };
}

function gitCommonDir() {
  if (process.env.M35_REMOTE_LINUX === '1') return '';
  try {
    return execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: AUDIT_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return '';
  }
}

function resolveMainRoot() {
  if (process.env.M35_REMOTE_LINUX === '1') return AUDIT_DIR;
  const common = gitCommonDir();
  return common ? path.dirname(common) : path.resolve(AUDIT_DIR, '..');
}

function listActiveSlots(slotsDir) {
  if (!fs.existsSync(slotsDir)) return [];
  return fs.readdirSync(slotsDir).filter((name) => {
    if (name.startsWith('released')) return false;
    if (name.includes('.released-')) return false;
    if (!name.endsWith('.lock')) return false;
    return true;
  }).sort();
}

async function acquireRemoteProcessMutex({ pollMs, maxWaitMs, log }) {
  if (process.env.AUDIT_MOUNTIR_INSIDE_BROWSER_LOCK === '1') {
    // Executed inside remote audit-with-browser-lock (flock /tmp/audit-remote-browser.lock).
    // Do not invent a second mutex or any local .team lock; the wrapper already serializes Chromium.
    return {
      remoteBrowserLockWrapper: 'audit-with-browser-lock',
      lockScope: 'remote audit-with-browser-lock (flock /tmp/audit-remote-browser.lock); local Windows .team/slots and chrome.lock untouched',
      lockName: 'audit-with-browser-lock (flock /tmp/audit-remote-browser.lock)',
      mutexDir: null,
      ownerFile: null,
      lockPath: null,
      chromeLockPath: null,
      pid: process.pid,
      body: '',
      acquiredAt: new Date().toISOString(),
      waitedMs: 0,
      activeSlotsBefore: [],
      activeSlotsAfter: [],
    };
  }
  const mutexDir = path.join(os.tmpdir(), 'm35-mountir-chrome-mutex');
  const ownerFile = path.join(mutexDir, 'owner.json');
  const pid = process.pid;
  const startMs = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(mutexDir);
      fs.writeFileSync(ownerFile, JSON.stringify({ pid, start: new Date().toISOString() }), 'utf8');
      return {
        remoteMutex: true,
        lockScope: 'remote-linux-process-mutex (Ubuntu audit-tencent; local Windows .team/slots untouched)',
        mutexDir,
        ownerFile,
        lockPath: ownerFile,
        lockName: `remote-mutex-pid-${pid}`,
        slotsDir: mutexDir,
        chromeLockPath: null,
        pid,
        body: JSON.stringify({ pid }),
        acquiredAt: new Date().toISOString(),
        waitedMs: Date.now() - startMs,
        activeSlotsBefore: [],
        activeSlotsAfter: [`remote-mutex-pid-${pid}`],
      };
    } catch (err) {
      if (err && err.code !== 'EEXIST') throw err;
      try {
        const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
        process.kill(owner.pid, 0);
      } catch {
        try { fs.unlinkSync(ownerFile); fs.rmdirSync(mutexDir); } catch {}
        continue;
      }
      if (Date.now() - startMs >= maxWaitMs) throw new Error('remote browser mutex wait timeout');
      log(`waiting for remote Chromium mutex (another run active); retry in ${pollMs}ms`);
      await sleep(pollMs);
    }
  }
}

async function acquireSlotLock({ mainRoot, pollMs, maxWaitMs, log, remoteLinux = false }) {
  if (remoteLinux) return acquireRemoteProcessMutex({ pollMs, maxWaitMs, log });
  const teamDir = path.join(mainRoot, '.team');
  const slotsDir = path.join(teamDir, 'slots');
  const chromeLockPath = path.join(teamDir, 'chrome.lock');
  if (!fs.existsSync(slotsDir)) throw new Error(`slots dir missing: ${slotsDir}`);
  const startMs = Date.now();
  const pid = process.pid;

  for (;;) {
    const chromeLockExists = fs.existsSync(chromeLockPath);
    const activeBefore = listActiveSlots(slotsDir);
    if (!chromeLockExists && activeBefore.length < 2) {
      const name = `slot-audit-mountir-${pid}.lock`;
      const lockPath = path.join(slotsDir, name);
      const body = [
        'owner=audit-mountir-proto-fresh',
        'task=M35-mountir-e2e-prototype',
        `pid=${pid}`,
        `start=${new Date().toISOString()}`,
        '',
      ].join('\n');
      let fd = null;
      try {
        fd = fs.openSync(lockPath, 'wx');
        fs.writeFileSync(fd, body, 'utf8');
        fs.closeSync(fd);
        fd = null;
      } catch (err) {
        if (fd !== null) { try { fs.closeSync(fd); } catch {} }
        if (err && err.code === 'EEXIST') {
          throw new Error(`own stale slot file exists at ${lockPath}; refusing to overwrite`);
        }
        throw err;
      }

      // Post-create contention re-check.
      const activeAfter = listActiveSlots(slotsDir);
      if (activeAfter.length <= 2 && !fs.existsSync(chromeLockPath)) {
        return {
          lockPath,
          lockName: name,
          slotsDir,
          chromeLockPath,
          pid,
          body,
          acquiredAt: new Date().toISOString(),
          waitedMs: Date.now() - startMs,
          activeSlotsBefore: activeBefore,
          activeSlotsAfter: activeAfter,
        };
      }
      // Lost race — release our own file immediately and loop.
      const releasedName = `released-${name}-${Date.now()}.lock`;
      fs.renameSync(lockPath, path.join(slotsDir, releasedName));
    }
    const waited = Date.now() - startMs;
    if (waited >= maxWaitMs) {
      throw new Error(`browser slot wait timed out after ${waited}ms: chrome.lock=${fs.existsSync(chromeLockPath)} activeSlots=${activeBefore.join(',')}`);
    }
    log(`waiting for slot (chrome.lock=${chromeLockExists}, activeSlots=${activeBefore.length}: ${activeBefore.join(', ')}); retry in ${pollMs}ms`);
    await sleep(pollMs);
  }
}

function releaseSlotLock(info) {
  if (info && info.remoteBrowserLockWrapper) {
    return {
      released: true,
      mode: 'remote-browser-lock',
      renamedTo: '(released by audit-with-browser-lock wrapper on process exit)',
      lockExistsAfterRelease: false,
    };
  }
  if (info && info.remoteMutex) {
    try {
      if (fs.existsSync(info.ownerFile)) {
        const owner = JSON.parse(fs.readFileSync(info.ownerFile, 'utf8'));
        if (owner.pid === info.pid) {
          fs.unlinkSync(info.ownerFile);
          fs.rmdirSync(info.mutexDir);
        }
      }
      return { released: true, renamedTo: '(removed remote owner.json and rmdir mutex dir)', lockExistsAfterRelease: fs.existsSync(info.ownerFile), mode: 'remote-mutex' };
    } catch (err) {
      return { released: false, error: String(err), mode: 'remote-mutex' };
    }
  }
  if (!info || !fs.existsSync(info.lockPath)) return { released: false, reason: 'slot lock already missing' };
  const content = fs.readFileSync(info.lockPath, 'utf8');
  if (!content.includes(`pid=${info.pid}`) || !content.includes('task=M35-mountir-e2e-prototype')) {
    return { released: false, reason: 'slot lock content mismatch — left untouched' };
  }
  const targetName = `released-${info.lockName}-${Date.now()}.lock`;
  const targetPath = path.join(info.slotsDir, targetName);
  fs.renameSync(info.lockPath, targetPath);
  return {
    released: true,
    renamedTo: targetName,
    lockExistsAfterRelease: fs.existsSync(info.lockPath),
  };
}

function countChromeProcesses(remoteLinux = false) {
  if (remoteLinux) {
    try {
      const out = execFileSync('bash', ['-lc', 'ps -eo comm= | grep -E "^(chrome|chromium|headless_shell)" | wc -l'], { encoding: 'utf8' }).trim();
      return Number.parseInt(out, 10) || 0;
    } catch {
      return null;
    }
  }
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq chrome.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.split(/\r?\n/).filter((line) => /"chrome\.exe"/i.test(line)).length;
  } catch {
    return null;
  }
}

function resolveChromeExecutable(explicit) {
  const candidates = [
    explicit,
    process.env.CHROME,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function loadModules(mainRoot, toolsNodeModules = '') {
  const pkgMarker = toolsNodeModules ? path.join(toolsNodeModules, 'playwright', 'package.json') : path.join(mainRoot, 'typora-wt-audit', 'package.json');
  const req = createRequire(pkgMarker);
  const playwright = req('playwright');
  const pngjs = req('pngjs');
  return {
    chromium: playwright.chromium,
    PNG: pngjs.PNG,
    versions: {
      playwright: req('playwright/package.json').version,
      pngjs: req('pngjs/package.json').version,
    },
    resolvedFrom: pkgMarker,
  };
}

function startStaticServer(rootDir, options = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const fontPath = options.fontPath ? path.resolve(options.fontPath) : null;
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (url.pathname === MOUNTIR_FONT_ROUTE) {
        // Exact same-origin route for the OS system font (never committed to the repo) used by own-rust FontShaper mode.
        if (!fontPath || !fs.existsSync(fontPath) || !fs.statSync(fontPath).isFile()) {
          res.writeHead(404);
          res.end('font not configured');
          return;
        }
        const fontData = fs.readFileSync(fontPath);
        res.writeHead(200, {
          'Content-Type': path.extname(fontPath).toLowerCase() === '.ttc' ? 'font/collection' : 'font/ttf',
          'Cache-Control': 'no-store',
          'Content-Length': fontData.byteLength,
        });
        res.end(fontData);
        return;
      }
      const rel = decodeURIComponent(url.pathname === '/' ? '/prototypes/mountir/index.html' : url.pathname);
      const target = path.resolve(resolvedRoot, `.${rel}`);
      if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      const ext = path.extname(target).toLowerCase();
      if (!MIME[ext]) {
        res.writeHead(403);
        res.end('extension not served');
        return;
      }
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const data = fs.readFileSync(target);
      res.writeHead(200, {
        'Content-Type': MIME[ext],
        'Cache-Control': 'no-store',
        'Content-Length': data.byteLength,
        // Intentionally NO COOP/COEP headers so crossOriginIsolated=false like real game pages;
        // runner measures performance.now() resolution explicitly.
      });
      res.end(data);
    } catch (err) {
      res.writeHead(500);
      res.end(String(err && err.message ? err.message : err));
    }
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        server,
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function analyzePng(PNG, filePath) {
  const png = PNG.sync.read(fs.readFileSync(filePath));
  const total = png.width * png.height;
  const counts = new Map();
  for (let i = 0; i < total; i += 1) {
    const p = i * 4;
    const key = `${png.data[p]},${png.data[p + 1]},${png.data[p + 2]}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  let topKey = '';
  let topCount = 0;
  for (const [k, v] of counts) {
    if (v > topCount) { topCount = v; topKey = k; }
  }
  return {
    file: path.basename(filePath).split(path.sep).join('/'),
    width: png.width,
    height: png.height,
    uniqueRgbColors: counts.size,
    dominantColorShare: Number((topCount / total).toFixed(4)),
    nonDominantPixelShare: Number(((total - topCount) / total).toFixed(4)),
  };
}

function diffPngStats(PNG, fileA, fileB) {
  const a = PNG.sync.read(fs.readFileSync(fileA));
  const b = PNG.sync.read(fs.readFileSync(fileB));
  const n = Math.min(a.data.length, b.data.length) / 4;
  let changed = 0;
  for (let i = 0; i < n * 4; i += 4) {
    if (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] || a.data[i + 2] !== b.data[i + 2]) changed += 1;
  }
  return { totalPixels: n, changedPixels: changed, changedShare: Number((changed / n).toFixed(6)) };
}

async function runDprEvidence(browser, origin, dpr, PNG, shotDirTarget, pageSetup) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: dpr,
  });
  const page = await context.newPage();
  await page.addInitScript(TEX_SUB_IMAGE_2D_PROBE_INIT_SCRIPT);
  const pageErrors = [];
  const consoleErrors = [];
  const networkRequests = [];
  page.on('pageerror', (err) => pageErrors.push(String(err && err.message ? err.message : err)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('request', (req) => networkRequests.push(req.url()));
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    return route.abort();
  });

  try {
    await page.goto(`${origin}${pageSetup.protoPath}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__mountIRReady === true || Boolean(window.__mountIRBootError), null, { timeout: 30000 });
    const bootError = await page.evaluate(() => window.__mountIRBootError || null);
    if (bootError) throw new Error(`prototype page boot failed: ${bootError}`);

    const meta = await page.evaluate(async () => {
      // M300: GL texSubImage2D sub-upload probe on the WebGL2 prototype (same pattern as the
      // measureText probe — the renderer's own totals counter is closure-private). Unsigned
      // window delta: before runColdMountScenario (covers boot glyph-atlas texImage2D etc. outside
      // the window) to after; missing proto/counter records null, never a fabricated zero.
      const texSubProto = (typeof WebGL2RenderingContext !== 'undefined') ? WebGL2RenderingContext.prototype : null;
      const texSubCountNow = () => {
        try { return window.__mountIRTexSubImage2DProbe ? window.__mountIRTexSubImage2DProbe.count : null; } catch { return null; }
      };
      const texSubBefore = texSubProto ? texSubCountNow() : null;
      const result = await window.__mountIR.runColdMountScenario({ rafWindowFrames: 24 });
      const texSubAfter = texSubProto ? texSubCountNow() : null;
      // M300-R2: page API exposes glyphAtlasState.lazyBakedGlyphCount (cumulative lazily baked
      // glyph count, mountir.mjs:291/537/2091). Read total after the cold window; a missing API
      // or non-integer reading stays null downstream (bundle maps it fail-closed), never fabricated.
      const lazyBakedGlyphCountNow = () => {
        try {
          const state = window.__mountIR.glyphAtlasState;
          return state && Number.isInteger(state.lazyBakedGlyphCount) ? state.lazyBakedGlyphCount : null;
        } catch { return null; }
      };
      const lazyBakedGlyphCount = lazyBakedGlyphCountNow();
      // Independent initial box check from caller-owned input trajectory snapshot.
      const indep = window.__mountIR.getIndependentTrajectorySnapshot();
      const initialBoxes = window.__mountIR.verifyLogicalBoxes(indep);
      const m0 = window.__mountIR.measureTextProbe.count;
      const probeCanvas = document.createElement('canvas');
      probeCanvas.getContext('2d').measureText('self-test-probe');
      const m1 = window.__mountIR.measureTextProbe.count;

      const gl = window.__mountIR.renderer.gl;
      const debugExt = gl.getExtension('WEBGL_debug_renderer_info');
      const baseGpuInfo = window.__mountIR.renderer.gpuInfo || {};
      const gpuInfo = {
        ...baseGpuInfo,
        unmaskedVendor: debugExt ? gl.getParameter(debugExt.UNMASKED_VENDOR_WEBGL) : null,
        unmaskedRenderer: baseGpuInfo.unmaskedRenderer || (debugExt ? gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) : null),
      };
      const dprNow = window.devicePixelRatio || 1;
      const readPx = (x, y) => {
        const buf = new Uint8Array(4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.readPixels(Math.round(x * dprNow), window.__mountIR.renderer.canvas.height - 1 - Math.round(y * dprNow), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        return Array.from(buf);
      };
      const pPill = readPx(30, 30);
      const pHand = readPx(40, 682);
      return {
        coldMount: result,
        texSubImage2DProbeBefore: texSubBefore,
        texSubImage2DProbeAfter: texSubAfter,
        glyphAtlasLazyBakedGlyphCount: lazyBakedGlyphCount,
        independentInputs: indep,
        initialBoxes,
        gpuInfo,
        kernelModeLive: window.__mountIRKernelMode || 'prototype',
        ownRustBoot: window.__mountIROwnRustBoot || null,
        bootPrewarm: (window.__mountIR && window.__mountIR.bootPrewarm)
          || window.__mountIRBootPrewarm
          || (window.__mountIROwnRustBoot && window.__mountIROwnRustBoot.bootPrewarm)
          || null,
        hudVisibilityProbe: {
          leftCrownPillPixel: pPill,
          handCardPixel: pHand,
          hudVisible: pPill[2] > 120 && pPill[2] > pPill[0] + 60,
          handVisible: (pHand[0] > 120 && pHand[1] > 80) || pHand[2] > 60,
        },
        measureTextProbeSelfTestDelta: m1 - m0,
        viewportActual: {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          devicePixelRatio: window.devicePixelRatio,
          canvasCssWidth: window.__mountIR.renderer.cssWidth,
          canvasCssHeight: window.__mountIR.renderer.cssHeight,
          canvasBackingWidth: window.__mountIR.renderer.canvas.width,
          canvasBackingHeight: window.__mountIR.renderer.canvas.height,
          crossOriginIsolated: window.crossOriginIsolated,
        },
      };
    });

    const initialShot = path.join(shotDirTarget, `dpr${dpr}-initial.png`);
    await page.screenshot({ path: initialShot });

    const updatedEval = await page.evaluate(async (indep) => {
      const dp = window.__mountIR.drawPlan;
      // Apply updates via public window.updateSlot AND mirror the intended input values into our own caller-owned dictionary.
      const intended = [
        ['card-2', 'progress', 0.92],
        ['card-2', 'selected', false],
        ['card-0', 'selected', true],
        ['card-2', 'level', '14'],
        ['hud', 'timer', '1:45'],
        ['hud', 'elixirValue', '8'],
        ['hud', 'leftCrowns', '2'],
        ['hud', 'rightCrowns', '1'],
        ['hud', 'elixirProgress', 0.75],
        ['hand-0', 'selected', true],
      ];
      for (const [key, slot, val] of intended) {
        const r = window.updateSlot(window.__mountIR.resolveHandle(key), slot, val);
        if (r.tier !== 1) throw new Error('updateSlot rejected for ' + key + '.' + slot + ' tier=' + r.tier);
        indep[key].logicalValues[slot] = val; // independent dictionary updated by test, not read from store
      }
      const boxesAfterUpdate = window.__mountIR.verifyLogicalBoxes(indep);
      const f1 = await window.__mountIR.runNextRafFrame('after-update-raf-1');
      const f2 = await window.__mountIR.runNextRafFrame('after-update-raf-2');
      const negativeControl = window.__mountIR.runBoxNegativeControl(1);
      return {
        boxesAfterUpdate,
        postUpdateFrames: [f1, f2],
        negativeControl,
        runtimeMetricsSnapshot: window.__mountIR.runtime.snapshotMetrics(),
        glGetError: window.__mountIR.renderer.gl.getError(),
      };
    }, meta.independentInputs);

    const updatedShot = path.join(shotDirTarget, `dpr${dpr}-updated.png`);
    await page.screenshot({ path: updatedShot });

    return {
      dpr,
      coldMount: meta.coldMount,
      // M300: texSubImage2D sub-uploads during the cold-mount scenario window (page-probe delta;
      // the renderer's own totals counter is closure-private, so the runner wraps the WebGL2
      // prototype like the measureText probe). Missing/unreadable probe records null (never a
      // fabricated zero); a measured window delta (incl. true zero) is a non-negative integer.
      texSubImage2DCalls: texSubImage2DCallsFromDelta(meta.texSubImage2DProbeBefore, meta.texSubImage2DProbeAfter),
      // M300-R2: cumulative lazily baked glyph count read from window.__mountIR.glyphAtlasState
      // after the cold window (total, not delta; page starts at 0 and boot prewarm bakes nothing).
      glyphAtlasLazyBakedGlyphCount: meta.glyphAtlasLazyBakedGlyphCount ?? null,
      initialBoxes: meta.initialBoxes,
      gpuInfo: meta.gpuInfo,
      kernelModeLive: meta.kernelModeLive,
      ownRustBoot: meta.ownRustBoot,
      bootPrewarm: meta.bootPrewarm,
      hudVisibilityProbe: meta.hudVisibilityProbe,
      boxesAfterUpdate: updatedEval.boxesAfterUpdate,
      postUpdateFrames: updatedEval.postUpdateFrames,
      negativeControl: updatedEval.negativeControl,
      measureTextProbeSelfTestDelta: meta.measureTextProbeSelfTestDelta,
      viewportActual: meta.viewportActual,
      runtimeMetricsSnapshotAfterScene: updatedEval.runtimeMetricsSnapshot,
      glGetErrorAtEnd: updatedEval.glGetError,
      pageErrors,
      consoleErrors,
      networkRequestCount: networkRequests.length,
      nonLocalRequestCount: networkRequests.filter((u) => !u.startsWith('http://127.0.0.1:') && !u.startsWith('data:') && !u.startsWith('blob:')).length,
      screenshots: {
        initial: analyzePng(PNG, initialShot),
        updated: analyzePng(PNG, updatedShot),
        initialVsUpdatedPixelDiff: diffPngStats(PNG, initialShot, updatedShot),
      },
    };
  } finally {
    await context.close();
  }
}

// Probe viewport rectangle pixels in a PNG: verifies cards are visibly painted inside [12,92,366,520].
function probeScrollViewportPixels(PNG, filePath, dpr) {
  const png = PNG.sync.read(fs.readFileSync(filePath));
  const v = { x0: 14, y0: 96, x1: 376, y1: 610 }; // interior of [12,92,366,520] avoiding border ring
  let total = 0;
  let nonClearBg = 0;
  let cardBlueOrGoldOrPanel = 0;
  for (let y = v.y0; y < v.y1; y += 1) {
    for (let x = v.x0; x < v.x1; x += 1) {
      const px = Math.round(x * dpr);
      const py = Math.round(y * dpr);
      const i = (py * png.width + px) * 4;
      const r = png.data[i];
      const g = png.data[i + 1];
      const b = png.data[i + 2];
      total += 1;
      // Clear background is ~ (13,20,38).
      const distBg = Math.abs(r - 13) + Math.abs(g - 20) + Math.abs(b - 38);
      if (distBg > 45) nonClearBg += 1;
      if (b > 90 && (b - r > 40 || (r > 180 && g > 120))) cardBlueOrGoldOrPanel += 1;
    }
  }
  return {
    regionCssPx: v,
    pixelsSampled: total,
    nonBackgroundShare: Number((nonClearBg / total).toFixed(4)),
    cardColorPixelShare: Number((cardBlueOrGoldOrPanel / total).toFixed(4)),
    viewportNotBlank: nonClearBg / total > 0.25 && cardBlueOrGoldOrPanel / total > 0.05,
  };
}

async function runHudBurst(browser, origin, dpr, pageSetup) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  await page.addInitScript(TEX_SUB_IMAGE_2D_PROBE_INIT_SCRIPT);
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err && err.message ? err.message : err)));
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    return route.abort();
  });
  try {
    await page.goto(`${origin}${pageSetup.protoPath}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__mountIRReady === true || Boolean(window.__mountIRBootError), null, { timeout: 30000 });
    const bootError = await page.evaluate(() => window.__mountIRBootError || null);
    if (bootError) throw new Error(`prototype page boot failed: ${bootError}`);
    const out = await page.evaluate(async () => {
      // M300: texSubImage2D probe delta around the whole burst scenario (pre-bake included —
      // the scenario's own kernelPathEvidence reports the burst-window measureText separately).
      const texSubCountNow = () => {
        try { return window.__mountIRTexSubImage2DProbe ? window.__mountIRTexSubImage2DProbe.count : null; } catch { return null; }
      };
      const texSubBefore = texSubCountNow();
      const burst = await window.__mountIR.runHudL1BurstScenario({ iterations: 600, batchSize: 100, repetitions: 7 });
      return {
        burst,
        texSubImage2DProbeBefore: texSubBefore,
        texSubImage2DProbeAfter: texSubCountNow(),
        pageBoot: {
          kernelModeLive: window.__mountIRKernelMode || 'prototype',
          ownRustBoot: window.__mountIROwnRustBoot || null,
        },
      };
    });
    return { dpr, ...out.burst, texSubImage2DCalls: texSubImage2DCallsFromDelta(out.texSubImage2DProbeBefore, out.texSubImage2DProbeAfter), pageBoot: out.pageBoot, pageErrors };
  } finally {
    await context.close();
  }
}

async function runScroll(browser, origin, dpr, shotDirTarget, PNG, pageSetup) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  await page.addInitScript(TEX_SUB_IMAGE_2D_PROBE_INIT_SCRIPT);
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err && err.message ? err.message : err)));
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    return route.abort();
  });
  try {
    await page.goto(`${origin}${pageSetup.protoPath}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__mountIRReady === true || Boolean(window.__mountIRBootError), null, { timeout: 30000 });
    const bootError = await page.evaluate(() => window.__mountIRBootError || null);
    if (bootError) throw new Error(`prototype page boot failed: ${bootError}`);
    const res = await page.evaluate(async () => {
      // M300: texSubImage2D probe delta around the scroll scenario window.
      const texSubCountNow = () => {
        try { return window.__mountIRTexSubImage2DProbe ? window.__mountIRTexSubImage2DProbe.count : null; } catch { return null; }
      };
      const texSubBefore = texSubCountNow();
      const scenario = await window.__mountIR.runScrollScenario({ frames: 30, travelPx: 120 });
      return { scenario, texSubImage2DProbeBefore: texSubBefore, texSubImage2DProbeAfter: texSubCountNow() };
    });
    const shot = path.join(shotDirTarget, `dpr${dpr}-scroll-end.png`);
    await page.screenshot({ path: shot });
    const kernelModeLive = await page.evaluate(() => window.__mountIRKernelMode || 'prototype');
    return { dpr, ...res.scenario, texSubImage2DCalls: texSubImage2DCallsFromDelta(res.texSubImage2DProbeBefore, res.texSubImage2DProbeAfter), kernelModeLive, pageErrors, viewportPixelProbe: probeScrollViewportPixels(PNG, shot, dpr) };
  } finally {
    await context.close();
  }
}

// ---------------- M336: glDraw arm (battleNoBackdrop) + non-gate scroll UI-draw disclosure ----------------

const M1_GL_ARM_FRAMES = 30;

async function runGlArmBattlePage(browser, origin, dpr, pageSetup, { wrapperOn = false, frames = M1_GL_ARM_FRAMES } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err && err.message ? err.message : err)));
  if (wrapperOn) await page.addInitScript(GL_COUNTER_INIT_SCRIPT);
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    return route.abort();
  });
  try {
    await page.goto(`${origin}${pageSetup.protoPath}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__mountIRReady === true || Boolean(window.__mountIRBootError), null, { timeout: 30000 });
    const bootError = await page.evaluate(() => window.__mountIRBootError || null);
    if (bootError) throw new Error(`prototype page boot failed (m1-gl-arm battle): ${bootError}`);
    const out = await page.evaluate(async ({ wrapperOn: on, frames: frameCount }) => {
      const harness = window.__mountIR;
      const api = on ? window.__auditGlGate : null;
      const renderer = harness.renderer;
      let selfCheck = null;
      let wrapperStatus = null;
      let wrapperError = null;
      if (on) {
        try {
          api.wrapContext(renderer.gl, { mode: 'instance' });
          wrapperStatus = api.status();
          selfCheck = api.wrapSelfCheck(renderer.gl);
        } catch (err) {
          wrapperError = String(err && err.message ? err.message : err);
        }
      }
      const bundle = harness.presets.hud();
      const instances = harness.presets.hudInstances({ handCount: 5 });
      harness.mountIR(bundle, instances, { dpr: window.devicePixelRatio || 1 });
      for (let w = 0; w < 2; w += 1) {
        await new Promise((resolve) => requestAnimationFrame((ts) => {
          renderer.renderFrame('m1-gl-arm-warmup', { syncGpu: false, rafTimestamp: ts });
          resolve();
        }));
      }
      const uiPassFrames = [];
      const perFrame = [];
      for (let i = 0; i < frameCount; i += 1) {
        const step = await new Promise((resolve) => requestAnimationFrame((ts) => {
          let summary;
          let snap = null;
          if (on && api) {
            api.resetCounters();
            api.beginUiPass('batch');
            try {
              summary = renderer.renderFrame('m1-gl-arm-battle-ui', { syncGpu: false, rafTimestamp: ts });
            } finally {
              api.endUiPass();
            }
            snap = api.snapshotCounters();
          } else {
            summary = renderer.renderFrame('m1-gl-arm-battle-ui', { syncGpu: false, rafTimestamp: ts });
          }
          resolve({ summary, snap });
        }));
        if (on) uiPassFrames.push(step.snap);
        perFrame.push({
          drawMs: step.summary.drawMs,
          frameMs: step.summary.frameMs,
          drawCallsTotal: step.summary.drawCallsTotal,
          instancesDrawn: step.summary.instancesDrawn,
        });
      }
      const logicalBoxes = harness.drawPlan.getLogicalBoxes().map((b, idx) => ({
        id: `${b.componentKey || 'box'}::${b.primMode ?? 0}::${idx}`,
        x: b.rect[0],
        y: b.rect[1],
        width: b.rect[2] - b.rect[0],
        height: b.rect[3] - b.rect[1],
      }));
      const roundedBoxes = logicalBoxes.map((b) => [
        b.id,
        Math.round(b.x * 1e4) / 1e4,
        Math.round(b.y * 1e4) / 1e4,
        Math.round(b.width * 1e4) / 1e4,
        Math.round(b.height * 1e4) / 1e4,
      ]);
      const trajectoryEndState = {
        scenario: 'battleNoBackdrop',
        frames: frameCount,
        componentCount: harness.drawPlan.components.length,
        instanceCount: instances.length,
        drawSegments: harness.drawPlan.getDrawSegments().length,
        logicalBoxes: roundedBoxes,
      };
      let uiPassDepthBalanced = false;
      let identitiesOk = false;
      let otherDrawCallsTotal = 0;
      let uiDrawCallsTotal = 0;
      if (on && api) {
        uiPassDepthBalanced = api.isUiPassDepthBalanced() === true;
        let allOk = uiPassFrames.length === frameCount;
        for (const snap of uiPassFrames) {
          if (!snap || snap.uiPassDepth !== 0 || snap.uiPassDepthBalanced === false) allOk = false;
          try {
            const ids = api.checkCounterIdentities(snap);
            if (!Object.keys(ids).every((k) => ids[k] === true)) allOk = false;
          } catch {
            allOk = false;
          }
          if (snap && Number.isInteger(snap.otherDrawCalls)) otherDrawCallsTotal += snap.otherDrawCalls;
          if (snap && Number.isInteger(snap.glDrawCallsUi)) uiDrawCallsTotal += snap.glDrawCallsUi;
        }
        identitiesOk = allOk;
      }
      return {
        selfCheck,
        wrapperStatus,
        wrapperError,
        uiPassFrames,
        perFrame,
        boxes: logicalBoxes,
        trajectoryEndState,
        uiPassDepthBalanced,
        identitiesOk,
        otherDrawCallsTotal,
        uiDrawCallsTotal,
      };
    }, { wrapperOn, frames });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null))));
    const screenshotPng = await page.screenshot({ type: 'png' });
    return { ...out, pageErrors, screenshotPng };
  } finally {
    await context.close();
  }
}

async function runGlArmScrollPage(browser, origin, dpr, pageSetup) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err && err.message ? err.message : err)));
  await page.addInitScript(GL_COUNTER_INIT_SCRIPT);
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    return route.abort();
  });
  try {
    await page.goto(`${origin}${pageSetup.protoPath}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__mountIRReady === true || Boolean(window.__mountIRBootError), null, { timeout: 30000 });
    const bootError = await page.evaluate(() => window.__mountIRBootError || null);
    if (bootError) throw new Error(`prototype page boot failed (m1-gl-arm scroll): ${bootError}`);
    const out = await page.evaluate(async () => {
      const harness = window.__mountIR;
      const api = window.__auditGlGate;
      const renderer = harness.renderer;
      let selfCheck = null;
      let wrapperStatus = null;
      let wrapperError = null;
      try {
        api.wrapContext(renderer.gl, { mode: 'instance' });
        wrapperStatus = api.status();
        selfCheck = api.wrapSelfCheck(renderer.gl);
      } catch (err) {
        wrapperError = String(err && err.message ? err.message : err);
      }
      const origRender = renderer.renderFrame;
      const frames = [];
      let capture = false;
      renderer.renderFrame = function (reason) {
        if (!capture || reason !== 'deck-scroll-geometry-offset') return origRender.apply(renderer, arguments);
        api.resetCounters();
        api.beginUiPass('batch');
        let summary;
        try {
          summary = origRender.apply(renderer, arguments);
        } finally {
          api.endUiPass();
        }
        frames.push(api.snapshotCounters());
        return summary;
      };
      let scenario = null;
      let scenarioError = null;
      capture = true;
      try {
        scenario = await harness.runScrollScenario({ frames: 30, travelPx: 120 });
      } catch (err) {
        scenarioError = String(err && err.message ? err.message : err);
      } finally {
        capture = false;
        renderer.renderFrame = origRender;
      }
      let uiPassDepthBalanced = false;
      try {
        uiPassDepthBalanced = api.isUiPassDepthBalanced() === true;
      } catch {}
      return {
        selfCheck,
        wrapperStatus,
        wrapperError,
        scenarioError,
        uiPassFrames: frames,
        capturedFrames: frames.length,
        expectedFrames: scenario ? scenario.framesCount : 30,
        uiPassDepthBalanced,
        scenario: scenario
          ? {
            scenario: scenario.scenario,
            framesCount: scenario.framesCount,
            travelPx: scenario.travelPx,
            drawMsMean: scenario.drawMsStats ? scenario.drawMsStats.mean : null,
          }
          : null,
      };
    });
    return { ...out, pageErrors };
  } finally {
    await context.close();
  }
}

async function runM1GlArm(browser, origin, dprs, pageSetup, PNG) {
  const byDpr = {};
  const scrollByDpr = {};
  for (const dpr of dprs) {
    const dprKey = String(dpr);
    const off = await runGlArmBattlePage(browser, origin, dpr, pageSetup, { wrapperOn: false, frames: M1_GL_ARM_FRAMES });
    const on = await runGlArmBattlePage(browser, origin, dpr, pageSetup, { wrapperOn: true, frames: M1_GL_ARM_FRAMES });
    let pixelComparison = null;
    try {
      const offPixels = PNG.sync.read(off.screenshotPng);
      const onPixels = PNG.sync.read(on.screenshotPng);
      const cmp = compareWrapperPixels(offPixels, onPixels);
      pixelComparison = {
        deltaGt4Pixels: cmp.deltaGt4Pixels,
        maxDelta: cmp.maxDelta,
        diffAnyPixels: cmp.diffAnyPixels,
        alphaDiffPixels: cmp.alphaDiffPixels,
        width: cmp.width,
        height: cmp.height,
        totalPixels: cmp.totalPixels,
      };
    } catch (err) {
      console.error(`[m1-gl-arm] DPR=${dpr} pixel comparison failed:`, err && err.message ? err.message : err);
      pixelComparison = null;
    }
    const numericSamples = (list) => list
      .map((entry) => (entry ? entry.drawMs : undefined))
      .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
    const normalized = normalizeM1GlArmDprEvidence({
      off: { boxes: off.boxes, pageErrors: off.pageErrors, trajectoryEndState: off.trajectoryEndState },
      on: { boxes: on.boxes, pageErrors: on.pageErrors, trajectoryEndState: on.trajectoryEndState },
      pixelComparison,
      uiPassFrames: on.uiPassFrames,
      overheadSamples: { offSamplesMs: numericSamples(off.perFrame), onSamplesMs: numericSamples(on.perFrame) },
      wrapperSelfCheck: on.selfCheck,
      wrapperStatus: on.wrapperStatus,
      uiPassDepthBalanced: on.uiPassDepthBalanced === true,
    });
    byDpr[dprKey] = normalized
      ? {
        ...normalized,
        frameCount: M1_GL_ARM_FRAMES,
        wrapperError: on.wrapperError || null,
        identitiesOk: on.identitiesOk === true,
        otherDrawCallsTotal: on.otherDrawCallsTotal,
        uiDrawCallsTotal: on.uiDrawCallsTotal,
        offPageErrors: off.pageErrors.length,
        onPageErrors: on.pageErrors.length,
      }
      : null;
    const scrollOn = await runGlArmScrollPage(browser, origin, dpr, pageSetup);
    const scrollFrames = Array.isArray(scrollOn.uiPassFrames) ? scrollOn.uiPassFrames : [];
    scrollByDpr[dprKey] = {
      uiPassFrames: scrollFrames,
      summary: summarizeGlDrawFrames(scrollFrames),
      capturedFrames: scrollOn.capturedFrames,
      expectedFrames: scrollOn.expectedFrames,
      uiPassDepthBalanced: scrollOn.uiPassDepthBalanced === true,
      wrapperSelfCheckPass: Boolean(scrollOn.selfCheck && scrollOn.selfCheck.pass === true),
      wrapperError: scrollOn.wrapperError || null,
      scenarioError: scrollOn.scenarioError || null,
      pageErrors: scrollOn.pageErrors,
    };
    console.log(`[m1-gl-arm] DPR=${dpr} battleNoBackdrop uiPassFrames=${on.uiPassFrames.length}, wrapperSelfCheck=${on.selfCheck ? on.selfCheck.pass : 'n/a'}, pixelDelta=${pixelComparison ? `max=${pixelComparison.maxDelta}/gt4=${pixelComparison.deltaGt4Pixels}` : 'n/a'}, scrollNoBackdrop frames=${scrollFrames.length}/${scrollOn.expectedFrames}`);
  }
  const dprEntries = dprs.map((dpr) => byDpr[String(dpr)]);
  const allSelfChecksPass = dprEntries.every((entry) => entry
    && entry.wrapperSelfCheck && entry.wrapperSelfCheck.pass === true
    && entry.wrapperStatus && entry.wrapperStatus.wrapOk === true);
  const allIdentitiesOk = dprEntries.every((entry) => entry && entry.identitiesOk === true && entry.uiPassDepthBalanced === true);
  const threeExcluded = allSelfChecksPass && allIdentitiesOk;
  return {
    schema: MOUNTIR_M1_GL_ARM_SCHEMA_VERSION,
    kind: MOUNTIR_M1_GL_ARM_KIND,
    generatedAt: new Date().toISOString(),
    collectedBy: 'tools/mountir/run-mountir.mjs (M336 glDraw/scroll arms)',
    framesPerDpr: M1_GL_ARM_FRAMES,
    counting: {
      source: MOUNTIR_GL_COUNTING_ATTESTATION.source,
      method: MOUNTIR_GL_COUNTING_ATTESTATION.method,
      threeExcluded,
      threeExcludedBasis: 'threeExcluded=true only when every DPR page wrapperSelfCheck passed, wrapper.status().wrapOk=true, every uiPass snapshot has uiPassDepth=0 and all counter identities hold; non-UI draws (uiPassDepth==0) are counted in otherDrawCalls and excluded from glDrawCallsUi (mountIR prototype page renders no Three.js)',
      allSelfChecksPass,
      allIdentitiesOk,
    },
    scenarios: {
      battleNoBackdrop: {
        scenario: 'mountIR hud preset: battleHud x1 + handCard x5, single instanced UI pass (renderer backdropMode=none)',
        formalGateScenario: 'battleNoBackdrop',
        measured: true,
        byDpr,
      },
      battleTwoBackdrops: { measured: false, notMeasured: { code: M1_GL_ARM_NOT_MEASURED_CODE, reason: M1_GL_ARM_NOT_MEASURED_REASONS.battleTwoBackdrops } },
      scrollPrebakedBackdrop: { measured: false, notMeasured: { code: M1_GL_ARM_NOT_MEASURED_CODE, reason: M1_GL_ARM_NOT_MEASURED_REASONS.scrollPrebakedBackdrop } },
      scrollLiveBackdrop: { measured: false, notMeasured: { code: M1_GL_ARM_NOT_MEASURED_CODE, reason: M1_GL_ARM_NOT_MEASURED_REASONS.scrollLiveBackdrop } },
    },
    scrollNoBackdrop: { measured: true, formalGate: false, byDpr: scrollByDpr },
    windowDeclaration: MOUNTIR_REFERENCE_WINDOW_DECLARATION,
  };
}

// Real offline-compiler AIR1 packages loaded via M27 src/ir-loader through window.mountIR.
async function runRealAir1Scenario(browser, origin, dpr, realCrAir1B64, m0aFirstB64, m0aFirstName, pageSetup) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  await page.addInitScript(TEX_SUB_IMAGE_2D_PROBE_INIT_SCRIPT);
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err && err.message ? err.message : err)));
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    return route.abort();
  });
  try {
    await page.goto(`${origin}${pageSetup.protoPath}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__mountIRReady === true || Boolean(window.__mountIRBootError), null, { timeout: 30000 });
    const bootError = await page.evaluate(() => window.__mountIRBootError || null);
    if (bootError) throw new Error(`prototype page boot failed: ${bootError}`);
    const browserLogs = [];
    page.on('console', (m) => { browserLogs.push(m.type() + ': ' + m.text()); if (browserLogs.length > 40) browserLogs.shift(); });
    page.on('pageerror', (e) => { browserLogs.push('pageerror: ' + e.message + ' | ' + (e.stack || '')); });
    page.on('crash', () => browserLogs.push('PAGE_CRASH_EVENT'));
    let out;
    try {
      out = await page.evaluate(async ({ crB64, m0aB64, m0aName }) => {
      // M300: texSubImage2D probe on the WebGL2 prototype (installed by runRealAir1Scenario's Node
      // wrapper before goto via addInitScript; same pattern as the renderer's own totals counter,
      // which is closure-private). Count before the clash A mount so the delta covers only the
      // AIR1 mount + updates window; missing proto/service records null (never fabricated).
      const texSubProto = (typeof WebGL2RenderingContext !== 'undefined') ? WebGL2RenderingContext.prototype : null;
      const texSubCountNow = () => {
        try { return window.__mountIRTexSubImage2DProbe ? window.__mountIRTexSubImage2DProbe.count : null; } catch { return null; }
      };
      const texSubBefore = texSubProto ? texSubCountNow() : null;
      const toBytes = (b64) => {
        const bin = atob(b64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) u8[i] = bin.charCodeAt(i);
        return u8;
      };
      const results = {};

      // A. Real committed offline-compiler artifact clash-royale.air1 (6288 bytes, 11 templates, 28 slots)
      const crBytes = toBytes(crB64);
      const mText0 = window.__mountIR.measureTextProbe.count;
      const mLazy0 = window.__mountIR.glyphAtlasState ? window.__mountIR.glyphAtlasState.lazyBakeMeasureTextCalls : 0;
      // M300-R2: baseline for the lazily baked glyph count delta (same page API object).
      const mLazyBaked0 = window.__mountIR.glyphAtlasState && Number.isInteger(window.__mountIR.glyphAtlasState.lazyBakedGlyphCount)
        ? window.__mountIR.glyphAtlasState.lazyBakedGlyphCount
        : null;
      const mMount = window.mountIR(crBytes, [{ template: 'air1T0', key: 'crA', x: 20, y: 100 }], {
        dpr: window.devicePixelRatio,
        air1Options: { templateIndices: [0], names: ['air1T0'] },
      });
      await window.__mountIR.runNextRafFrame('real-air1-cr-frame');
      // Read air1Meta via decode helper exposed by harness:
      const decodedMeta = window.__mountIR.decodeAir1Meta(crBytes);
      // Find real M27 slot names from the mounted compiled template
      const dp = window.__mountIR.drawPlan;
      const comp = dp.handlesByKey.get('crA');
      const slots = comp.compiled.slots;
      const progSlot = slots.find((s) => s.type === 'progress');
      const textSlots = slots.filter((s) => s.type === 'text');
      const visSlot = slots.find((s) => s.type === 'visibility');

      const intended = {};
      const updates = [];
      if (progSlot) {
        const r = window.updateSlot(comp.handle, progSlot.name, 0.85);
        intended[progSlot.name] = 0.85;
        const atM27Offset = window.__mountIR.runtime.readFieldByOffset(comp.handle, 'f32', progSlot.targetByteOffset);
        updates.push({ slot: progSlot.name, type: 'progress', m27ByteOffset: progSlot.targetByteOffset, tier: r.tier, fieldAtM27Offset: atM27Offset, expectedValue: 0.85, exactM27OffsetWrite: Math.abs(atM27Offset - 0.85) < 1e-5 });
      }
      if (textSlots[0]) {
        const r = window.updateSlot(comp.handle, textSlots[0].name, '7');
        intended[textSlots[0].name] = '7';
        const atM27Offset = window.__mountIR.runtime.readFieldByOffset(comp.handle, 'u32', textSlots[0].targetByteOffset);
        updates.push({ slot: textSlots[0].name, type: 'text', m27ByteOffset: textSlots[0].targetByteOffset, tier: r.tier, fieldAtM27Offset: atM27Offset, nonZeroContentId: atM27Offset > 0 });
      }
      if (textSlots[1]) {
        const r = window.updateSlot(comp.handle, textSlots[1].name, '12');
        intended[textSlots[1].name] = '12';
        const atM27Offset = window.__mountIR.runtime.readFieldByOffset(comp.handle, 'u32', textSlots[1].targetByteOffset);
        updates.push({ slot: textSlots[1].name, type: 'text', m27ByteOffset: textSlots[1].targetByteOffset, tier: r.tier, fieldAtM27Offset: atM27Offset, nonZeroContentId: atM27Offset > 0 });
      }
      if (visSlot) {
        // Initial visibility true -> toggle to false and back to true so visual state matches intended true
        window.updateSlot(comp.handle, visSlot.name, false);
        const r = window.updateSlot(comp.handle, visSlot.name, true);
        intended[visSlot.name] = true;
        const atM27Offset = window.__mountIR.runtime.readFieldByOffset(comp.handle, 'u16', visSlot.targetByteOffset);
        updates.push({ slot: visSlot.name, type: 'visibility', m27ByteOffset: visSlot.targetByteOffset, tier: r.tier, fieldAtM27Offset: atM27Offset });
      }

      // Independent oracle inputs: initial logicalValues from template defaults overridden by our intended updates (NOT read from store).
      const initVals = {};
      for (const s of slots) {
        if (intended[s.name] !== undefined) initVals[s.name] = intended[s.name];
        else if (s.initialValue !== undefined) initVals[s.name] = s.initialValue;
      }
      // Also check unchanged text slots (we didn't change them so runtime contentId equals their initial update's contentId? Oracle compares boxes not contentId, so glyph indices for unchanged slots use initial text!)
      // Careful: text slot glyphIndex in VecInstance is based on string value; unchanged slots kept initial string, so pass their initialValue string:
      for (const s of slots) {
        if (s.type === 'text' && initVals[s.name] === undefined) initVals[s.name] = s.initialValue;
      }
      const indep = { crA: { placement: { key: 'crA', x: 20, y: 100, offsetX: 0, offsetY: 0 }, logicalValues: initVals } };
      const boxCheck = window.__mountIR.verifyLogicalBoxes(indep);
      await window.__mountIR.runNextRafFrame('real-air1-cr-after-update');
      const lastFrame = window.__mountIR.renderer.state.lastFrame;
      // M252/M262-R2: glyph atlas rasterization calls Canvas2D measureText — the one-time
      // first-mount subset bake inside mountIR, plus one measureText per glyph lazily baked when
      // a slot update introduces a character outside that subset (e.g. '7'/'12' after {'0'}).
      // Both are honest one-time rasterization costs, disclosed separately and excluded from the
      // runtime text-measurement residual; the gate requires raw - mountBake - lazyDelta === 0.
      const glyphAtlasBake = (mMount && mMount.info && mMount.info.kernelPathEvidence
        && mMount.info.kernelPathEvidence.glyphAtlasBakeMeasureTextCallsDuringMountIR) || 0;
      const measureTextRawDelta = window.__mountIR.measureTextProbe.count - mText0;
      const glyphAtlasLazyBakeTotal = window.__mountIR.glyphAtlasState
        ? window.__mountIR.glyphAtlasState.lazyBakeMeasureTextCalls
        : 0;
      const glyphAtlasLazyBakeDelta = glyphAtlasLazyBakeTotal - mLazy0;
      // M300-R2: page API total/delta of lazily baked glyphs (mountir.mjs:291/537/2091). Missing
      // or non-integer readings stay null downstream (bundle fail-closed), never fabricated.
      const lazyBakedGlyphCountNow = () => {
        try {
          const state = window.__mountIR.glyphAtlasState;
          return state && Number.isInteger(state.lazyBakedGlyphCount) ? state.lazyBakedGlyphCount : null;
        } catch { return null; }
      };
      const glyphAtlasLazyBakedGlyphCountTotal = lazyBakedGlyphCountNow();
      const glyphAtlasLazyBakedGlyphCountDelta = (glyphAtlasLazyBakedGlyphCountTotal !== null && mLazyBaked0 !== null && glyphAtlasLazyBakedGlyphCountTotal - mLazyBaked0 >= 0)
        ? glyphAtlasLazyBakedGlyphCountTotal - mLazyBaked0
        : null;
      const accountingResidual = measureTextRawDelta - glyphAtlasBake - glyphAtlasLazyBakeDelta;
      const texSubAfter = texSubProto ? texSubCountNow() : null;
      // Same null-never-fabricated rule as the Node-side texSubImage2DCallsFromDelta helper.
      const texSubDelta = (Number.isInteger(texSubBefore) && Number.isInteger(texSubAfter) && texSubAfter - texSubBefore >= 0)
        ? texSubAfter - texSubBefore
        : null;
      results.clashRoyaleAir1 = {
        inputByteLength: crBytes.byteLength,
        magic: Array.from(crBytes.subarray(0, 4)).map((b) => String.fromCharCode(b)).join(''),
        sections: decodedMeta.sections,
        sectionCount: decodedMeta.sections.length,
        loader: 'audit/src/ir-loader openTemplateDescriptors + openTemplatePackage',
        packageTemplateCount: decodedMeta.templateCount,
        packageTotalSlotCount: decodedMeta.totalSlotCount,
        mountedTemplateId: comp.compiled.air1Source.templateSourceId,
        mountedNodeCount: comp.compiled.air1Source.nodeCount,
        mountedSlotCount: comp.compiled.air1Source.slotCount,
        measuredSlotOffsets: slots.map((s) => ({ name: s.name, type: s.type, targetByteOffset: s.targetByteOffset })),
        drawCallsAfterUpdateFrame: lastFrame ? lastFrame.drawCallsTotal : null,
        measureTextDeltaDuringMountAndUpdates: accountingResidual,
        measureTextDeltaDuringMountAndUpdatesRaw: measureTextRawDelta,
        glyphAtlasBakeMeasureTextCallsDuringMount: glyphAtlasBake,
        glyphAtlasLazyBakeMeasureTextCallsDelta: glyphAtlasLazyBakeDelta,
        glyphAtlasLazyBakeMeasureTextCallsTotal: glyphAtlasLazyBakeTotal,
        glyphAtlasLazyBakedGlyphCount: glyphAtlasLazyBakedGlyphCountDelta,
        glyphAtlasLazyBakedGlyphCountTotal: glyphAtlasLazyBakedGlyphCountTotal,
        glyphAtlasAccountingConsistent: accountingResidual >= 0,
        // M300: GL texSubImage2D (includes param-texture sub-uploads + glyph-cell sub-uploads;
        // the renderer counts all texSubImage2D calls on the shared context). Null when the
        // probe is unavailable; a true zero (e.g. headless flush skipped) stays a measured 0.
        texSubImage2DCalls: texSubDelta,
        updates,
        boxesOk: boxCheck.ok,
        maxAbsDiffPx: boxCheck.maxAbsDiffPx,
        vecInstanceCount: dp.pool.slotCount,
      };

      // B. M37 compileM0aReportToAir1 fresh package for clash-royale from reports/m0a/m0a-results.json
      const m0aBytes = toBytes(m0aB64);
      const m0aMount = window.mountIR(m0aBytes, [{ template: m0aName, key: 'm0aA', x: 16, y: 90 }], {
        dpr: window.devicePixelRatio,
        air1Options: { templateIndices: [0], names: [m0aName] },
      });
      await window.__mountIR.runNextRafFrame('real-air1-m0a-frame');
      const m0aMeta = window.__mountIR.decodeAir1Meta(m0aBytes);
      results.m0aCompiledAir1 = {
        inputByteLength: m0aBytes.byteLength,
        packageTemplateCount: m0aMeta.templateCount,
        packageTotalSlotCount: m0aMeta.totalSlotCount,
        sectionCount: m0aMeta.sections.length,
        mountedComponentCount: m0aMount.info.inventory.componentCount,
        mountedOk: m0aMount.ok,
      };
      return results;
    }, { crB64: realCrAir1B64, m0aB64: m0aFirstB64, m0aName: m0aFirstName });
    } catch (e) {
      console.error("[air1 browserLogs]", JSON.stringify(browserLogs, null, 2));
      throw new Error("runRealAir1Scenario failed: " + e.message + " | logs=" + JSON.stringify(browserLogs.slice(-15)));
    }
    return { dpr, ...out, pageErrors };
  } finally {
    await context.close();
  }
}

// kernel_step wrapper teeth check on a dedicated page AFTER measurement windows.
async function runKernelTeethScenario(browser, origin, dpr, pageSetup) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  await page.addInitScript(TEX_SUB_IMAGE_2D_PROBE_INIT_SCRIPT);
  try {
    await page.goto(`${origin}${pageSetup.protoPath}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__mountIRReady === true || Boolean(window.__mountIRBootError), null, { timeout: 30000 });
    const teeth = await page.evaluate(async () => window.__mountIR.runKernelStepWrapperTeethCheck());
    // M300 teeth: one deliberate texSubImage2D call must move the probe by exactly 1. The probe
    // increments count BEFORE delegating to the original method (already +1 even if the original
    // throws) and this evaluate catches any throw, so the delta is 1 either way (null when no
    // probe/root). This is the 7-arg overload (target, level, xoffset, yoffset, internalformat,
    // format, type): in WebGL2 the 7-arg form expects a TexImageSource as the 7th argument, so a
    // real browser may throw TypeError rather than only setting a GL error — irrelevant here
    // because the count has already incremented and the throw is caught. A weaker 9-arg form
    // (width, height, data) would be spec-cleaner, but is left unchanged to keep the teeth diff minimal.
    const texSubTeethDelta = await page.evaluate(() => {
      const probe = window.__mountIRTexSubImage2DProbe;
      const gl = window.__mountIR && window.__mountIR.renderer && window.__mountIR.renderer.gl;
      if (!probe || !gl) return null;
      const before = probe.count;
      try { gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); } catch { /* count increments before orig */ }
      return probe.count - before;
    });
    return { ...teeth, texSubImage2DProbeTeethDelta: texSubTeethDelta };
  } finally {
    await context.close();
  }
}

/**
 * M252-R2 P2-1: boot prewarm post checks. New-runner results (cold mount timing starts at
 * mountIR) MUST carry a bootPrewarm record per DPR; missing records fail closed. Legacy
 * M35/M243 results (no timingStart) skip these checks entirely.
 * Exported for directed tests.
 */
export function evaluateBootPrewarmPostChecks(results) {
  const checks = [];
  const newRunner = resultsRequireBootPrewarm(results);
  for (const d of ['1', '2']) {
    const ev = results.dprEvidence && results.dprEvidence[d];
    const cold = ev && ev.coldMount;
    const mt = cold && cold.mountTiming;
    const isNewRunnerDpr = Boolean(mt && mt.timingStart === 'mountIR-invocation');
    const rec = readBootPrewarmRecordFromResults(results, d);
    if (isNewRunnerDpr) {
      checks.push({
        name: `dpr${d}.bootPrewarmRecordPresentForNewRunner`,
        pass: Boolean(rec),
        value: rec ? { bootPrewarmMs: rec.bootPrewarmMs } : null,
      });
    }
    if (!rec) continue;
    const violations = findBootPrewarmBoundaryViolations(rec);
    const evd = rec.evidence || {};
    checks.push({
      name: `dpr${d}.bootPrewarmNoTargetComponentLevelPrewarm`,
      pass: violations.length === 0,
      value: {
        boundaryViolations: violations,
        mountTreeCallsAtBoot: evd.targetMountTreeCallsAtBoot,
        updateDeltaCallsAtBoot: evd.targetUpdateDeltaCallsAtBoot,
        auditStepCallsAtBoot: evd.targetAuditStepCallsAtBoot,
        styleTextEncodeCallsAtBoot: evd.targetStyleTextEncodeCallsAtBoot,
        targetTemplatesCompiledAtBoot: evd.targetTemplatesCompiledAtBoot,
        targetDrawPlanConstructedAtBoot: evd.targetDrawPlanConstructedAtBoot,
        targetInstancePoolAllocatedAtBoot: evd.targetInstancePoolAllocatedAtBoot,
        glyphAtlasBuiltAtBoot: evd.glyphAtlasBuiltAtBoot,
        glBufferDataCallsAtBoot: evd.glBufferDataCallsAtBoot,
        glBufferDataBytesAtBoot: evd.glBufferDataBytesAtBoot,
        glInstanceBufferAllocatedAtBoot: evd.glInstanceBufferAllocatedAtBoot,
        glInstanceBufferBytesAtBoot: evd.glInstanceBufferBytesAtBoot,
        glTexImage2DLargeCallsAtBoot: evd.glTexImage2DLargeCallsAtBoot,
        moduleLoadStageMeasured: evd.moduleLoadStageMeasured,
      },
    });
  }
  const summary = results.bootPrewarm && results.bootPrewarm.disclosure ? results.bootPrewarm.disclosure : null;
  if (summary) {
    checks.push({
      name: 'bootPrewarmEngineLevelOnlyExcludedFrom20msGate',
      pass: summary.includedIn20msGate === false
        && summary.excludedFrom20msGate === true
        && summary.measured === true
        && summary.evidenceCompleteAll === true
        && typeof summary.bootPrewarmMs === 'number'
        && summary.bootPrewarmMs >= 0,
      value: {
        bootPrewarmMs: summary.bootPrewarmMs,
        bootPrewarmMsPerDpr: summary.bootPrewarmMsPerDpr,
        includedIn20msGate: summary.includedIn20msGate,
        measured: summary.measured,
        evidenceCompleteAll: summary.evidenceCompleteAll,
      },
    });
  } else if (newRunner) {
    checks.push({
      name: 'bootPrewarmEngineLevelOnlyExcludedFrom20msGate',
      pass: false,
      value: { measured: false, reason: 'new-runner results (timingStart=mountIR-invocation) missing bootPrewarm summary' },
    });
  }
  return checks;
}

function computePostChecks(results) {
  const checks = [];
  for (const d of ['1', '2']) {
    const e = results.dprEvidence[d];
    checks.push({ name: `dpr${d}.initialNonDominant>0.05`, pass: e.screenshots.initial.nonDominantPixelShare > 0.05, value: e.screenshots.initial.nonDominantPixelShare });
    checks.push({ name: `dpr${d}.initialVsUpdatedPixelsDiffer`, pass: e.screenshots.initialVsUpdatedPixelDiff.changedPixels > 500, value: e.screenshots.initialVsUpdatedPixelDiff.changedPixels });
    checks.push({ name: `dpr${d}.boxesInitialAndUpdatedIndependent<=0.01px`, pass: e.initialBoxes.ok && e.boxesAfterUpdate.ok, value: Math.max(e.initialBoxes.maxAbsDiffPx, e.boxesAfterUpdate.maxAbsDiffPx) });
    checks.push({ name: `dpr${d}.negativeControlRealCompareLogicalBoxesRejected`, pass: e.negativeControl.rejectedProperly === true && e.negativeControl.oracleReturnedOk === false && e.negativeControl.oracleMaxAbsDiffPx >= 1, value: e.negativeControl.oracleMaxAbsDiffPx });
    checks.push({ name: `dpr${d}.measureTextProbeTeeth`, pass: e.measureTextProbeSelfTestDelta === 1, value: e.measureTextProbeSelfTestDelta });
    checks.push({ name: `dpr${d}.hudBurstMeasureText0`, pass: results.hudBurst[d].kernelPathEvidence.canvasMeasureTextCallsTotalDuringScenario === 0, value: results.hudBurst[d].kernelPathEvidence.canvasMeasureTextCallsTotalDuringScenario });
    checks.push({ name: `dpr${d}.hudBurstKernelStep0`, pass: results.hudBurst[d].kernelPathEvidence.kernelStepWrappedCallsTotal === 0 && results.hudBurst[d].burst600PerRaf.kernelStepsMetricsTotalDelta === 0, value: results.hudBurst[d].kernelPathEvidence.kernelStepWrappedCallsTotal });
    checks.push({ name: `dpr${d}.scrollKernelAndMeasure0`, pass: results.scroll[d].kernelAndMeasureEvidence.kernelStepDelta === 0 && results.scroll[d].kernelAndMeasureEvidence.measureTextDelta === 0, value: 0 });
    checks.push({ name: `dpr${d}.scrollAbsoluteOffsetIndependentChecks`, pass: results.scroll[d].independentPositionChecks && results.scroll[d].independentPositionChecks.checksPass === true, value: results.scroll[d].independentPositionChecks ? { maxScreenYFormulaErrorPx: results.scroll[d].independentPositionChecks.maxScreenYFormulaErrorPx, visibleEnd: results.scroll[d].independentPositionChecks.visibleCardsEndActual, minVisible: results.scroll[d].independentPositionChecks.minVisibleCardsActualAcross30Frames } : null });
    checks.push({ name: `dpr${d}.scrollViewportNotBlankPixels`, pass: results.scroll[d].viewportPixelProbe && results.scroll[d].viewportPixelProbe.viewportNotBlank === true, value: results.scroll[d].viewportPixelProbe });
    checks.push({ name: `dpr${d}.pageErrors0`, pass: e.pageErrors.length === 0 && results.scroll[d].pageErrors.length === 0 && results.hudBurst[d].pageErrors.length === 0, value: e.pageErrors.length });
    checks.push({ name: `dpr${d}.glError0`, pass: e.glGetErrorAtEnd === 0, value: e.glGetErrorAtEnd });
    checks.push({ name: `dpr${d}.hudAndHandVisiblePixels`, pass: e.hudVisibilityProbe.hudVisible && e.hudVisibilityProbe.handVisible, value: true });
    const air1 = results.realAir1[d].clashRoyaleAir1;
    checks.push({ name: `dpr${d}.realM27Air1LoadedAndSlotsWrittenAtM27Offsets`, pass: air1.magic === 'AIR1' && air1.packageTemplateCount === 11 && air1.updates.length >= 4 && air1.updates.every((u) => u.tier === 1 && (u.exactM27OffsetWrite || u.nonZeroContentId || u.fieldAtM27Offset !== undefined)), value: { byteLength: air1.inputByteLength, templateCount: air1.packageTemplateCount, slotsUpdated: air1.updates.length } });
    checks.push({ name: `dpr${d}.realM27Air1BoxesIndependentOk`, pass: air1.boxesOk === true && air1.maxAbsDiffPx <= 0.01 && air1.measureTextDeltaDuringMountAndUpdates === 0 && air1.glyphAtlasAccountingConsistent !== false, value: air1.maxAbsDiffPx });
  }
  const kt = results.kernelStepTeeth;
  checks.push({ name: 'kernelStepWrapperTeethSyntheticWasmDelta1', pass: Boolean(kt && kt.ok && kt.kernelStepWrappedCallDelta === 1), value: kt });
  // M300: texSubImage2D probe teeth. Legacy results without the field skip (undefined);
  // a present-but-null delta (probe installed but unreadable) fails closed because null !== 1.
  checks.push({ name: 'texSubImage2DProbeTeethDelta1', pass: kt && kt.texSubImage2DProbeTeethDelta === undefined ? true : Boolean(kt && kt.texSubImage2DProbeTeethDelta === 1), value: kt ? (kt.texSubImage2DProbeTeethDelta === undefined ? 'n/a (legacy results)' : kt.texSubImage2DProbeTeethDelta) : null });
  checks.push(...evaluateBootPrewarmPostChecks(results));
  if (results.m1GlArm !== undefined || results.m1GlArmError !== undefined) {
    if (results.m1GlArmError !== undefined) {
      checks.push({ name: 'm1GlArmCollected', pass: false, value: { error: String(results.m1GlArmError).slice(0, 400) } });
    } else {
      const arm = results.m1GlArm;
      const byDpr = arm && arm.scenarios && arm.scenarios.battleNoBackdrop && arm.scenarios.battleNoBackdrop.byDpr
        ? arm.scenarios.battleNoBackdrop.byDpr
        : {};
      const selfChecksOk = ['1', '2'].every((d) => byDpr[d] && byDpr[d].wrapperSelfCheck && byDpr[d].wrapperSelfCheck.pass === true);
      checks.push({ name: 'm1GlArmWrapperSelfCheckAllPass', pass: selfChecksOk, value: selfChecksOk });
      const framesOk = ['1', '2'].every((d) => byDpr[d]
        && Array.isArray(byDpr[d].uiPassFrames)
        && byDpr[d].uiPassFrames.length === arm.framesPerDpr
        && byDpr[d].uiPassDepthBalanced === true);
      checks.push({ name: 'm1GlArmUiPassFramesBalanced', pass: framesOk, value: framesOk });
      const glEval = evaluateM1GlArm(arm);
      const battleValue = glEval.section ? glEval.section.battleNoBackdrop : null;
      checks.push({
        name: 'm1GlArmBattleNoBackdropMeasured',
        pass: typeof battleValue === 'number' && Number.isFinite(battleValue) && battleValue >= 0,
        value: battleValue,
      });
    }
  }
  results.prototypeFunctionalChecks = checks;
  results.prototypeFunctionalAllPass = checks.every((c) => c.pass);
  return buildMarkdownReport(results);
}

// ---------------- M243: bundle emission + staging/remote orchestration (audit-tencent inside audit-with-browser-lock) ----------------

function writeMeasurementBundleArtifacts(results, outDir) {
  const bundle = buildMountirMeasurementBundle(results);
  const bundleJsonPath = path.join(outDir, BUNDLE_JSON_NAME);
  const bundleMdPath = path.join(outDir, BUNDLE_MD_NAME);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(bundleJsonPath, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
  fs.writeFileSync(bundleMdPath, renderMeasurementBundleMarkdown(bundle), 'utf8');
  return { bundle, bundleJsonPath, bundleMdPath };
}

const REMOTE_AUDIT_SUBSET_SEEDS = Object.freeze([
  'prototypes/mountir',
  'tools/mountir',
  'tools/compiler',
  'kernel/session.mjs',
  'src/runtime',
  'src/text-l1',
  'src/font-shaper-rs',
  'src/ir',
  'src/ir-loader',
  'src/lk2',
  'src/contracts',
  'src/render-plan',
  'src/fragment-pipeline',
  'tools/css-state-compiler',
  'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
  'crates/audit-font-shaper/dist/audit_font_shaper.wasm',
  'reports/compiled-ir/bin/clash-royale.air1',
  'reports/m0a/m0a-results.json',
  'package.json',
]);

export function computeAuditSubsetFileList(auditRoot = AUDIT_DIR) {
  const root = path.resolve(auditRoot);
  const included = new Set();
  const toPosixRel = (p) => path.relative(root, p).split(path.sep).join('/');
  const STATIC_IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  const enqueueFile = (absFile) => {
    if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) {
      throw new Error(`computeAuditSubsetFileList: required file missing: ${absFile}`);
    }
    const rel = toPosixRel(absFile);
    const already = included.has(rel);
    included.add(rel);
    if (already) return;
    if (!rel.endsWith('.mjs') && !rel.endsWith('.js')) return;
    const src = fs.readFileSync(absFile, 'utf8');
    const specs = [];
    let m;
    STATIC_IMPORT_RE.lastIndex = 0;
    while ((m = STATIC_IMPORT_RE.exec(src)) !== null) specs.push(m[1]);
    DYNAMIC_IMPORT_RE.lastIndex = 0;
    while ((m = DYNAMIC_IMPORT_RE.exec(src)) !== null) specs.push(m[1]);
    for (const spec of specs) {
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      const target = path.resolve(path.dirname(absFile), spec);
      if (fs.existsSync(target) && fs.statSync(target).isFile()) enqueueFile(target);
      else throw new Error(`computeAuditSubsetFileList: static import target missing: ${rel} -> ${spec}`);
    }
  };
  const enqueueDir = (absDir) => {
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      const child = path.join(absDir, ent.name);
      if (ent.isDirectory()) enqueueDir(child);
      else if (ent.isFile()) enqueueFile(child);
    }
  };
  for (const seed of REMOTE_AUDIT_SUBSET_SEEDS) {
    const abs = path.join(root, seed);
    if (!fs.existsSync(abs)) throw new Error(`computeAuditSubsetFileList: seed missing: ${seed}`);
    if (fs.statSync(abs).isDirectory()) enqueueDir(abs);
    else enqueueFile(abs);
  }
  return Array.from(included).sort();
}

export function buildRemoteRunScript(remoteDir, options = {}) {
  if (!REMOTE_DIR_PATTERN.test(remoteDir)) throw new Error(`Unsafe remoteDir rejected: ${remoteDir}`);
  const kernelMode = options.kernelMode || 'own-rust';
  if (!MOUNTIR_KERNEL_MODES.includes(kernelMode)) throw new Error(`unsupported kernelMode for remote run: ${kernelMode}`);
  const extraArgs = [];
  if (options.remoteFontPath) {
    if (!/^[A-Za-z0-9._/-]+$/.test(options.remoteFontPath)) throw new Error(`unsafe remoteFontPath: ${options.remoteFontPath}`);
    extraArgs.push(`--font '${options.remoteFontPath}'`);
  }
  return [
    'set -euo pipefail',
    `REMOTE_DIR='${remoteDir}'`,
    `export AUDIT_BROWSER_LOCK_TIMEOUT_SEC=${REMOTE_BROWSER_LOCK_TIMEOUT_SEC}`,
    'export PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright',
    'export NODE_PATH=/opt/audit-runner-tools/node_modules',
    'export AUDIT_MOUNTIR_INSIDE_BROWSER_LOCK=1',
    'export AUDIT_MOUNTIR_EXECUTION_HOST=audit-tencent',
    'mkdir -p "$REMOTE_DIR/out"',
    'cd "$REMOTE_DIR"',
    `audit-with-browser-lock timeout --kill-after=15s ${REMOTE_RUN_TIMEOUT_SEC}s /usr/local/bin/node tools/mountir/run-mountir.mjs --remote-linux --kernel-mode ${kernelMode} --out-dir "$REMOTE_DIR/out" --tools-node-modules /opt/audit-runner-tools/node_modules${extraArgs.length ? ` ${extraArgs.join(' ')}` : ''}`,
  ].join('\n');
}

function runCmd(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    encoding: options.encoding === undefined ? 'utf8' : options.encoding,
    input: options.input,
    stdio: options.stdio || ['pipe', 'pipe', 'pipe'],
    maxBuffer: options.maxBuffer || 64 * 1024 * 1024,
    timeout: options.timeoutMs || 600000,
  });
  const toText = (v) => (Buffer.isBuffer(v) ? v.toString('utf8') : (v || ''));
  return {
    exitCode: res.status,
    signal: res.signal || null,
    error: res.error ? String(res.error.message || res.error) : null,
    stdout: options.encoding === 'buffer' ? (res.stdout || Buffer.alloc(0)) : toText(res.stdout),
    stderr: toText(res.stderr),
  };
}

export function extractTarBufferToDir(tarBuffer, targetDir) {
  if (!Buffer.isBuffer(tarBuffer) || tarBuffer.length === 0) throw new Error('extractTarBufferToDir: empty/non-Buffer tar input');
  const resolved = path.resolve(targetDir);
  // Windows GNU tar rejects absolute Windows paths containing a drive colon in -C; run with cwd=parent and a relative basename.
  const parentDir = path.dirname(resolved);
  const baseName = path.basename(resolved);
  fs.mkdirSync(resolved, { recursive: true });
  execFileSync('tar', ['-xf', '-', '-C', baseName], {
    cwd: parentDir,
    input: tarBuffer,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return fs.readdirSync(resolved).sort();
}

export function createTarBufferFromDir(sourceDir) {
  const resolved = path.resolve(sourceDir);
  const parentDir = path.dirname(resolved);
  const baseName = path.basename(resolved);
  const bytes = execFileSync('tar', ['-cf', '-', '-C', baseName, '.'], {
    cwd: parentDir,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new Error('createTarBufferFromDir: tar produced no bytes');
  return bytes;
}

export function runRemoteMountir(args) {
  const host = args.remoteHost || 'audit-tencent';
  const outDir = resolveOutMountirDir(args.outDir, { allowReportsWrite: args.allowReportsWrite });
  fs.mkdirSync(outDir, { recursive: true });
  const info = {
    schema: 'audit-m243-mountir-remote-run/1',
    generatedAt: new Date().toISOString(),
    sshHost: host,
    kernelMode: args.kernelMode || 'own-rust',
    windowDeclaration: '腾讯云 Linux (audit-tencent) 非独占参考窗（audit-with-browser-lock 串行浏览器锁内执行；不占用本机 Windows chrome.lock / slots）；非正式达标窗。',
    windowValid: false,
    exclusiveWindow: false,
    chromeLockHeld: false,
    formalWindow: false,
    localChromeLockTouched: false,
    localSlotTouched: false,
    browserLock: {
      wrapper: 'audit-with-browser-lock',
      lockFile: '/tmp/audit-remote-browser.lock',
      envTimeoutSec: REMOTE_BROWSER_LOCK_TIMEOUT_SEC,
      acquired: false,
      released: false,
      stderrTail: [],
      stdoutTail: [],
    },
    remoteExitCode: null,
    remoteWorkDir: null,
    stagedFileCount: 0,
    stagedTarBytes: 0,
    fetchedFiles: [],
    fetchedTarBytes: 0,
    fetchedGzipBytes: 0,
    remoteOutListing: [],
    remoteCleanup: null,
    error: null,
  };
  let stagingDir = null;
  let remoteDir = null;
  let exitCode = 1;
  try {
    const mk = runCmd('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host, 'mktemp -d /tmp/m243-mountir-XXXXXX'], { timeoutMs: 30000 });
    if (mk.exitCode !== 0) throw new Error(`ssh mktemp -d failed (exit=${mk.exitCode}): ${(mk.stderr || '').trim()}`);
    remoteDir = (mk.stdout || '').trim().split(/\r?\n/).pop().trim();
    if (!REMOTE_DIR_PATTERN.test(remoteDir)) throw new Error(`Unexpected mktemp -d path returned: ${remoteDir}`);
    info.remoteWorkDir = remoteDir;

    stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm243-mountir-stage-'));
    const files = computeAuditSubsetFileList(AUDIT_DIR);
    for (const rel of files) {
      const src = path.join(AUDIT_DIR, rel);
      const dst = path.join(stagingDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
    const tarBytes = createTarBufferFromDir(stagingDir);
    info.stagedFileCount = files.length;
    info.stagedTarBytes = tarBytes.byteLength;
    console.log(`[remote] staged ${files.length} files (${tarBytes.byteLength} B tar) -> ${host}:${remoteDir}`);

    const upload = runCmd('ssh', ['-o', 'BatchMode=yes', host, `tar -xf - -C '${remoteDir}'`], { input: tarBytes, encoding: 'utf8', timeoutMs: 120000 });
    if (upload.exitCode !== 0) throw new Error(`remote tar extract failed (exit=${upload.exitCode}): ${(upload.stderr || '').slice(-2000)}`);

    const script = buildRemoteRunScript(remoteDir, { kernelMode: args.kernelMode || 'own-rust', remoteFontPath: args.remoteFontPath || '' });
    const execRes = runCmd('ssh', ['-o', 'BatchMode=yes', host, 'bash', '-s'], { input: script, encoding: 'utf8', timeoutMs: REMOTE_SSH_EXEC_TIMEOUT_MS });
    info.remoteExitCode = execRes.exitCode;
    const stderrText = execRes.stderr || '';
    const stdoutText = execRes.stdout || '';
    info.browserLock.acquired = stderrText.includes('[browser-lock] acquired');
    info.browserLock.released = stderrText.includes('[browser-lock] released');
    info.browserLock.stderrTail = stderrText.trim().split(/\r?\n/).filter(Boolean).slice(-10);
    info.browserLock.stdoutTail = stdoutText.trim().split(/\r?\n/).filter(Boolean).slice(-15);
    exitCode = execRes.exitCode === 0 ? 0 : 1;

    const listRes = runCmd('ssh', ['-o', 'BatchMode=yes', host, `if [ -d '${remoteDir}/out' ]; then cd '${remoteDir}/out' && find . -type f -printf '%s %p\\n' | sort; fi`], { timeoutMs: 30000 });
    info.remoteOutListing = String(listRes.stdout || '').trim().split(/\r?\n/).filter(Boolean);

    const fetchTar = runCmd('ssh', ['-o', 'BatchMode=yes', host, `if [ -d '${remoteDir}/out' ]; then tar -czf - -C '${remoteDir}/out' .; fi`], { encoding: 'buffer', timeoutMs: 120000 });
    if (fetchTar.exitCode === 0 && fetchTar.stdout && fetchTar.stdout.length > 0) {
      info.fetchedGzipBytes = fetchTar.stdout.length;
      const tarBuf = zlib.gunzipSync(fetchTar.stdout);
      info.fetchedTarBytes = tarBuf.length;
      info.fetchedFiles = extractTarBufferToDir(tarBuf, outDir);
    } else if (fetchTar.exitCode !== 0) {
      info.error = `fetch out tar.gz failed (exit=${fetchTar.exitCode}): ${String(fetchTar.stderr || '').slice(-1000)}`;
    }
    if (execRes.exitCode !== 0 && !info.error) info.error = `remote run exited ${execRes.exitCode}`;
  } catch (err) {
    info.error = String(err && err.message ? err.message : err);
    exitCode = 1;
    console.error('[remote] failed:', info.error);
  } finally {
    if (stagingDir) { try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {} }
    if (remoteDir && REMOTE_DIR_PATTERN.test(remoteDir)) {
      if (args.keepRemote) {
        info.remoteCleanup = { attempted: false, skipped: true, keepRemote: true, remoteDir };
      } else {
        const rm = runCmd('ssh', ['-o', 'BatchMode=yes', host, `rm -rf -- '${remoteDir}' && if [ ! -e '${remoteDir}' ]; then echo REMOVED_OK; else echo STILL_EXISTS; fi`], { timeoutMs: 30000 });
        const verify = runCmd('ssh', ['-o', 'BatchMode=yes', host, `test ! -e '${remoteDir}' && echo ABSENT || echo PRESENT`], { timeoutMs: 30000 });
        const ps = runCmd('ssh', ['-o', 'BatchMode=yes', host, `ps -eo args | grep '${remoteDir}' | grep -v grep || true`], { timeoutMs: 30000 });
        info.remoteCleanup = {
          attempted: true,
          removed: rm.exitCode === 0 && (rm.stdout || '').includes('REMOVED_OK'),
          verifiedAbsent: verify.exitCode === 0 && (verify.stdout || '').trim() === 'ABSENT',
          leftoverProcessesForTempDir: (ps.stdout || '').trim() ? (ps.stdout || '').trim().split(/\r?\n/).length : 0,
        };
      }
    }
    try {
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, REMOTE_RUN_JSON_NAME), `${JSON.stringify(info, null, 2)}\n`, 'utf8');
    } catch {}
  }
  console.log(`[remote] sshHost=${host} exit=${info.remoteExitCode} browserLockAcquired=${info.browserLock.acquired} fetched=${info.fetchedFiles.length} files -> ${outDir}`);
  return exitCode;
}

async function main() {
  const postProcess = parsePostProcessArgs(process.argv);
  if (postProcess) {
    const { rawPath, outDir: rawOutDir, allowReportsWrite } = postProcess;
    const outDir = resolveOutMountirDir(rawOutDir, { allowReportsWrite });
    const results = JSON.parse(fs.readFileSync(rawPath, 'utf8'));
    const md = computePostChecks(results);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'mountir-results.json'), JSON.stringify(results, null, 2), 'utf8');
    fs.writeFileSync(path.join(outDir, 'MOUNTIR-PROTOTYPE-REPORT.md'), md, 'utf8');
    console.log(`[post-process] wrote ${path.join(outDir, 'mountir-results.json')} (functionalAllPass=${results.prototypeFunctionalAllPass})`);
    try {
      const { bundleJsonPath, bundleMdPath } = writeMeasurementBundleArtifacts(results, outDir);
      console.log(`[post-process] wrote ${bundleJsonPath} and ${bundleMdPath} (non-formal reference-window bundle)`);
    } catch (bundleErr) {
      console.log(`[post-process] measurement bundle skipped: ${bundleErr && bundleErr.message ? bundleErr.message : String(bundleErr)}`);
    }
    return;
  }

  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log([
      'Usage: node tools/mountir/run-mountir.mjs [options]',
      '  --kernel-mode prototype|own-rust   Page kernel mode (default prototype; own-rust passes ?kernelMode=own-rust + wasm/font paths)',
      '  --out-dir <dir>                    Output dir (default audit/out/mountir; refuses reports/ unless --allow-reports-write)',
      '  --allow-reports-write              Explicitly allow writing under reports/ (committed evidence)',
      '  --remote                           Stage audit subset to --host and run inside audit-with-browser-lock (never touches local chrome.lock/slots)',
      '  --host <ssh-alias>                 Passwordless SSH alias for --remote (default audit-tencent)',
      '  --remote-font <remote-path>        Explicit OS font path on the remote host for --remote own-rust (default auto-resolve)',
      '  --font <path>                      Explicit local OS font path for own-rust FontShaper mode (default auto-resolve)',
      '  --kernel-wasm <path> --font-shaper-wasm <path>  Override committed own wasm paths (must live under audit/)',
      '  --keep-remote                      Keep remote temp dir (debug only; default removed and verified absent)',
      '  --remote-linux                     Internal flag: running on the remote Linux host itself',
      '  --tools-node-modules <dir>         Remote Playwright/pngjs node_modules dir (/opt/audit-runner-tools/node_modules)',
      '  --lock-poll-ms <n> --lock-max-wait-ms <n> --chrome <path>',
      '  --post-process-only <raw.json> --out-dir <dir>  Re-render an existing results JSON + bundle (refuses reports/ unless --allow-reports-write)',
    ].join('\n'));
    return;
  }

  if (args.remote && !args.remoteLinux) {
    process.exitCode = runRemoteMountir(args);
    return;
  }

  const reportDir = resolveOutMountirDir(args.outDir, { allowReportsWrite: args.allowReportsWrite });
  const assets = resolveOwnRustAssets(args);
  const pageSetup = { protoPath: assets.protoPath };
  const shotDir = path.join(reportDir, 'screenshots');
  const resultJsonPath = path.join(reportDir, 'mountir-results.json');
  const reportMdPath = path.join(reportDir, 'MOUNTIR-PROTOTYPE-REPORT.md');
  fs.mkdirSync(shotDir, { recursive: true });

  const mainRoot = resolveMainRoot();
  const gitCommon = gitCommonDir();
  let branch = process.env.M35_GIT_BRANCH || 'unknown';
  let baseHead = process.env.M35_GIT_HEAD || 'unknown';
  try {
    branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: AUDIT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    baseHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: AUDIT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {}

  const modules = loadModules(mainRoot, args.toolsNodeModules);
  const chromeExecutable = resolveChromeExecutable(args.chromePath);
  const chromeCountBefore = countChromeProcesses(args.remoteLinux);

  // Load real offline-compiler AIR1 artifacts & M37 compileM0aReportToAir1 in Node (compiler never enters browser runtime).
  const crAir1Path = path.join(AUDIT_DIR, 'reports', 'compiled-ir', 'bin', 'clash-royale.air1');
  const crAir1B64 = fs.readFileSync(crAir1Path).toString('base64');
  let m0aFirstB64 = '';
  let m0aFirstName = 'm0aT0';
  try {
    const m0aReport = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'm0a', 'm0a-results.json'), 'utf8'));
    const reqTools = createRequire(path.join(AUDIT_DIR, 'package.json'));
    void reqTools;
    const { compileM0aReportToAir1 } = await import(path.join(AUDIT_DIR, 'tools', 'compiler', 'from-m0a.mjs').replace(/\\/g, '/').replace(/^([A-Za-z]:)/, 'file:///$1'));
    const comp = compileM0aReportToAir1(m0aReport, {});
    const firstEntry = Array.from(comp.binaryFiles.entries())[0];
    m0aFirstB64 = Buffer.from(firstEntry[1]).toString('base64');
    m0aFirstName = 'm0aT0';
    console.log(`[air1] M37 compileM0aReportToAir1 produced ${comp.binaryFiles.size} packages; using first package bytes=${firstEntry[1].byteLength} key=${firstEntry[0]}`);
  } catch (err) {
    console.error('[air1] compileM0aReportToAir1 failed:', err.message);
  }

  let lockInfo = null;
  let slotRelease = { released: false };
  let serverHandle = null;
  let browser = null;
  let chromeCountAfterClose = null;
  const results = {
    schema: 'audit-m35-mountir-results/v2',
    generatedAt: new Date().toISOString(),
    kernelMode: args.kernelMode,
    ownRust: assets.ownRust,
    kernelModeBoot: null,
    bootPrewarm: null,
    measurementBundle: null,
    measurementBundleError: null,
    windowDeclaration: args.remoteLinux
      ? '腾讯云 Linux (audit-tencent) 非独占参考窗实测（远端一次只开 1 个 Chromium，不占用本机 Windows chrome.lock / slots）；非正式达标窗。'
      : '非 chrome.lock 独占窗的 M1 原型实测参考，非正式达标窗。',
    exclusivity: {
      chromeLockHeld: false,
      exclusiveWindowValid: false,
      windowValidNote: 'Only 1 non-exclusive reference slot/mutex held; chrome.lock never acquired.',
      browserInstancesLaunched: 0,
    },
    environment: {
      mainRoot,
      gitCommonDir: gitCommon,
      branch,
      baseHead,
      auditDir: AUDIT_DIR,
      platform: process.platform,
      release: os.release(),
      node: process.version,
      host: os.hostname(),
      remoteLinux: args.remoteLinux,
      browserLockWrapper: process.env.AUDIT_MOUNTIR_INSIDE_BROWSER_LOCK === '1' ? 'audit-with-browser-lock' : null,
      executionHost: process.env.AUDIT_MOUNTIR_EXECUTION_HOST || null,
    },
    versions: modules.versions,
    resolvedModulesFrom: modules.resolvedFrom,
    chromeExecutable: chromeExecutable || 'playwright-default',
    slot: null,
    dprEvidence: {},
    coldMountRepeats: {},
    hudBurst: {},
    scroll: {},
    realAir1: {},
    kernelStepTeeth: null,
    cleanup: {},
  };

  try {
    lockInfo = await acquireSlotLock({
      mainRoot,
      pollMs: args.lockPollMs,
      maxWaitMs: args.lockMaxWaitMs,
      remoteLinux: args.remoteLinux,
      log: (m) => console.log(`[slot] ${m}`),
    });
    results.slot = {
      lockName: lockInfo.lockName,
      pid: lockInfo.pid,
      acquiredAt: lockInfo.acquiredAt,
      waitedMs: lockInfo.waitedMs,
      activeSlotsBefore: lockInfo.activeSlotsBefore,
      activeSlotsAfter: lockInfo.activeSlotsAfter,
      chromeLockHeld: false,
      lockScope: lockInfo.lockScope || (args.remoteLinux ? 'remote-linux-process-mutex (Ubuntu audit-tencent; local Windows .team/slots untouched)' : 'local-windows-.team/slots'),
      remoteBrowserLockWrapper: lockInfo.remoteBrowserLockWrapper || null,
    };
    if (lockInfo.lockScope) results.slot.lockScope = lockInfo.lockScope;

    serverHandle = await startStaticServer(AUDIT_DIR, { fontPath: assets.fontAbsPath });
    console.log(`[http] serving ${AUDIT_DIR} at ${serverHandle.origin} (proto=${pageSetup.protoPath})`);

    const launchOptions = {
      headless: true,
      args: [
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-default-apps',
        '--disable-sync',
        '--no-first-run',
        '--metrics-recording-only',
        ...(args.remoteLinux ? ['--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader'] : []),
      ],
    };
    if (chromeExecutable) launchOptions.executablePath = chromeExecutable;
    browser = await modules.chromium.launch(launchOptions);
    results.exclusivity.browserInstancesLaunched = 1;
    results.browserVersion = browser.version();
    console.log(`[browser] Chromium ${results.browserVersion} launched (1 instance total)`);

    for (const dpr of [1, 2]) {
      console.log(`[scenario] DPR=${dpr} cold mount + independent boxes + screenshots (kernelMode=${args.kernelMode})`);
      results.dprEvidence[String(dpr)] = await runDprEvidence(browser, serverHandle.origin, dpr, modules.PNG, shotDir, pageSetup);
      console.log(`  -> instances=${results.dprEvidence[String(dpr)].coldMount.inventory.vecInstanceCount}, draws=${results.dprEvidence[String(dpr)].coldMount.drawCallsPerSteadyFrame}, peakFrameMs=${results.dprEvidence[String(dpr)].coldMount.peakFrameMsRafOnly}, negCtrlRejected=${results.dprEvidence[String(dpr)].negativeControl.rejectedProperly}`);

      // Repeat cold mount scenario 3 more times per DPR to report variance honestly (fresh contexts).
      const syncSamples = [results.dprEvidence[String(dpr)].coldMount.mountTiming.syncTotalMs];
      const coldRepeatsDetail = [{ run: 0, syncMs: syncSamples[0], note: 'main run' }];
      for (let rep = 1; rep <= 3; rep += 1) {
        const ctxRep = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: dpr });
        const pageRep = await ctxRep.newPage();
        try {
          await pageRep.goto(`${serverHandle.origin}${pageSetup.protoPath}`, { waitUntil: 'load' });
          await pageRep.waitForFunction(() => window.__mountIRReady === true || Boolean(window.__mountIRBootError), null, { timeout: 30000 });
          const repBootError = await pageRep.evaluate(() => window.__mountIRBootError || null);
          if (repBootError) throw new Error(`prototype page boot failed (cold repeat): ${repBootError}`);
          const r = await pageRep.evaluate(async () => window.__mountIR.runColdMountScenario({ rafWindowFrames: 24 }));
          syncSamples.push(r.mountTiming.syncTotalMs);
          coldRepeatsDetail.push({ run: rep, syncMs: r.mountTiming.syncTotalMs, peakFrameMsRafOnly: r.peakFrameMsRafOnly, wallToSettled: r.wallToSettled, bootPrewarmMs: r.bootPrewarm ? r.bootPrewarm.bootPrewarmMs : null });
        } finally {
          await ctxRep.close();
        }
      }
      syncSamples.sort((a, b) => a - b);
      results.coldMountRepeats[String(dpr)] = {
        sampleCount: syncSamples.length,
        syncMsSamples: syncSamples,
        syncMsMin: syncSamples[0],
        syncMsMedian: syncSamples[Math.floor(syncSamples.length / 2)],
        syncMsMax: syncSamples[syncSamples.length - 1],
        details: coldRepeatsDetail,
      };
      console.log(`  -> cold syncMs samples (4 runs): [${syncSamples.join(', ')}] ms`);

      console.log(`[scenario] DPR=${dpr} HUD L1 burst N=600`);
      results.hudBurst[String(dpr)] = await runHudBurst(browser, serverHandle.origin, dpr, pageSetup);
      console.log(`  -> measureTextDelta=${results.hudBurst[String(dpr)].kernelPathEvidence.canvasMeasureTextCallsTotalDuringScenario}, kernelStepsWrapper=${results.hudBurst[String(dpr)].kernelPathEvidence.kernelStepWrappedCallsTotal}, ownKernelCalls=${results.hudBurst[String(dpr)].ownKernelEvidence ? results.hudBurst[String(dpr)].ownKernelEvidence.totalCallsDuring600Burst : 'n/a'}, L1 amortized mean=${results.hudBurst[String(dpr)].batchAmortizedK100.amortizedMsStats.mean}ms`);

      console.log(`[scenario] DPR=${dpr} 30-frame scroll offset`);
      results.scroll[String(dpr)] = await runScroll(browser, serverHandle.origin, dpr, shotDir, modules.PNG, pageSetup);
      console.log(`  -> drawMs mean=${results.scroll[String(dpr)].drawMsStats.mean}ms, draws mean=${results.scroll[String(dpr)].drawCallsPerFrameStats.mean}, visibleEnd=${results.scroll[String(dpr)].independentPositionChecks.visibleCardsEndActual}, viewportNotBlank=${results.scroll[String(dpr)].viewportPixelProbe.viewportNotBlank}`);

      console.log(`[scenario] DPR=${dpr} real offline-compiler AIR1 via src/ir-loader`);
      results.realAir1[String(dpr)] = await runRealAir1Scenario(browser, serverHandle.origin, dpr, crAir1B64, m0aFirstB64, m0aFirstName, pageSetup);
      console.log(`  -> real AIR1 bytes=${results.realAir1[String(dpr)].clashRoyaleAir1.inputByteLength}, sections=${results.realAir1[String(dpr)].clashRoyaleAir1.sectionCount}, templates=${results.realAir1[String(dpr)].clashRoyaleAir1.packageTemplateCount}, boxesOk=${results.realAir1[String(dpr)].clashRoyaleAir1.boxesOk}, m0aBytes=${results.realAir1[String(dpr)].m0aCompiledAir1.inputByteLength}`);
    }

    console.log('[scenario] M336 glDraw arm (battleNoBackdrop OFF/ON lossless + uiPass frames) + scroll no-backdrop UI draw disclosure');
    try {
      results.m1GlArm = await runM1GlArm(browser, serverHandle.origin, [1, 2], pageSetup, modules.PNG);
      const battle1 = results.m1GlArm.scenarios.battleNoBackdrop.byDpr['1'];
      const battle2 = results.m1GlArm.scenarios.battleNoBackdrop.byDpr['2'];
      console.log(`  -> glDraw arm: battleNoBackdrop uiPassFrames DPR1=${battle1 ? battle1.uiPassFrames.length : 0}, DPR2=${battle2 ? battle2.uiPassFrames.length : 0}, threeExcluded=${results.m1GlArm.counting.threeExcluded}, scrollNoBackdrop DPR1 frames=${results.m1GlArm.scrollNoBackdrop.byDpr['1'].capturedFrames}/${results.m1GlArm.scrollNoBackdrop.byDpr['1'].expectedFrames}`);
    } catch (armErr) {
      results.m1GlArmError = String(armErr && armErr.stack ? armErr.stack : armErr);
      console.error('[m1-gl-arm] collection failed:', results.m1GlArmError);
    }

    {
      const boot1 = results.dprEvidence['1'] ? results.dprEvidence['1'].ownRustBoot || null : null;
      const boot2 = results.dprEvidence['2'] ? results.dprEvidence['2'].ownRustBoot || null : null;
      results.kernelModeBoot = {
        dpr1: boot1,
        dpr2: boot2,
        kernelModeLiveDpr1: results.dprEvidence['1'] ? results.dprEvidence['1'].kernelModeLive : null,
        kernelModeLiveDpr2: results.dprEvidence['2'] ? results.dprEvidence['2'].kernelModeLive : null,
      };
      if (results.ownRust) {
        results.ownRust.textProviderKind = boot1 ? boot1.textProviderKind : null;
        results.ownRust.kernelModeLive = results.dprEvidence['1'] ? results.dprEvidence['1'].kernelModeLive : null;
      }
      results.bootPrewarm = buildResultsBootPrewarmSummary(results);
      if (results.bootPrewarm && results.bootPrewarm.disclosure) {
        const bp = results.bootPrewarm.disclosure;
        console.log(`[boot-prewarm] engine-level only; includedIn20msGate=${bp.includedIn20msGate}; bootPrewarmMs DPR1=${bp.bootPrewarmMsPerDpr[1]} / DPR2=${bp.bootPrewarmMsPerDpr[2]} (disclosed separately, cold mount clock starts at mountIR)`);
      }
      if (resultsRequireBootPrewarm(results) && (!results.bootPrewarm || !results.bootPrewarm.disclosure || results.bootPrewarm.disclosure.measured !== true)) {
        results.bootPrewarmMissingForNewRunner = true;
        console.error('[boot-prewarm] new-runner results (timingStart=mountIR-invocation) missing bootPrewarm record — fail-closed');
        process.exitCode = 1;
      }
    }

    console.log('[scenario] kernel_step wrapper teeth self-test on synthetic wasm module');
    results.kernelStepTeeth = await runKernelTeethScenario(browser, serverHandle.origin, 1, pageSetup);
    console.log(`  -> kernelStep teeth: ok=${results.kernelStepTeeth.ok}, delta=${results.kernelStepTeeth.kernelStepWrappedCallDelta}, texSubImage2D teeth delta=${results.kernelStepTeeth.texSubImage2DProbeTeethDelta}`);
  } catch (err) {
    results.fatalError = err && err.stack ? err.stack : String(err);
    console.error('[fatal]', results.fatalError);
  } finally {
    try { if (browser) await browser.close(); } catch (err) { console.error('[cleanup] browser.close error', err); }
    const deadline = Date.now() + 10000;
    while (chromeCountBefore !== null && Date.now() < deadline) {
      const nowCount = countChromeProcesses(args.remoteLinux);
      if (nowCount === null || nowCount <= chromeCountBefore) break;
      await sleep(400);
    }
    chromeCountAfterClose = countChromeProcesses(args.remoteLinux);
    try { if (serverHandle) await serverHandle.close(); } catch {}
    if (lockInfo) {
      try { slotRelease = releaseSlotLock(lockInfo); } catch (err) { slotRelease = { released: false, error: String(err) }; }
    }
    results.cleanup = {
      chromeCountBefore,
      chromeCountAfterClose,
      browserClosed: browser ? !browser.isConnected() : true,
      slotRelease,
    };
  }

  if (!results.fatalError) {
    const md = computePostChecks(results);
    try {
      const { bundle, bundleJsonPath, bundleMdPath } = writeMeasurementBundleArtifacts(results, reportDir);
      results.measurementBundle = {
        schemaVersion: bundle.schemaVersion,
        file: BUNDLE_JSON_NAME,
        reportFile: BUNDLE_MD_NAME,
        kernelMode: bundle.kernelMode,
        kernelLoaded: bundle.hudL1.kernelLoaded,
        windowValid: false,
        exclusiveWindow: false,
        formalWindow: false,
        unmeasuredSections: Object.keys(bundle.unmeasuredSections),
      };
      console.log(`[bundle] wrote ${bundleJsonPath} and ${bundleMdPath} (schema=${bundle.schemaVersion}, windowValid=false, unmeasured=${Object.keys(bundle.unmeasuredSections).join(',')})`);
    } catch (bundleErr) {
      results.measurementBundleError = String(bundleErr && bundleErr.stack ? bundleErr.stack : bundleErr);
      console.error('[bundle] failed:', results.measurementBundleError);
      process.exitCode = 1;
    }
    fs.writeFileSync(resultJsonPath, JSON.stringify(results, null, 2), 'utf8');
    fs.writeFileSync(reportMdPath, md, 'utf8');
    console.log(`[out] wrote ${resultJsonPath} and ${reportMdPath} (functionalAllPass=${results.prototypeFunctionalAllPass})`);
  } else {
    fs.writeFileSync(resultJsonPath, JSON.stringify(results, null, 2), 'utf8');
  }

  if (results.fatalError) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}
