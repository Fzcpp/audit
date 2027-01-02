#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const IDLE_FUNCTION_NAMES = new Set(['(idle)', '(program)', '(root)']);
const AUDIT_SUFFIX = '-audit.cpuprofile.json';
const DOM_SUFFIX = '-dom.cpuprofile.json';
const PROFILE_SUFFIX = '.cpuprofile.json';

export function shortUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return '';
  let s = rawUrl.replace(/^file:\/\//i, '').replace(/\\/g, '/');
  s = s.split('#')[0].split('?')[0];
  let bestIdx = -1;
  for (const marker of ['src/', 'crates/']) {
    const idx = s.lastIndexOf('/' + marker);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) bestIdx = idx;
  }
  if (bestIdx !== -1) return s.slice(bestIdx + 1);
  for (const marker of ['src/', 'crates/']) {
    if (s.startsWith(marker)) return s;
  }
  const slash = s.lastIndexOf('/');
  return slash === -1 ? s : s.slice(slash + 1);
}

function invalidProfile(message) {
  const err = new TypeError('INVALID_CPU_PROFILE: ' + message);
  err.code = 'INVALID_CPU_PROFILE';
  return err;
}

function assertProfile(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    throw invalidProfile('profile must be an object');
  }
  if (!Array.isArray(profile.nodes)) {
    throw invalidProfile('profile.nodes must be an array');
  }
  if (!Array.isArray(profile.samples)) {
    throw invalidProfile('profile.samples must be an array');
  }
}

function isIdleFunction(functionName) {
  return IDLE_FUNCTION_NAMES.has(functionName);
}

function compareBySelfMsThenKey(a, b) {
  if (b.selfMs !== a.selfMs) return b.selfMs - a.selfMs;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function resolveLimit(limit, fallback) {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return fallback;
  return Math.max(0, Math.floor(limit));
}

export function aggregateSelfTime(profile) {
  assertProfile(profile);
  const nodeById = new Map();
  for (const node of profile.nodes) {
    if (!node || typeof node !== 'object' || typeof node.id !== 'number') continue;
    const cf = node.callFrame && typeof node.callFrame === 'object' ? node.callFrame : {};
    const functionName = typeof cf.functionName === 'string' && cf.functionName.length > 0
      ? cf.functionName
      : '(anonymous)';
    const short = shortUrl(cf.url);
    const lineNumber = typeof cf.lineNumber === 'number' && Number.isFinite(cf.lineNumber)
      ? cf.lineNumber
      : -1;
    if (!nodeById.has(node.id)) {
      nodeById.set(node.id, {
        key: functionName + '@' + short + ':' + lineNumber,
        functionName,
        url: short,
        lineNumber,
      });
    }
  }

  const samples = profile.samples;
  const deltas = Array.isArray(profile.timeDeltas) ? profile.timeDeltas : null;
  const startTime = Number(profile.startTime);
  const endTime = Number(profile.endTime);
  const wallUs = Number.isFinite(startTime) && Number.isFinite(endTime) ? endTime - startTime : NaN;
  const fallbackUs = samples.length > 0 && Number.isFinite(wallUs) && wallUs > 0
    ? wallUs / samples.length
    : 0;

  const byFunc = new Map();
  let totalSamples = 0;
  let totalSelfUs = 0;

  for (let i = 0; i < samples.length; i++) {
    const info = nodeById.get(samples[i]);
    if (!info) continue;
    const rawDt = deltas ? deltas[i] : undefined;
    const dtUs = typeof rawDt === 'number' && Number.isFinite(rawDt) && rawDt > 0
      ? rawDt
      : fallbackUs;
    let entry = byFunc.get(info.key);
    if (!entry) {
      entry = {
        key: info.key,
        functionName: info.functionName,
        url: info.url,
        lineNumber: info.lineNumber,
        selfUs: 0,
        selfMs: 0,
        sampleCount: 0,
      };
      byFunc.set(info.key, entry);
    }
    entry.selfUs += dtUs;
    entry.selfMs = entry.selfUs / 1000;
    entry.sampleCount += 1;
    totalSamples += 1;
    totalSelfUs += dtUs;
  }

  return { totalSamples, totalWallMs: totalSelfUs / 1000, byFunc };
}

export function topHotspots(profile, limit) {
  const n = typeof limit === 'number' ? limit : 20;
  const count = resolveLimit(n, 20);
  const { totalWallMs, byFunc } = aggregateSelfTime(profile);
  const rows = [];
  for (const entry of byFunc.values()) {
    if (isIdleFunction(entry.functionName)) continue;
    rows.push({
      key: entry.key,
      functionName: entry.functionName,
      url: entry.url,
      lineNumber: entry.lineNumber,
      selfMs: entry.selfMs,
      pctOfWall: totalWallMs > 0 ? (entry.selfMs / totalWallMs) * 100 : 0,
      sampleCount: entry.sampleCount,
    });
  }
  rows.sort(compareBySelfMsThenKey);
  return rows.slice(0, count).map((row, i) => ({
    rank: i + 1,
    key: row.key,
    functionName: row.functionName,
    url: row.url,
    lineNumber: row.lineNumber,
    selfMs: row.selfMs,
    pctOfWall: row.pctOfWall,
    sampleCount: row.sampleCount,
  }));
}

export function summarizeProfiles(profile) {
  const profiles = Array.isArray(profile) ? profile : [profile];
  let totalWallMs = 0;
  let idleSelfMs = 0;
  let activeSelfMs = 0;
  let totalSamples = 0;
  let idleSampleCount = 0;
  const keys = new Set();
  for (const p of profiles) {
    const agg = aggregateSelfTime(p);
    totalWallMs += agg.totalWallMs;
    totalSamples += agg.totalSamples;
    for (const entry of agg.byFunc.values()) {
      keys.add(entry.key);
      if (isIdleFunction(entry.functionName)) {
        idleSelfMs += entry.selfMs;
        idleSampleCount += entry.sampleCount;
      } else {
        activeSelfMs += entry.selfMs;
      }
    }
  }
  return {
    totalWallMs,
    activeSelfMs,
    idleSelfMs,
    idleSharePct: totalWallMs > 0 ? (idleSelfMs / totalWallMs) * 100 : 0,
    totalSamples,
    idleSampleCount,
    distinctFunctions: keys.size,
  };
}

function groupByFunctionName(byFunc) {
  const map = new Map();
  const entries = [...byFunc.values()].sort(compareBySelfMsThenKey);
  for (const entry of entries) {
    if (isIdleFunction(entry.functionName)) continue;
    let g = map.get(entry.functionName);
    if (!g) {
      g = {
        key: entry.key,
        functionName: entry.functionName,
        url: entry.url,
        lineNumber: entry.lineNumber,
        selfMs: 0,
      };
      map.set(entry.functionName, g);
    }
    g.selfMs += entry.selfMs;
  }
  return map;
}

function makeDeltaRow(meta, domSelfMs, auditSelfMs, fieldName) {
  const deltaSelfMs = auditSelfMs - domSelfMs;
  const deltaPct = domSelfMs > 0
    ? (deltaSelfMs / domSelfMs) * 100
    : (auditSelfMs > 0 ? null : 0);
  if (fieldName === 'functionName') {
    return {
      functionName: meta.functionName,
      domSelfMs,
      auditSelfMs,
      deltaSelfMs,
      deltaPct,
    };
  }
  return {
    key: meta.key,
    functionName: meta.functionName,
    url: meta.url,
    lineNumber: meta.lineNumber,
    domSelfMs,
    auditSelfMs,
    deltaSelfMs,
    deltaPct,
  };
}

function buildDeltas(domMap, auditMap, fieldName) {
  const keys = new Set([...domMap.keys(), ...auditMap.keys()]);
  const rows = [];
  for (const k of keys) {
    const d = domMap.get(k);
    const a = auditMap.get(k);
    const meta = a || d;
    if (isIdleFunction(meta.functionName)) continue;
    rows.push(makeDeltaRow(meta, d ? d.selfMs : 0, a ? a.selfMs : 0, fieldName));
  }
  return rows;
}

export function compareProfiles(domProfile, auditProfile, limit) {
  const n = typeof limit === 'number' ? limit : 20;
  const count = resolveLimit(n, 20);
  const domAgg = aggregateSelfTime(domProfile);
  const auditAgg = aggregateSelfTime(auditProfile);
  const domSummary = summarizeProfiles(domProfile);
  const auditSummary = summarizeProfiles(auditProfile);

  const regressions = buildDeltas(domAgg.byFunc, auditAgg.byFunc, 'key')
    .filter((r) => r.deltaSelfMs > 0)
    .sort((a, b) => (b.deltaSelfMs - a.deltaSelfMs) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, count);

  const savings = buildDeltas(domAgg.byFunc, auditAgg.byFunc, 'key')
    .filter((r) => r.deltaSelfMs < 0)
    .sort((a, b) => (a.deltaSelfMs - b.deltaSelfMs) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, count);

  const domWall = domAgg.totalWallMs;
  const auditWall = auditAgg.totalWallMs;
  const byFunctionName = buildDeltas(groupByFunctionName(domAgg.byFunc), groupByFunctionName(auditAgg.byFunc), 'functionName')
    .map((r) => ({
      functionName: r.functionName,
      domSelfMs: r.domSelfMs,
      auditSelfMs: r.auditSelfMs,
      deltaSelfMs: r.deltaSelfMs,
      deltaPct: r.deltaPct,
      domSharePct: domWall > 0 ? (r.domSelfMs / domWall) * 100 : 0,
      auditSharePct: auditWall > 0 ? (r.auditSelfMs / auditWall) * 100 : 0,
      deltaSharePp: (auditWall > 0 ? (r.auditSelfMs / auditWall) * 100 : 0)
        - (domWall > 0 ? (r.domSelfMs / domWall) * 100 : 0),
    }))
    .sort((a, b) => (Math.abs(b.deltaSelfMs) - Math.abs(a.deltaSelfMs))
      || (a.functionName < b.functionName ? -1 : a.functionName > b.functionName ? 1 : 0))
    .slice(0, count);

  return {
    domTop: topHotspots(domProfile, count),
    auditTop: topHotspots(auditProfile, count),
    biggestRegressions: regressions,
    biggestSavings: savings,
    byFunctionName,
    summary: { dom: domSummary, audit: auditSummary },
  };
}

function invalidDirError(message) {
  const err = new Error('INVALID_PROFILE_DIR: ' + message);
  err.code = 'INVALID_PROFILE_DIR';
  return err;
}

function readProfileFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw invalidDirError('failed to parse JSON in ' + filePath + ': ' + (e && e.message ? e.message : String(e)));
  }
}

function readArmMeta(dir, prefix, arm) {
  const fileName = prefix + '-' + arm + '-arm.json';
  const p = path.join(dir, fileName);
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    return {
      file: fileName,
      windowValid: typeof raw.windowValid === 'boolean' ? raw.windowValid : null,
      nonExclusiveInformalWindow: typeof raw.nonExclusiveInformalWindow === 'boolean'
        ? raw.nonExclusiveInformalWindow
        : null,
      gitShaBuilt: typeof raw.gitShaBuilt === 'string' ? raw.gitShaBuilt : null,
      readyMs: Number.isFinite(raw.readyMs) ? raw.readyMs : null,
      sampleMsTarget: Number.isFinite(raw.sampleMsTarget) ? raw.sampleMsTarget : null,
      sampleWallMs: Number.isFinite(raw.sampleWallMs) ? raw.sampleWallMs : null,
      durationSec: Number.isFinite(raw.durationSec) ? raw.durationSec : null,
      raf: raw.raf && typeof raw.raf === 'object'
        ? {
          n: raw.raf.n ?? null,
          spanMs: raw.raf.spanMs ?? null,
          p50: raw.raf.p50 ?? null,
          p90: raw.raf.p90 ?? null,
          p95: raw.raf.p95 ?? null,
          max: raw.raf.max ?? null,
          mean: raw.raf.mean ?? null,
          fps: raw.raf.fps ?? null,
        }
        : null,
      longtasks: raw.longtasks && typeof raw.longtasks === 'object'
        ? {
          count: raw.longtasks.count ?? null,
          totalMs: raw.longtasks.totalMs ?? null,
          maxMs: raw.longtasks.maxMs ?? null,
        }
        : null,
      perfMetrics: raw.perfMetrics && typeof raw.perfMetrics === 'object'
        ? {
          taskBusyRatio: raw.perfMetrics.taskBusyRatio ?? null,
          scriptRatio: raw.perfMetrics.scriptRatio ?? null,
          layoutDurationSec: raw.perfMetrics.layoutDurationSec ?? null,
          recalcStyleDurationSec: raw.perfMetrics.recalcStyleDurationSec ?? null,
        }
        : null,
    };
  } catch {
    return null;
  }
}

export function analyzeDirectory(dir, limit) {
  const n = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 25;
  if (typeof dir !== 'string' || dir.trim().length === 0) {
    throw invalidDirError('dir must be a non-empty string');
  }
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw invalidDirError('directory does not exist: ' + dir);
  }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(PROFILE_SUFFIX)).sort();
  const fileSet = new Set(files);
  const used = new Set();
  const pairs = [];
  const unpaired = [];

  for (const file of files) {
    if (!file.endsWith(AUDIT_SUFFIX)) continue;
    const prefix = file.slice(0, -AUDIT_SUFFIX.length);
    const domFile = prefix + DOM_SUFFIX;
    const auditPath = path.join(dir, file);
    if (fileSet.has(domFile)) {
      const domPath = path.join(dir, domFile);
      used.add(file);
      used.add(domFile);
      const auditProfile = readProfileFile(auditPath);
      const domProfile = readProfileFile(domPath);
      const cmp = compareProfiles(domProfile, auditProfile, n);
      pairs.push({
        game: prefix,
        prefix,
        auditFile: file,
        domFile,
        windowMeta: {
          audit: readArmMeta(dir, prefix, 'audit'),
          dom: readArmMeta(dir, prefix, 'dom'),
        },
        summary: cmp.summary,
        domTop: cmp.domTop,
        auditTop: cmp.auditTop,
        biggestRegressions: cmp.biggestRegressions,
        biggestSavings: cmp.biggestSavings,
        byFunctionName: cmp.byFunctionName,
      });
    }
  }

  for (const file of files) {
    if (used.has(file)) continue;
    const profile = readProfileFile(path.join(dir, file));
    unpaired.push({
      file,
      summary: summarizeProfiles(profile),
      top: topHotspots(profile, n),
    });
  }

  return { dir, limit: n, pairs, unpaired };
}

function fmtMs(v) {
  return Number(v).toFixed(2);
}

function fmtPct(v) {
  return v === null || v === undefined ? 'new' : Number(v).toFixed(2) + '%';
}

function padRight(s, width) {
  const str = String(s);
  return str.length >= width ? str : str + ' '.repeat(width - str.length);
}

function padLeft(s, width) {
  const str = String(s);
  return str.length >= width ? str : ' '.repeat(width - str.length) + str;
}

function formatKeyRow(key, maxLen = 96) {
  return key.length > maxLen ? key.slice(0, maxLen - 3) + '...' : key;
}

function printTable(lines, title, headers, rows) {
  lines.push('');
  lines.push(title);
  lines.push(headers.join('  '));
  if (rows.length === 0) {
    lines.push('  (none)');
    return;
  }
  for (const r of rows) lines.push(r.join('  '));
}

export function formatReportText(report) {
  const lines = [];
  lines.push('cpuprofile self-time hotspot report');
  lines.push('dir: ' + report.dir + '  limit: ' + report.limit);
  lines.push('note: pctOfWall denominator = totalWallMs (sum of sampled self time incl. (idle)/(program)/(root)); self time is never double-counted to ancestors.');
  for (const p of report.pairs) {
    const s = p.summary;
    lines.push('');
    lines.push('=== ' + p.game + ' (audit: ' + p.auditFile + ', dom: ' + p.domFile + ') ===');
    if (p.windowMeta && p.windowMeta.audit) {
      const w = p.windowMeta.audit;
      lines.push('windowMeta(audit): windowValid=' + w.windowValid + ' nonExclusiveInformalWindow=' + w.nonExclusiveInformalWindow
        + ' gitShaBuilt=' + w.gitShaBuilt + ' readyMs=' + w.readyMs
        + (w.raf ? ' raf(p50/p90/p95/fps)=' + [w.raf.p50, w.raf.p90, w.raf.p95, w.raf.fps].join('/') : ''));
    }
    lines.push('audit totalWallMs=' + fmtMs(s.audit.totalWallMs) + 'ms activeSelfMs=' + fmtMs(s.audit.activeSelfMs)
      + 'ms idleShare=' + fmtPct(s.audit.idleSharePct)
      + ' | dom totalWallMs=' + fmtMs(s.dom.totalWallMs) + 'ms activeSelfMs=' + fmtMs(s.dom.activeSelfMs)
      + 'ms idleShare=' + fmtPct(s.dom.idleSharePct));

    printTable(
      lines,
      'Top ' + p.auditTop.length + ' audit self-time hotspots (excludes idle/program/root)',
      [padRight('rank', 4), padLeft('selfMs', 9), padLeft('pctWall', 8), padLeft('samples', 7), 'function@shortUrl:line'],
      p.auditTop.map((r) => [
        padRight(r.rank, 4),
        padLeft(fmtMs(r.selfMs), 9),
        padLeft(fmtPct(r.pctOfWall), 8),
        padLeft(r.sampleCount, 7),
        formatKeyRow(r.key),
      ]),
    );

    printTable(
      lines,
      'Top ' + p.biggestRegressions.length + ' biggest key-matched regressions (auditSelfMs - domSelfMs)',
      [padLeft('deltaMs', 10), padLeft('domMs', 9), padLeft('auditMs', 9), padLeft('delta%', 8), 'function@shortUrl:line'],
      p.biggestRegressions.map((r) => [
        padLeft(fmtMs(r.deltaSelfMs), 10),
        padLeft(fmtMs(r.domSelfMs), 9),
        padLeft(fmtMs(r.auditSelfMs), 9),
        padLeft(fmtPct(r.deltaPct), 8),
        formatKeyRow(r.key),
      ]),
    );

    const fnRegressions = p.byFunctionName
      .filter((r) => r.deltaSelfMs > 0)
      .sort((a, b) => (b.deltaSelfMs - a.deltaSelfMs) || (a.functionName < b.functionName ? -1 : 1))
      .slice(0, report.limit);

    printTable(
      lines,
      'Top ' + fnRegressions.length + ' functionName-matched regressions (bundle/inlining safe, sorted by deltaSelfMs desc)',
      [padLeft('deltaMs', 10), padLeft('domMs', 9), padLeft('auditMs', 9), padLeft('dom%', 7), padLeft('audit%', 8), padLeft('dPp', 7), 'functionName'],
      fnRegressions.map((r) => [
        padLeft(fmtMs(r.deltaSelfMs), 10),
        padLeft(fmtMs(r.domSelfMs), 9),
        padLeft(fmtMs(r.auditSelfMs), 9),
        padLeft(fmtPct(r.domSharePct), 7),
        padLeft(fmtPct(r.auditSharePct), 8),
        padLeft(fmtPct(r.deltaSharePp), 7),
        formatKeyRow(r.functionName, 60),
      ]),
    );
  }
  for (const u of report.unpaired) {
    lines.push('');
    lines.push('=== unpaired profile: ' + u.file + ' (totalWallMs=' + fmtMs(u.summary.totalWallMs) + 'ms) ===');
    for (const r of u.top.slice(0, report.limit)) {
      lines.push('  ' + padLeft(fmtMs(r.selfMs), 9) + 'ms  ' + padLeft(fmtPct(r.pctOfWall), 8) + '  ' + formatKeyRow(r.key));
    }
  }
  return lines.join('\n');
}

function parseArgs(argv) {
  const opts = { dir: null, limit: 25, out: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    let flag = arg;
    let inlineVal = null;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq !== -1) {
      flag = arg.slice(0, eq);
      inlineVal = arg.slice(eq + 1);
    }
    const takeVal = () => {
      if (inlineVal !== null) return inlineVal;
      i += 1;
      if (i >= argv.length || argv[i].startsWith('--')) {
        throw new Error('missing value for ' + flag);
      }
      return argv[i];
    };
    if (flag === '--dir') {
      opts.dir = takeVal();
    } else if (flag === '--out') {
      opts.out = takeVal();
    } else if (flag === '--limit') {
      const raw = takeVal();
      const num = Number(raw);
      if (!Number.isFinite(num) || num <= 0 || !Number.isInteger(num)) {
        throw new Error('--limit must be a positive integer, got ' + raw);
      }
      opts.limit = num;
    } else {
      throw new Error('unknown argument: ' + arg);
    }
  }
  return opts;
}

const USAGE = 'Usage: node tools/air-gate/cpuprofile-hotspots.mjs --dir <dir> [--limit <n>] [--out <path>]';

export function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(USAGE + '\n');
    return 0;
  }
  if (!opts.dir || opts.dir.trim().length === 0) {
    throw new Error('missing required --dir <dir> argument\n' + USAGE);
  }
  const outPath = opts.out ? path.resolve(opts.out) : path.join(opts.dir, 'hotspots-report.json');
  const report = analyzeDirectory(opts.dir, opts.limit);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  process.stdout.write(formatReportText(report) + '\n');
  process.stdout.write('\nJSON report written to ' + outPath + '\n');
  return 0;
}

const isDirectRun = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    process.stderr.write('cpuprofile-hotspots: ' + msg + '\n');
    process.exitCode = 2;
  }
}
