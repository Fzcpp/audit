// Executed on Tencent Cloud INSIDE `audit-with-browser-lock`.
// Serves the staged game site/ trees over a local static server, then runs
// the SAME declared trajectory three times:
//   - arm "native"       : plain Chromium DOM (Oracle pass 1)
//   - arm "native-again" : plain Chromium DOM (determinism self-check)
//   - arm "bridge-guard" : audit bridge installer injected before game code
// After every step it records a bounded observable-state snapshot plus
// pageErrors/consoleErrors. Before each snapshot it waits for finite
// animations to settle (M301 A1, ./settle-wait.mjs is staged alongside
// this file by the orchestrator): finite animations are awaited via
// getAnimations()+finished, infinite ones are seeked to a fixed phase
// anchor, paused for the snapshot read, and waited on until the pause
// commits (ready + rendering frames; M310) before the read; resumed
// after — three-arm symmetric, so a float phase or an entrance tail
// can no longer be sampled mid-flight.
// Writes raw JSON to argv[3], then closes
// browser and server. Input payload: argv[2] JSON file:
//   { games: [{ id, entry, steps, probes, screenSelectors }],
//     sites: { <id>: "</tmp/.../sites/<id>" },
//     bundleScript, snapshotScript, stepTimeoutMs, viewport }
//
// Bridge-arm honesty (M265 review P1-1): the bridge-guard arm is only
// a bridge measurement when the installer actually ran. The worker
// reads back __m2InstallError/__m2BridgeStats at arm end and, when the
// arm is 'bridge-guard', derives installStatus + ok from them: a
// missing install (stats null / installError present) marks the arm
// failed (ok=false) instead of silently degrading to native-vs-native.
// The pure verdict lives in ./bridge-verdict.mjs so Node unit tests
// can pin the "missing stats must fail" contract without launching a
// browser or resolving the remote-only playwright path.

import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bridgeArmVerdict } from './bridge-verdict.mjs';
import { settleWaitInPage, resumeInfiniteInPage, seekInfiniteInPage, SETTLE_EVALUATE_MS } from './settle-wait.mjs';

const require = createRequire('/opt/audit-runner-tools/node_modules/');
// M361: playwright is required lazily so pure-Node tests can import this
// module's exported helpers without the remote-only playwright path.
function loadChromium() {
  const { chromium } = require('playwright');
  return chromium;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.wasm': 'application/wasm', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg',
  '.wav': 'audio/wav', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

function startServer(rootByGame) {
  const stats = { requests: 0 };
  const server = http.createServer((req, res) => {
    stats.requests += 1;
    const raw = String(req.url || '/').split('?')[0];
    const parts = raw.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
    const gameId = parts[0];
    const root = rootByGame[gameId];
    if (!root) { res.writeHead(404); res.end('unknown game'); return; }
    let rel = parts.slice(1).join('/');
    if (!rel) rel = 'index.html';
    const norm = path.posix.normalize(rel);
    if (norm.startsWith('..')) { res.writeHead(403); res.end('traversal'); return; }
    const abs = path.join(root, norm);
    try {
      let target = abs;
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) target = path.join(target, 'index.html');
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        res.writeHead(404); res.end('not found'); return;
      }
      const body = fs.readFileSync(target);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(body);
    } catch {
      res.writeHead(500); res.end('error');
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}`, stats });
    });
  });
}

function logLine(...args) {
  console.error('[m2-worker]', ...args);
}

// bridgeArmVerdict is imported from ./bridge-verdict.mjs (pure module)
// so Node unit tests pin the "missing stats must fail" contract without
// loading this file's playwright-only createRequire path.

async function withStepTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（>${ms}ms）`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// M361: M2 page-error five-channel collector wiring (fail-closed)
// ---------------------------------------------------------------------------
//
// Every arm attaches the M356 collector (./pageerror-collect.mjs) right after
// newPage and collects + detaches it BEFORE context.close(); a normal
// context close while attached would be recorded by the collector as a crash.
// The collected snapshot's traceChannels (pageErrors / http404s /
// unhandledRejections / whiteScreens / crashes) are spread into the arm
// trace so the M349 §2.1 formal builder can measure all five raw channels.
// Unmeasured channels (module unavailable, attach/collect failure, tainted
// probe/readout, malformed snapshot) stay ABSENT from the trace — never a
// fabricated 0 — and `pageErrorCollector` metadata records the reasons.
// The collector is loaded with a dynamic import so a host where the
// orchestrator has not staged it next to this worker keeps the legacy trace
// shape (channels unmeasured) instead of failing module load mid-sweep.

export const M2_REMOTE_PAGEERROR_CHANNELS = Object.freeze([
  'pageErrors',
  'http404s',
  'unhandledRejections',
  'whiteScreens',
  'crashes',
]);

const MAX_COLLECTOR_EVENT_COUNT = 10000;
const MAX_COLLECTOR_ERROR_LENGTH = 300;
const MAX_COLLECTOR_ERRORS = 20;
const MAX_COLLECTOR_URL_LENGTH = 4096;

function clipCollectorText(value, max) {
  let text;
  try {
    text = typeof value === 'string' ? value : String(value);
  } catch {
    text = '[unprintable]';
  }
  return text.length > max ? text.slice(0, max) : text;
}

function isSafeArray(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  if (isSafeArray(value)) return false;
  let proto;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function readOwnSafe(obj, key) {
  let has;
  try {
    has = Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return { ok: false, present: false, value: undefined };
  }
  if (!has) return { ok: true, present: false, value: undefined };
  let value;
  try {
    value = obj[key];
  } catch {
    return { ok: false, present: true, value: undefined };
  }
  return { ok: true, present: true, value };
}

function copyCollectorValue(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 8) return '[max-depth]';
  if (isSafeArray(value)) {
    let len = 0;
    try {
      len = value.length;
    } catch {
      return [];
    }
    const out = [];
    const cap = Math.min(Number.isSafeInteger(len) && len > 0 ? len : 0, MAX_COLLECTOR_EVENT_COUNT);
    for (let i = 0; i < cap; i += 1) {
      let item;
      try {
        item = value[i];
      } catch {
        item = null;
      }
      out.push(copyCollectorValue(item, depth + 1));
    }
    return out;
  }
  const out = {};
  let keys = [];
  try {
    keys = Object.keys(value);
  } catch {
    return out;
  }
  for (const key of keys) {
    if (key === '__proto__') continue;
    let item;
    try {
      item = value[key];
    } catch {
      continue;
    }
    out[key] = copyCollectorValue(item, depth + 1);
  }
  return out;
}

function collectorErrCode(err, fallback) {
  try {
    return err && typeof err === 'object' && typeof err.code === 'string' && err.code
      ? clipCollectorText(err.code, 80)
      : fallback;
  } catch {
    return fallback;
  }
}

function collectorErrMessage(err) {
  try {
    if (err && typeof err === 'object' && typeof err.message === 'string' && err.message) {
      return clipCollectorText(err.message, MAX_COLLECTOR_ERROR_LENGTH);
    }
    return clipCollectorText(err, MAX_COLLECTOR_ERROR_LENGTH);
  } catch {
    return '[unprintable error]';
  }
}

// Import specifiers tried relative to this worker file: in the repo checkout
// the collector sits next to the worker (./pageerror-collect.mjs); on the
// remote staging layout the worker stays flat at the temp-dir root while the
// collector dependency tree is staged under tools/m2/ (preserving its
// ../m1 and ../../src relative imports). A host without either layout fails
// closed via the caller (collector-unavailable, channels unmeasured).
export const M2_REMOTE_PAGEERROR_COLLECTOR_SPECIFIERS = Object.freeze([
  './pageerror-collect.mjs',
  './tools/m2/pageerror-collect.mjs',
]);

async function loadPageErrorCollectorModule() {
  const failures = [];
  for (const specifier of M2_REMOTE_PAGEERROR_COLLECTOR_SPECIFIERS) {
    let mod;
    try {
      mod = await import(specifier);
    } catch (err) {
      failures.push(`${specifier}: ${collectorErrMessage(err)}`);
      continue;
    }
    const attach = mod && typeof mod.attachPageErrorCollector === 'function'
      ? mod.attachPageErrorCollector
      : (mod && typeof mod.default === 'function' ? mod.default : null);
    if (typeof attach !== 'function') {
      throw new Error(`${specifier} 未导出 attachPageErrorCollector`);
    }
    return { attachPageErrorCollector: attach, specifier };
  }
  throw new Error(failures.join(' | ') || 'pageerror-collect.mjs 无法加载');
}

function unavailableCollectorOutcome(status, error, pageErrorsSource) {
  const outcome = {
    status,
    schemaVersion: null,
    traceChannels: {},
    measuredChannels: [],
    unmeasuredChannels: [...M2_REMOTE_PAGEERROR_CHANNELS],
    unmeasuredReasons: {},
    errors: error
      ? [{ stage: error.stage, code: error.code, message: error.message }]
      : [],
    pageErrorsSource: pageErrorsSource === undefined ? 'legacy' : pageErrorsSource,
  };
  for (const name of M2_REMOTE_PAGEERROR_CHANNELS) outcome.unmeasuredReasons[name] = status;
  return outcome;
}

/**
 * Outcome for a collector that never produced a snapshot (module missing /
 * attach failed / arm crashed). Every channel is explicitly unmeasured with
 * the given status reason; traceChannels stays empty (no fabricated zeros).
 */
export function buildUnavailableCollectorOutcome(status, error = null, pageErrorsSource = 'legacy') {
  return unavailableCollectorOutcome(
    typeof status === 'string' && status ? status : 'not-attached',
    error,
    pageErrorsSource,
  );
}

function isNonEmptyEventString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonEmptyEventRecord(value) {
  if (!isPlainRecord(value)) return false;
  try {
    return Object.keys(value).length > 0;
  } catch {
    return false;
  }
}

function sanitizeCollectorChannel(name, value) {
  if (!isSafeArray(value)) {
    return { ok: false, message: `${name} 通道必须为数组` };
  }
  let len;
  try {
    len = value.length;
  } catch {
    return { ok: false, message: `${name} 通道 length 无法读取` };
  }
  if (!Number.isSafeInteger(len) || len < 0 || len > MAX_COLLECTOR_EVENT_COUNT) {
    return { ok: false, message: `${name} 通道长度非法` };
  }
  const events = [];
  for (let i = 0; i < len; i += 1) {
    let item;
    try {
      item = value[i];
    } catch {
      return { ok: false, message: `${name}[${i}] 无法读取` };
    }
    if (name === 'http404s') {
      if (!isNonEmptyEventString(item)) {
        return { ok: false, message: `${name}[${i}] 必须为非空 URL 字符串` };
      }
      events.push(clipCollectorText(item, MAX_COLLECTOR_URL_LENGTH));
    } else if (isNonEmptyEventString(item)) {
      events.push(item);
    } else if (isNonEmptyEventRecord(item)) {
      events.push(copyCollectorValue(item));
    } else {
      return { ok: false, message: `${name}[${i}] 必须为非空字符串或非空事件对象` };
    }
  }
  return { ok: true, events };
}

/**
 * Extract the five M349 raw-trace channels from a collector snapshot
 * (pure, fail-closed). Only channels that the snapshot marks measured and
 * that pass M349 shape validation are emitted; everything else is reported
 * in unmeasuredChannels/unmeasuredReasons. Never mutates the snapshot.
 */
export function extractArmPageErrorChannels(snapshot) {
  const outcome = {
    status: 'collected',
    schemaVersion: null,
    traceChannels: {},
    measuredChannels: [],
    unmeasuredChannels: [],
    unmeasuredReasons: {},
    errors: [],
    pageErrorsSource: 'legacy',
  };
  const markAllUnmeasured = (reason, error) => {
    if (error) outcome.errors.push(error);
    for (const name of M2_REMOTE_PAGEERROR_CHANNELS) {
      outcome.unmeasuredChannels.push(name);
      outcome.unmeasuredReasons[name] = reason;
    }
    return outcome;
  };
  if (!isPlainRecord(snapshot)) {
    outcome.status = 'snapshot-invalid';
    return markAllUnmeasured('invalid-snapshot', {
      stage: 'snapshot',
      code: 'invalid-snapshot',
      message: 'collector snapshot 必须为纯对象',
    });
  }
  const schemaField = readOwnSafe(snapshot, 'schemaVersion');
  if (schemaField.ok && typeof schemaField.value === 'string' && schemaField.value) {
    outcome.schemaVersion = clipCollectorText(schemaField.value, 120);
  }
  const traceField = readOwnSafe(snapshot, 'traceChannels');
  if (!traceField.ok || !traceField.present || !isPlainRecord(traceField.value)) {
    outcome.status = 'snapshot-invalid';
    return markAllUnmeasured('invalid-snapshot', {
      stage: 'snapshot',
      code: 'invalid-snapshot',
      message: 'snapshot.traceChannels 必须为纯对象',
    });
  }
  const traceChannels = traceField.value;
  const measuredField = readOwnSafe(snapshot, 'measured');
  if (!measuredField.ok || !measuredField.present || !isPlainRecord(measuredField.value)) {
    outcome.status = 'snapshot-invalid';
    return markAllUnmeasured('invalid-snapshot', {
      stage: 'snapshot',
      code: 'invalid-snapshot',
      message: 'snapshot.measured 必须为纯对象',
    });
  }
  const measuredMap = measuredField.value;
  const reasonsField = readOwnSafe(snapshot, 'unmeasuredReasons');
  const reasonsMap = reasonsField.ok && reasonsField.present && isPlainRecord(reasonsField.value)
    ? reasonsField.value
    : null;
  for (const name of M2_REMOTE_PAGEERROR_CHANNELS) {
    const rawField = readOwnSafe(traceChannels, name);
    const hasRaw = rawField.ok && rawField.present;
    const measuredEntry = readOwnSafe(measuredMap, name);
    const declaredMeasured = measuredEntry.ok && measuredEntry.present && measuredEntry.value === true;
    if (!hasRaw || !declaredMeasured) {
      let reason = null;
      if (reasonsMap) {
        const reasonEntry = readOwnSafe(reasonsMap, name);
        if (reasonEntry.ok && typeof reasonEntry.value === 'string' && reasonEntry.value) reason = reasonEntry.value;
      }
      outcome.unmeasuredChannels.push(name);
      outcome.unmeasuredReasons[name] = reason ? clipCollectorText(reason, 120) : 'unmeasured';
      if (hasRaw && !declaredMeasured) {
        outcome.errors.push({
          stage: 'snapshot',
          code: 'channel-marked-unmeasured',
          message: `${name} 出现在 traceChannels 但 measured 未声明为 true，按未测处理`,
        });
      }
      continue;
    }
    const sanitized = sanitizeCollectorChannel(name, rawField.value);
    if (!sanitized.ok) {
      outcome.unmeasuredChannels.push(name);
      outcome.unmeasuredReasons[name] = 'invalid-channel';
      outcome.errors.push({ stage: 'snapshot', code: 'invalid-channel', message: sanitized.message });
      continue;
    }
    outcome.traceChannels[name] = sanitized.events;
    outcome.measuredChannels.push(name);
  }
  outcome.pageErrorsSource = outcome.measuredChannels.includes('pageErrors') ? 'collector' : 'legacy';
  return outcome;
}

/**
 * Attach the M356 collector to a freshly opened arm page. Never throws: an
 * unstaged module, missing attach export or throwing attach returns
 * `{ collector: null, error }` so the arm trace keeps only legacy fields and
 * marks the collector channels unmeasured.
 */
export async function attachArmPageErrorCollector(page, context, deps = undefined) {
  const options = deps && typeof deps === 'object' ? deps : {};
  let attachFn = typeof options.attach === 'function' ? options.attach : null;
  if (!attachFn) {
    const load = typeof options.loadCollector === 'function' ? options.loadCollector : loadPageErrorCollectorModule;
    let mod;
    try {
      mod = await load();
    } catch (err) {
      return {
        collector: null,
        error: { stage: 'load', code: 'collector-unavailable', message: collectorErrMessage(err) },
      };
    }
    attachFn = mod && typeof mod.attachPageErrorCollector === 'function' ? mod.attachPageErrorCollector : null;
    if (!attachFn) {
      return {
        collector: null,
        error: { stage: 'load', code: 'collector-unavailable', message: 'pageerror-collect.mjs 未导出 attachPageErrorCollector' },
      };
    }
  }
  let collector = null;
  try {
    collector = await attachFn(page, { context });
  } catch (err) {
    return {
      collector: null,
      error: { stage: 'attach', code: collectorErrCode(err, 'attach-failed'), message: collectorErrMessage(err) },
    };
  }
  if (
    !collector
    || typeof collector.collect !== 'function'
    || typeof collector.detach !== 'function'
    || typeof collector.snapshot !== 'function'
  ) {
    try {
      if (collector && typeof collector.detach === 'function') collector.detach();
    } catch { /* best-effort cleanup of a malformed collector */ }
    return {
      collector: null,
      error: { stage: 'attach', code: 'attach-failed', message: 'collector API 缺少 collect/detach/snapshot' },
    };
  }
  return { collector, error: null };
}

/**
 * Collect + detach one arm's collector (always in that order, and always
 * before the caller closes the context). collect() refreshes unhandled
 * rejections and runs the white-screen probe. On any failure the affected
 * channels are omitted (fail-closed), detach still runs, and the reason is
 * recorded in errors.
 */
export async function finalizeArmPageErrorCollector(collector) {
  if (
    !collector
    || typeof collector.collect !== 'function'
    || typeof collector.detach !== 'function'
    || typeof collector.snapshot !== 'function'
  ) {
    try {
      if (collector && typeof collector.detach === 'function') collector.detach();
    } catch { /* best effort */ }
    return unavailableCollectorOutcome('not-attached', null, 'legacy');
  }
  const stageErrors = [];
  let snapshot = null;
  let status = 'collected';
  try {
    snapshot = await collector.collect();
  } catch (err) {
    status = 'collect-failed';
    stageErrors.push({ stage: 'collect', code: collectorErrCode(err, 'collect-failed'), message: collectorErrMessage(err) });
  }
  try {
    const detachResult = collector.detach();
    if (
      detachResult
      && typeof detachResult === 'object'
      && isSafeArray(detachResult.cleanupErrors)
      && detachResult.cleanupErrors.length > 0
    ) {
      stageErrors.push({
        stage: 'detach',
        code: 'cleanup-errors',
        message: `${detachResult.cleanupErrors.length} 个 listener 卸载失败`,
      });
    }
  } catch (err) {
    stageErrors.push({ stage: 'detach', code: collectorErrCode(err, 'detach-failed'), message: collectorErrMessage(err) });
  }
  if (status === 'collected' && snapshot === null) {
    status = 'collect-failed';
    stageErrors.push({ stage: 'collect', code: 'collect-failed', message: 'collector.collect() 未返回 snapshot' });
  }
  let outcome;
  if (status !== 'collected') {
    outcome = unavailableCollectorOutcome(status, null, 'legacy');
  } else {
    outcome = extractArmPageErrorChannels(snapshot);
    if (outcome.status === 'collected' && outcome.errors.length > 0) outcome.status = 'snapshot-invalid';
  }
  const errors = [...stageErrors, ...outcome.errors].slice(0, MAX_COLLECTOR_ERRORS);
  return {
    status: outcome.status,
    schemaVersion: outcome.schemaVersion,
    traceChannels: outcome.traceChannels,
    measuredChannels: outcome.measuredChannels,
    unmeasuredChannels: outcome.unmeasuredChannels,
    unmeasuredReasons: outcome.unmeasuredReasons,
    errors,
    pageErrorsSource: outcome.pageErrorsSource,
  };
}

function buildPageErrorCollectorMetadata(outcome) {
  return {
    status: outcome.status,
    schemaVersion: outcome.schemaVersion || null,
    measuredChannels: outcome.measuredChannels.slice(),
    unmeasuredChannels: outcome.unmeasuredChannels.slice(),
    unmeasuredReasons: { ...outcome.unmeasuredReasons },
    errors: outcome.errors.map((item) => ({
      stage: String(item.stage),
      code: String(item.code),
      message: clipCollectorText(item.message, MAX_COLLECTOR_ERROR_LENGTH),
    })),
    pageErrorsSource: outcome.pageErrorsSource === undefined || outcome.pageErrorsSource === null
      ? null
      : outcome.pageErrorsSource,
  };
}

/**
 * Assemble one arm trace: legacy fields keep their exact semantics
 * (pageErrors/consoleErrors/flowError/completedArm/expectedSteps +
 * bridge verdict fields, key order unchanged), then ONLY the measured
 * collector channels are spread in. When the collector measured pageErrors
 * it overrides the legacy pageerror list with the collector's bounded
 * {message,name} events; otherwise the legacy list stays. Unmeasured
 * channels are left absent so M349 reads them as unknown/measured=false.
 */
export function buildArmTrace(input) {
  const {
    gameId,
    arm,
    steps,
    pageErrors,
    consoleErrors,
    flowError,
    bridgeStats,
    installStatus,
    installError,
    bridgeArmOk,
    expectedSteps,
  } = input;
  const outcome = input.collectorOutcome || unavailableCollectorOutcome('not-attached', null, 'legacy');
  const stepList = isSafeArray(steps) ? steps.slice() : [];
  const trace = {
    gameId,
    arm,
    steps: stepList,
    pageErrors: isSafeArray(pageErrors) ? pageErrors.slice() : [],
    consoleErrors: isSafeArray(consoleErrors) ? consoleErrors.slice() : [],
    flowError,
    bridgeStats,
    installStatus,
    installError,
    bridgeArmOk,
    completedArm: flowError == null && stepList.length === expectedSteps,
    expectedSteps,
  };
  for (const name of M2_REMOTE_PAGEERROR_CHANNELS) {
    const field = readOwnSafe(outcome.traceChannels, name);
    if (field.ok && field.present) trace[name] = copyCollectorValue(field.value);
  }
  trace.pageErrorCollector = buildPageErrorCollectorMetadata(outcome);
  return trace;
}

/**
 * Fault-isolation placeholder for an arm that crashed before producing a
 * trace (M281): pageErrors: [] is UNKNOWN via completedArm:false, and the
 * four collector channels are explicitly ABSENT (no fabricated 0) — the
 * pageErrorCollector metadata lists all five channels as unmeasured
 * ('arm-crashed').
 */
export function buildArmCrashPlaceholder(game, arm, err) {
  const flowError = String(err && err.message ? err.message : err).slice(0, 800);
  const outcome = unavailableCollectorOutcome(
    'arm-crashed',
    { stage: 'arm', code: 'arm-crashed', message: clipCollectorText(flowError, MAX_COLLECTOR_ERROR_LENGTH) },
    null,
  );
  return {
    gameId: game.id,
    arm,
    steps: [],
    pageErrors: [],
    consoleErrors: [],
    flowError,
    bridgeStats: null,
    installStatus: 'missing-stats',
    installError: null,
    bridgeArmOk: arm !== 'bridge-guard',
    completedArm: false,
    expectedSteps: game.steps.length,
    pageErrorCollector: buildPageErrorCollectorMetadata(outcome),
  };
}

async function runArm(browser, game, arm, payload) {
  logLine(`arm start game=${game.id} arm=${arm} steps=${game.steps.length}`);
  const context = await browser.newContext({
    viewport: { width: payload.viewport.width, height: payload.viewport.height },
    deviceScaleFactor: payload.viewport.deviceScaleFactor || 1,
  });
  const pageErrors = [];
  const consoleErrors = [];
  const steps = [];
  const timeoutMs = payload.stepTimeoutMs || 20000;
  let flowError = null;
  let page = null;
  let collector = null;
  let collectorOutcome = null;
  try {
    page = await context.newPage();
    page.on('pageerror', (err) => {
      if (pageErrors.length < 50) pageErrors.push({ message: String(err && err.message ? err.message : err).slice(0, 400) });
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error' && consoleErrors.length < 50) {
        consoleErrors.push({ message: String(msg.text()).slice(0, 400) });
      }
    });
    // M361: attach the five-channel collector right after newPage, before any
    // init script or navigation, so its unhandledrejection init script and
    // page/context listeners cover the whole arm. Attach failures are
    // fail-closed (collector stays null, channels unmeasured).
    const attachedCollector = await attachArmPageErrorCollector(page, context);
    collector = attachedCollector.collector;
    if (attachedCollector.error) {
      collectorOutcome = buildUnavailableCollectorOutcome('attach-failed', attachedCollector.error, 'legacy');
      logLine(`collector attach FAIL game=${game.id} arm=${arm} stage=${attachedCollector.error.stage} code=${attachedCollector.error.code} msg=${String(attachedCollector.error.message).slice(0, 160)}`);
    }
    if (arm === 'bridge-guard') {
      await page.addInitScript(payload.bundleScript);
    }
    await page.addInitScript(`globalThis.__m2SnapshotFn = ${payload.snapshotScript};`);
    const url = `${payload.serverUrl}/${game.id}/${game.entry}`;
    logLine(`goto ${url}`);
    await withStepTimeout(page.goto(url, { waitUntil: 'load', timeout: 90000 }), 95000, `goto(${game.id})`);
    logLine(`goto done game=${game.id} arm=${arm}`);
    await page.waitForTimeout(800);
    try {
      const diag = await page.evaluate(() => ({
        title: document.title,
        readyState: document.readyState,
        bodyText: String(document.body ? document.body.innerText || '' : '').slice(0, 200),
        hasScreenTitle: !!document.querySelector('#screen-title'),
        hasScrTitle: !!document.querySelector('#scr-title'),
      }));
      logLine(`diag game=${game.id} arm=${arm} ${JSON.stringify(diag)} pageErrors=${pageErrors.length}`);
    } catch (e) {
      logLine(`diag FAIL game=${game.id}: ${String(e && e.message ? e.message : e).slice(0, 300)}`);
    }
    if (game.readySelector) {
      try {
        await page.waitForSelector(game.readySelector, { state: 'visible', timeout: 30000 });
        logLine(`ready game=${game.id} arm=${arm} selector=${game.readySelector}`);
      } catch (e) {
        logLine(`ready WAIT FAIL game=${game.id} arm=${arm} selector=${game.readySelector}: ${String(e && e.message ? e.message : e).slice(0, 300)}`);
      }
    }
    for (let i = 0; i < game.steps.length; i += 1) {
      const s = game.steps[i];
      const rec = { index: i, name: s.name, action: s.action, ok: true };
      logLine(`step ${i}/${game.steps.length} ${s.name} (${s.action}) game=${game.id} arm=${arm}`);
      try {
        if (s.action === 'waitMs') {
          await page.waitForTimeout(Math.min(5000, Number(s.ms) || 0));
        } else if (s.action === 'click') {
          await page.locator(s.selector).first().click({ timeout: timeoutMs, force: s.force === true });
          // M310: optional declared post-click condition (e.g. boxhead
          // start-game: an async Game.create() transitions loading ->
          // in-game). Waiting here keeps the snapshot out of the
          // in-flight loading state instead of racing it.
          if (typeof s.waitFor === 'string' && s.waitFor) {
            await page.waitForSelector(s.waitFor, { state: 'attached', timeout: timeoutMs });
          }
        } else if (s.action === 'hover') {
          await page.locator(s.selector).first().hover({ timeout: timeoutMs });
        } else if (s.action === 'pressKey') {
          // keyboard.press takes no timeout option; bound it with the
          // same race the goto/snapshot paths use (P2-4).
          await withStepTimeout(page.keyboard.press(s.key), timeoutMs, `pressKey(${s.name})`);
        } else if (s.action === 'mouseMove') {
          await page.mouse.move(Number(s.x) || 0, Number(s.y) || 0);
        } else if (s.action === 'waitFor') {
          await page.waitForSelector(s.expect, { state: 'visible', timeout: timeoutMs });
        } else {
          throw new Error(`unknown action ${s.action}`);
        }
        // M301 A1 settle wait (replaces the fixed 320ms wait that caught
        // finite entrance tails mid-flight): await finite animations
        // (+ double rAF) with a bounded timeout, three-arm symmetric.
        // A settle failure must never fail the step — the snapshot
        // still records whatever state exists, honestly.
        try {
          const settleResult = await withStepTimeout(page.evaluate(settleWaitInPage, SETTLE_EVALUATE_MS), SETTLE_EVALUATE_MS + 1500, `settle(${s.name})`);
          // Observability (M301-R1 P2-3): settleWaitInPage resolves
          // silently when its internal deadline fires, so the outer
          // settle FAIL line below cannot prove the fallback never
          // ran. Log any internal timeout as its own line.
          if (settleResult && settleResult.timedOut) {
            rec.settleTimedOut = true;
            rec.settleTimedOutCount = settleResult.timedOutCount || 1;
            logLine(`settle TIMEOUT ${s.name} count=${rec.settleTimedOutCount} (internal deadline fallback; snapshotting anyway)`);
          }
        } catch (err) {
          logLine(`settle FAIL ${s.name} (${String(err && err.message ? err.message : err).slice(0, 160)}); snapshotting anyway`);
        }
        await page.waitForTimeout(80);
      } catch (err) {
        rec.ok = false;
        rec.error = { message: String(err && err.message ? err.message : err).slice(0, 500) };
        logLine(`step FAIL ${s.name}: ${rec.error.message.slice(0, 200)}`);
      }
      // Infinite animations (e.g. clash .brand-crown float) are SEEKED
      // to a fixed phase anchor and paused only for the rect-bearing
      // read, then resumed — three-arm symmetric. Pausing in place
      // would freeze each arm at its own phase (stable but unequal,
      // sweep run1: Δ≈5px), so the anchor is what makes the read
      // equal. M310: the seek now waits for the pending pause task to
      // commit (animation.ready) plus >= 2 rAF frames and re-anchors
      // currentTime=0 before returning; a phase that still has not
      // committed at the frame cap is logged as `seek PENDING` instead
      // of being silently read at an arbitrary phase. Seek failures
      // degrade to the raw read, never to a failed step.
      try {
        const seekResult = await withStepTimeout(page.evaluate(seekInfiniteInPage), 8000, `seek(${s.name})`);
        if (seekResult && seekResult.pending) {
          rec.seekPending = seekResult.pending;
          logLine(`seek PENDING ${s.name} pending=${seekResult.pending}/${seekResult.seeked} frames=${seekResult.frames} ready=${seekResult.ready} (infinite-animation phase not committed; snapshotting anyway)`);
        }
      } catch (err) {
        rec.seekError = String(err && err.message ? err.message : err).slice(0, 200);
        logLine(`seek FAIL ${s.name} (${rec.seekError.slice(0, 160)}); snapshotting anyway`);
      }
      try {
        rec.snapshot = await withStepTimeout(page.evaluate((spec) => globalThis.__m2SnapshotFn(spec), {
          rootSelector: 'body',
          screenSelectors: game.screenSelectors || [],
          probeNames: game.probes || [],
          genericSelectors: game.genericSelectors || [],
        }), 30000, `snapshot(${s.name})`);
      } catch (err) {
        rec.snapshot = { error: String(err && err.message ? err.message : err).slice(0, 300) };
        logLine(`snapshot FAIL ${s.name}: ${rec.snapshot.error.slice(0, 200)}`);
      } finally {
        try {
          await page.evaluate(resumeInfiniteInPage);
        } catch { /* ignore: next step re-pauses what still runs */ }
      }
      steps.push(rec);
    }
    logLine(`arm done game=${game.id} arm=${arm} steps=${steps.length}`);
  } catch (err) {
    flowError = String(err && err.stack ? err.stack : err).slice(0, 800);
  } finally {
    let readback = null;
    if (page) {
      try {
        readback = await page.evaluate(() => {
          const s = globalThis.__m2BridgeStats;
          return {
            installError: globalThis.__m2InstallError || null,
            bridgeStats: s ? JSON.parse(JSON.stringify(s)) : null,
          };
        });
      } catch { readback = null; }
    }
    const verdict = bridgeArmVerdict(arm, readback);
    if (arm === 'bridge-guard' && !verdict.ok) {
      logLine(`bridge arm INVALID game=${game.id} status=${verdict.installStatus} installError=${String(verdict.installError).slice(0, 200)}`);
    }
    // M361: collect (refresh rejections + white probe) and detach BEFORE the
    // normal context.close(); a close while attached is recorded by the
    // collector as a crash event. Failures stay fail-closed: unmeasured
    // channels are omitted from the trace, never fabricated as zeros.
    if (collector) {
      try {
        collectorOutcome = await finalizeArmPageErrorCollector(collector);
      } catch (err) {
        try { collector.detach(); } catch { /* best effort */ }
        collectorOutcome = buildUnavailableCollectorOutcome('collect-failed', {
          stage: 'collect',
          code: 'collect-failed',
          message: collectorErrMessage(err),
        }, 'legacy');
      }
    }
    if (!collectorOutcome) {
      collectorOutcome = buildUnavailableCollectorOutcome('not-attached', null, 'legacy');
    }
    if (collectorOutcome.unmeasuredChannels.length > 0) {
      logLine(`collector channels game=${game.id} arm=${arm} status=${collectorOutcome.status} measured=${collectorOutcome.measuredChannels.join(',') || 'none'} unmeasured=${collectorOutcome.unmeasuredChannels.join(',')}`);
    }
    await context.close().catch(() => {});
    return buildArmTrace({
      gameId: game.id,
      arm,
      steps,
      pageErrors,
      consoleErrors,
      flowError,
      bridgeStats: verdict.bridgeStats,
      installStatus: verdict.installStatus,
      installError: verdict.installError,
      bridgeArmOk: verdict.ok,
      expectedSteps: game.steps.length,
      collectorOutcome,
    });
  }
}

async function main() {
  const inputPath = process.argv[2];
  const outPath = process.argv[3];
  const payload = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const { server, url } = await startServer(payload.sites);
  payload.serverUrl = url;
  logLine(`static server ${url} sites=${Object.keys(payload.sites).join(',')}`);
  const executablePath = payload.chromePath || '/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome';
  logLine(`launching chromium ${executablePath}`);
  const chromium = loadChromium();
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  logLine('chromium launched');
  const startedAt = new Date().toISOString();
  try {
    const traces = [];
    const totalArms = payload.games.length * 3;
    let completedArmCount = 0;
    const baseEnvironment = (envInfo) => ({
      host: 'tencent-cloud audit-tencent (Linux x86_64)',
      browserLock: 'audit-with-browser-lock',
      executablePath,
      // partial unless EVERY arm completed its declared trajectory:
      // a fault-isolation placeholder (or a mid-trajectory flowError
      // arm) is present in `traces` but not completed (P2-1).
      partial: completedArmCount < totalArms,
      completedArms: completedArmCount,
      totalArms,
      ...(envInfo || {}),
    });
    // Incremental persistence (P2-4): each arm lands in its OWN
    // file (arms/<game>__<arm>.json, O(1) write per arm) instead of
    // rewriting the full growing raw.json after every arm (~79MB
    // final file, O(n^2) I/O on the shared host). raw.json itself is
    // written once at the end; a hard kill mid-sweep leaves the
    // per-arm files plus no raw.json, which the orchestrator fetches
    // and merges into { traces } (mergeArmFiles), marking the run
    // partial from completedArmCount < totalArms (M281-R3 P2-2).
    const armsDir = `${outPath}.arms`;
    const writeArmFile = (trace) => {
      fs.mkdirSync(armsDir, { recursive: true });
      const safe = `${trace.gameId}__${trace.arm}`.replace(/[^A-Za-z0-9._-]/g, '_');
      const tmp = path.join(armsDir, `${safe}.json.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(trace), 'utf8');
      fs.renameSync(tmp, path.join(armsDir, `${safe}.json`));
    };
    const writeRaw = (envInfo) => {
      fs.writeFileSync(outPath, JSON.stringify({
        startedAt,
        finishedAt: new Date().toISOString(),
        environment: baseEnvironment(envInfo),
        traces,
      }), 'utf8');
    };
    for (const game of payload.games) {
      for (const arm of ['native', 'native-again', 'bridge-guard']) {
        let trace;
        try {
          trace = await runArm(browser, game, arm, payload);
        } catch (err) {
          // Per-arm fault isolation (M281 run1: a browser/context
          // crash mid-sweep lost every earlier arm's traces because
          // raw.json was only written at the very end). Record the
          // arm as flowError and keep sweeping; the per-arm file
          // persists progress so a later hard kill still leaves a
          // usable partial artifact. The placeholder is marked
          // completedArm:false — pageErrors: [] here is UNKNOWN,
          // never a measured zero (compare.mjs missing caliber).
          // M361: the four collector channels stay explicitly absent
          // (no fabricated 0); pageErrorCollector records arm-crashed.
          logLine(`ARM CRASH game=${game.id} arm=${arm}: ${String(err && err.message ? err.message : err).slice(0, 300)}`);
          trace = buildArmCrashPlaceholder(game, arm, err);
        }
        traces.push(trace);
        if (trace.completedArm === true) completedArmCount += 1;
        writeArmFile(trace);
      }
    }
    const envInfo = await browser.newContext().then(async (c) => {
      const p = await c.newPage();
      const info = await p.evaluate(() => ({
        userAgent: navigator.userAgent,
        platform: navigator.platform,
        devicePixelRatio: window.devicePixelRatio,
      }));
      await c.close();
      return info;
    }).catch(() => ({}));
    writeRaw(envInfo);
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
}

// M361: only run main() when executed directly, so pure-Node tests can
// import the exported wiring helpers without spelling up playwright or a
// browser sweep.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(1);
  });
}
