/**
 * Native GL synchronous-call caller-attribution profiler utility.
 *
 * Pure analysis layer: summarizeSyncCallers(profile, options?) consumes a
 * standard Chrome DevTools Protocol Profiler profile object:
 *   { nodes: [{ id, callFrame: { functionName, url, lineNumber }, children: [ids] }],
 *     samples: [nodeId, ...], timeDeltas?: [microseconds, ...] }
 * and attributes samples that hit a synchronous WebGL API (native frame with
 * an empty callFrame.url) to the nearest JS call frames on the parent chain.
 *
 * CLI (only when invoked directly as the entry module):
 *   node tools/air-perf/caller-autopsy.mjs --profile <path.json> [--out <path.json>]
 *   node tools/air-perf/caller-autopsy.mjs --url <pageUrl> --chrome <path>
 *     [--duration-ms <ms>] [--out <path.json>]
 *
 * `--profile` is the supported, deterministic path: capture a profile with
 * Profiler.enable/Profiler.start/Profiler.stop in any harness and feed the
 * JSON here. The optional online mode (`--url`/`--chrome`) dynamically imports
 * tools/air-demo/run-headless.mjs, holds one browser slot via
 * acquireBrowserSlot (never chrome.lock) and releases it in finally; it is
 * only ever triggered by an explicit CLI call. Tests never touch online mode.
 *
 * Attribution rules:
 * - A sample matches an API when its node's callFrame.functionName is in
 *   options.apis and callFrame.url is empty (native built-in frame).
 * - Walking parent links upward collects up to options.depth JS frames
 *   (non-empty callFrame.url), skipping empty-url native frames and known
 *   sampler loop frames such as '(idle)', '(program)', '(garbage collector)'.
 * - Stack strings render nearest-first as `fn @ shortPath:line <- fn @ ...`,
 *   where shortPath drops origin and ?query/#hash and keeps at most the last
 *   3 path segments. CDP lineNumber is 0-based and rendered 1-based.
 * - Traversal is guarded by a visited set and a 100-hop cap, and the parent
 *   map is built defensively (duplicate ids, missing children, dangling ids,
 *   cyclic child references) so malformed profiles can never hang.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import os from 'node:os';

export const DEFAULT_SYNC_APIS = Object.freeze([
  'getParameter',
  'getError',
  'checkFramebufferStatus',
  'getUniform',
  'isEnabled',
  'readPixels',
  'getShaderParameter',
  'getProgramParameter',
]);

export const DEFAULT_DEPTH = 3;
export const DEFAULT_MAX_TOP_PATHS = 5;
export const MAX_PARENT_HOPS = 100;

const SAMPLER_LOOP_FRAMES = new Set([
  '(idle)',
  '(program)',
  '(garbage collector)',
  '(root)',
  '(native)',
]);

function round1(value) {
  return Math.round(value * 10) / 10;
}

function safePct(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return 0;
  const pct = (numerator / denominator) * 100;
  return Number.isFinite(pct) ? round1(pct) : 0;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Normalize a callFrame url into a short display path: strip origin, query
 * and hash, then keep at most the last `maxSegments` path segments.
 */
export function shortUrlPath(url, maxSegments = 3) {
  if (!isNonEmptyString(url)) return '';
  let s = url.trim();
  if (!s) return '';
  const q = s.search(/[?#]/);
  if (q >= 0) s = s.slice(0, q);
  s = s.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/, '');
  const segments = s.split('/').filter((seg) => seg.length > 0);
  const limit = Number.isInteger(maxSegments) && maxSegments > 0 ? maxSegments : 3;
  return segments.slice(-limit).join('/');
}

/**
 * Format one JS callFrame as `fn @ shortPath:line` (line rendered 1-based).
 */
export function formatCallFrame(callFrame) {
  const cf = callFrame && typeof callFrame === 'object' ? callFrame : {};
  const fn = isNonEmptyString(cf.functionName) ? cf.functionName : '(anonymous)';
  const short = shortUrlPath(cf.url, 3);
  const rawLine = typeof cf.lineNumber === 'number' && Number.isFinite(cf.lineNumber) ? cf.lineNumber : 0;
  const line = Math.max(0, Math.trunc(rawLine)) + 1;
  return `${fn} @ ${short}:${line}`;
}

function normalizeOptions(options) {
  const src = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const apis = Array.isArray(src.apis)
    ? src.apis.filter((api) => isNonEmptyString(api))
    : [...DEFAULT_SYNC_APIS];
  const depth = Number.isInteger(src.depth) && src.depth > 0 ? src.depth : DEFAULT_DEPTH;
  const maxTopPaths = Number.isInteger(src.maxTopPaths) && src.maxTopPaths > 0
    ? src.maxTopPaths
    : DEFAULT_MAX_TOP_PATHS;
  return { apis, depth, maxTopPaths };
}

function zeroSummary(apis) {
  const apiSummary = {};
  for (const api of apis) {
    apiSummary[api] = { hits: 0, pctOfAllSamples: 0, topCallPaths: [] };
  }
  return { totalSamples: 0, totalIntervalMs: 0, apiSummary };
}

function buildNodeIndex(nodes) {
  const byId = new Map();
  if (!Array.isArray(nodes)) return byId;
  for (const node of nodes) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
    const id = node.id;
    if (typeof id !== 'number' || !Number.isFinite(id)) continue;
    if (byId.has(id)) continue; // duplicate id: first definition wins
    byId.set(id, node);
  }
  return byId;
}

function wouldCreateCycle(childId, parentId, parentOf) {
  let cursor = parentId;
  const seen = new Set();
  let hops = 0;
  while (cursor !== undefined && cursor !== null && hops < MAX_PARENT_HOPS) {
    if (cursor === childId) return true;
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    cursor = parentOf.get(cursor);
    hops += 1;
  }
  return false;
}

function buildParentMap(byId) {
  const parentOf = new Map();
  for (const [id, node] of byId) {
    const children = Array.isArray(node.children) ? node.children : [];
    for (const rawChild of children) {
      if (typeof rawChild !== 'number' || !Number.isFinite(rawChild)) continue;
      if (!byId.has(rawChild)) continue; // dangling child id
      if (rawChild === id) continue; // self reference
      if (parentOf.has(rawChild)) continue; // duplicate parent: first edge wins
      if (wouldCreateCycle(rawChild, id, parentOf)) continue;
      parentOf.set(rawChild, id);
    }
  }
  return parentOf;
}

function collectJsFrames(startNodeId, byId, parentOf, depth) {
  const frames = [];
  const visited = new Set();
  let cursor = startNodeId;
  let hops = 0;
  while (cursor !== undefined && cursor !== null && hops < MAX_PARENT_HOPS) {
    if (visited.has(cursor)) break;
    visited.add(cursor);
    hops += 1;
    const node = byId.get(cursor);
    if (!node) break;
    const cf = node.callFrame && typeof node.callFrame === 'object' ? node.callFrame : null;
    if (cf) {
      const fnName = typeof cf.functionName === 'string' ? cf.functionName : '';
      const url = typeof cf.url === 'string' ? cf.url : '';
      if (isNonEmptyString(url) && !SAMPLER_LOOP_FRAMES.has(fnName)) {
        frames.push(formatCallFrame(cf));
        if (frames.length >= depth) break;
      }
    }
    cursor = parentOf.get(cursor);
  }
  return frames;
}

/**
 * Attribute native synchronous GL call samples to their JS caller chains.
 *
 * @param {object} profile CDP Profiler profile ({ nodes, samples, timeDeltas? })
 * @param {object} [options]
 * @param {string[]} [options.apis] native API function names to match
 * @param {number} [options.depth=3] max JS frames collected per sample
 * @param {number} [options.maxTopPaths=5] max entries in each topCallPaths list
 * @returns {{ totalSamples: number, totalIntervalMs: number, apiSummary: object }}
 */
export function summarizeSyncCallers(profile, options = {}) {
  const { apis, depth, maxTopPaths } = normalizeOptions(options);
  const result = zeroSummary(apis);
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return result;

  const samples = Array.isArray(profile.samples) ? profile.samples : [];
  const byId = buildNodeIndex(profile.nodes);
  const parentOf = buildParentMap(byId);

  let totalIntervalUs = 0;
  if (Array.isArray(profile.timeDeltas)) {
    for (const delta of profile.timeDeltas) {
      if (typeof delta === 'number' && Number.isFinite(delta) && delta > 0) totalIntervalUs += delta;
    }
  }
  result.totalIntervalMs = Math.round((totalIntervalUs / 1000) * 1000) / 1000;
  result.totalSamples = samples.length;
  if (samples.length === 0) return result;

  const apiSet = new Set(apis);
  const buckets = new Map();
  for (const api of apis) buckets.set(api, { hits: 0, paths: new Map() });

  for (const sample of samples) {
    if (typeof sample !== 'number' || !Number.isFinite(sample)) continue;
    const node = byId.get(sample);
    if (!node) continue;
    const cf = node.callFrame && typeof node.callFrame === 'object' ? node.callFrame : null;
    if (!cf) continue;
    const fnName = typeof cf.functionName === 'string' ? cf.functionName : '';
    const url = typeof cf.url === 'string' ? cf.url : '';
    if (isNonEmptyString(url)) continue; // JS frame, not a native sync call
    if (!apiSet.has(fnName)) continue;

    const bucket = buckets.get(fnName);
    bucket.hits += 1;
    const parentId = parentOf.get(sample);
    const frames = collectJsFrames(parentId, byId, parentOf, depth);
    const stack = frames.length > 0 ? frames.join(' <- ') : '(no JS caller frame)';
    bucket.paths.set(stack, (bucket.paths.get(stack) || 0) + 1);
  }

  for (const api of apis) {
    const bucket = buckets.get(api);
    const paths = [...bucket.paths.entries()]
      .map(([stack, hits]) => ({ stack, hits }))
      .sort((a, b) => (b.hits - a.hits) || a.stack.localeCompare(b.stack))
      .slice(0, maxTopPaths)
      .map((entry) => ({
        stack: entry.stack,
        hits: entry.hits,
        shareOfApi: safePct(entry.hits, bucket.hits),
        pctOfAllSamples: safePct(entry.hits, samples.length),
      }));
    result.apiSummary[api] = {
      hits: bucket.hits,
      pctOfAllSamples: safePct(bucket.hits, samples.length),
      topCallPaths: paths,
    };
  }

  return result;
}

/**
 * Render a human-readable attribution summary as plain text lines.
 */
export function formatSummary(summary) {
  const s = summary && typeof summary === 'object' ? summary : zeroSummary([...DEFAULT_SYNC_APIS]);
  const lines = [];
  lines.push(`totalSamples: ${s.totalSamples}`);
  lines.push(`totalIntervalMs: ${s.totalIntervalMs}`);
  const apiSummary = s.apiSummary && typeof s.apiSummary === 'object' ? s.apiSummary : {};
  for (const [api, entry] of Object.entries(apiSummary)) {
    const info = entry && typeof entry === 'object' ? entry : { hits: 0, pctOfAllSamples: 0, topCallPaths: [] };
    lines.push(`${api}: hits=${info.hits} (${info.pctOfAllSamples}% of all samples)`);
    for (const p of Array.isArray(info.topCallPaths) ? info.topCallPaths : []) {
      lines.push(`  ${p.hits} (${p.shareOfApi}% of api, ${p.pctOfAllSamples}% of all) ${p.stack}`);
    }
  }
  return lines.join('\n');
}

function parseCliArgs(argv = []) {
  const options = {
    profilePath: null,
    outPath: null,
    url: null,
    chromePath: null,
    durationMs: 3000,
    depth: undefined,
    maxTopPaths: undefined,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '--profile': options.profilePath = next() ?? null; break;
      case '--out': options.outPath = next() ?? null; break;
      case '--url': options.url = next() ?? null; break;
      case '--chrome': options.chromePath = next() ?? null; break;
      case '--duration-ms': options.durationMs = Number(next()); break;
      case '--depth': options.depth = Number(next()); break;
      case '--max-paths': options.maxTopPaths = Number(next()); break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

const HELP_TEXT = [
  'Usage:',
  '  node tools/air-perf/caller-autopsy.mjs --profile <profile.json> [--out <summary.json>] [--depth N] [--max-paths N]',
  '  node tools/air-perf/caller-autopsy.mjs --url <pageUrl> --chrome <path> [--duration-ms MS] [--out <summary.json>]',
].join('\n');

function readProfileFile(profilePath) {
  const raw = fs.readFileSync(profilePath, 'utf8');
  return JSON.parse(raw);
}

function writeSummaryFile(outPath, summary) {
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
}

async function collectProfileOnline({ url, chromePath, durationMs }) {
  if (!isNonEmptyString(url)) throw new Error('online mode requires --url <pageUrl>');
  if (!isNonEmptyString(chromePath)) throw new Error('online mode requires --chrome <path>');
  const headless = await import('../air-demo/run-headless.mjs');
  const { acquireBrowserSlot, createCdpClient, buildChromeArgs, extractDevToolsWsUrl } = headless;

  const slot = await acquireBrowserSlot({ owner: 'caller-autopsy' });
  if (!slot || !slot.ok) {
    throw new Error(`browser slot acquisition failed: ${slot && slot.reason ? slot.reason : 'unknown'}`);
  }
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caller-autopsy-'));
  let child = null;
  let cdp = null;
  try {
    const args = buildChromeArgs({ url, userDataDir });
    child = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const wsUrl = await new Promise((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => reject(new Error('timed out waiting for DevTools WebSocket URL')), 15000);
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
        const found = extractDevToolsWsUrl(stderr);
        if (found) {
          clearTimeout(timer);
          resolve(found);
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`chrome exited before DevTools was ready (code ${code})`));
      });
    });

    cdp = createCdpClient(wsUrl);
    await cdp.connect();
    const { targetInfos } = await cdp.send('Target.getTargets');
    const pageTarget = (targetInfos || []).find((t) => t.type === 'page');
    if (!pageTarget) throw new Error('no page target found');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Profiler.enable', {}, sessionId);
    await cdp.send('Profiler.setSamplingInterval', { interval: 100 }, sessionId);
    await cdp.send('Profiler.start', {}, sessionId);
    await cdp.send('Page.navigate', { url }, sessionId);
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Number.isFinite(durationMs) ? durationMs : 3000)));
    const { profile } = await cdp.send('Profiler.stop', {}, sessionId);
    return profile;
  } finally {
    try { if (cdp) cdp.close(); } catch { /* ignore */ }
    try { if (child) child.kill('SIGKILL'); } catch { /* ignore */ }
    try { await slot.release(); } catch { /* ignore */ }
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/**
 * Run the CLI with an argv array. Returns a process exit code.
 */
export async function runCli(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (err) {
    io.stderr.write(`${err && err.message ? err.message : String(err)}\n${HELP_TEXT}\n`);
    return 2;
  }
  if (options.help) {
    io.stdout.write(`${HELP_TEXT}\n`);
    return 0;
  }
  const analyzeOptions = {};
  if (Number.isInteger(options.depth) && options.depth > 0) analyzeOptions.depth = options.depth;
  if (Number.isInteger(options.maxTopPaths) && options.maxTopPaths > 0) analyzeOptions.maxTopPaths = options.maxTopPaths;

  try {
    let profile;
    if (options.profilePath) {
      profile = readProfileFile(options.profilePath);
    } else if (options.url) {
      profile = await collectProfileOnline({
        url: options.url,
        chromePath: options.chromePath,
        durationMs: options.durationMs,
      });
    } else {
      io.stderr.write(`Either --profile or --url is required.\n${HELP_TEXT}\n`);
      return 2;
    }
    const summary = summarizeSyncCallers(profile, analyzeOptions);
    io.stdout.write(`${formatSummary(summary)}\n`);
    if (options.outPath) {
      writeSummaryFile(options.outPath, summary);
    }
    return 0;
  } catch (err) {
    io.stderr.write(`caller-autopsy failed: ${err && err.message ? err.message : String(err)}\n`);
    return 1;
  }
}

const isEntryModule = (() => {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isEntryModule) {
  runCli().then((code) => {
    if (code !== 0) process.exitCode = code;
  });
}
