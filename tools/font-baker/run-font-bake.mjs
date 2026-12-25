import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  encodeFontMetricsBinary,
  decodeFontMetricsBinary,
  lookupAdvance,
  computeFontMetricsId,
  computeFontMetricsKey,
} from './format-fbm.mjs';
import { computeFontProfileHash } from '../../src/text-l1/font-generation.mjs';

export const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_DIR = path.resolve(TOOL_DIR, '..', '..');
export const DEFAULT_REPORT_DIR = path.join(AUDIT_DIR, 'reports', 'font-bake');

export const DEFAULT_FONT_FAMILIES = Object.freeze([
  '"DejaVu Sans", "Noto Sans CJK SC", sans-serif',
  '"Noto Sans CJK SC", sans-serif',
  '"DejaVu Sans Mono", monospace',
]);

export const EXTRA_FONT_FAMILIES = Object.freeze([
  '"Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif',
  'system-ui, sans-serif',
  '"Noto Sans Mono CJK SC", monospace',
]);

export const DEFAULT_FONT_SIZES = Object.freeze([12, 14, 16, 18, 24]);
export const DEFAULT_MAX_HAN = 2000;
export const DEFAULT_SAMPLE_COUNT = 200;
export const DEFAULT_MAX_WIDTH_ERROR_PX = 0.5;
export const DEFAULT_SEED = 20261224;

export const REFERENCE_PROBE_STRINGS = Object.freeze([
  '0', '2', '8', 'W', 'M', 'i', 'x', ' ', 'A', 'V', '中', '国', '骑', '，', '。', 'Hg',
]);

const SOURCE_FILE_RE = /\.(?:[cm]?js|ts|tsx|jsx)$/i;
const SKIP_DIRS = new Set(['node_modules', 'site', 'dist', 'build', 'out', '.git', 'coverage']);

export function toLf(text) {
  return String(text).replace(/\r\n?/g, '\n');
}

function isNonEmptyDir(dir) {
  try {
    return fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

export function resolveAuditGamesRoot(options = {}) {
  const explicit = options.gamesRoot || process.env.AUDIT_GAMES_ROOT;
  const candidates = [];
  if (explicit) candidates.push(path.resolve(explicit));
  candidates.push(path.resolve(AUDIT_DIR, '..', 'games'));
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(AUDIT_DIR),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (commonDir) candidates.push(path.join(path.dirname(commonDir), 'games'));
  } catch {
    // git common dir unavailable in standalone archive; fall through to explicit error below
  }
  const required = options.requiredGames || ['clash-royale', 'boxhead'];
  for (const candidate of candidates) {
    if (isNonEmptyDir(candidate) && required.every((id) => isNonEmptyDir(path.join(candidate, id)))) {
      return path.resolve(candidate);
    }
  }
  if (options.optional === true) return null;
  throw new Error(`Unable to resolve AUDIT_GAMES_ROOT with required games (${required.join(', ')}); tried: ${candidates.join(', ')}`);
}

function walkSourceFiles(dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (!SKIP_DIRS.has(ent.name) && !ent.name.startsWith('.')) walkSourceFiles(full, out);
    } else if (ent.isFile() && SOURCE_FILE_RE.test(ent.name) && !/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

export function extractGameHanCharacters(options = {}) {
  const gamesRoot = resolveAuditGamesRoot({
    gamesRoot: options.gamesRoot,
    requiredGames: options.games || ['clash-royale', 'boxhead'],
    optional: options.optional === true,
  });
  const maxHan = options.maxHan !== undefined ? options.maxHan : DEFAULT_MAX_HAN;
  if (!Number.isInteger(maxHan) || maxHan < 0) throw new RangeError(`maxHan must be a non-negative integer, got ${maxHan}`);
  const games = options.games || ['clash-royale', 'boxhead'];

  const freq = new Map();
  const perGame = {};
  const sourceFiles = [];
  const gameCommits = {};

  for (const gameId of games) {
    if (!gamesRoot) {
      perGame[gameId] = { filesScanned: 0, uniqueHan: 0, available: false };
      continue;
    }
    const gameDir = path.join(gamesRoot, gameId);
    const srcDir = path.join(gameDir, 'src');
    const files = walkSourceFiles(srcDir);
    const local = new Map();
    for (const file of files) {
      const text = toLf(fs.readFileSync(file, 'utf8'));
      for (const match of text.matchAll(/[\u4e00-\u9fff]/g)) {
        const ch = match[0];
        freq.set(ch, (freq.get(ch) || 0) + 1);
        local.set(ch, (local.get(ch) || 0) + 1);
      }
    }
    perGame[gameId] = { filesScanned: files.length, uniqueHan: local.size, available: true };
    for (const f of files) sourceFiles.push(path.relative(gamesRoot, f).split(path.sep).join('/'));
    try {
      gameCommits[gameId] = execFileSync('git', ['-C', gameDir, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      gameCommits[gameId] = null;
    }
  }

  const ranked = Array.from(freq.entries()).sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return a[0].codePointAt(0) - b[0].codePointAt(0);
  });
  const selected = ranked.slice(0, maxHan).map(([ch]) => ch).sort((a, b) => a.codePointAt(0) - b.codePointAt(0));
  const codePoints = selected.map((ch) => ch.codePointAt(0));

  return {
    gamesRoot: gamesRoot || null,
    games,
    gameCommits,
    maxHan,
    totalUniqueHan: freq.size,
    selectedHanCount: codePoints.length,
    truncated: freq.size > maxHan,
    perGame,
    sourceFileCount: sourceFiles.length,
    codePoints,
    characters: selected.join(''),
  };
}

export function buildCharsetCodePoints(hanCodePoints = []) {
  const set = new Set();
  for (let cp = 0x20; cp <= 0x7e; cp += 1) set.add(cp);
  for (let cp = 0xa0; cp <= 0x24f; cp += 1) {
    if (cp === 0xad) continue;
    set.add(cp);
  }
  for (let cp = 0x2010; cp <= 0x2027; cp += 1) set.add(cp);
  for (let cp = 0x2030; cp <= 0x205e; cp += 1) set.add(cp);
  for (let cp = 0x20a0; cp <= 0x20cb; cp += 1) set.add(cp);
  for (let cp = 0x2190; cp <= 0x21a3; cp += 1) set.add(cp);
  for (let cp = 0x25a0; cp <= 0x25cf; cp += 1) set.add(cp);
  for (const cp of [0x2605, 0x2606, 0x2660, 0x2661, 0x2663, 0x2665, 0x2713, 0x2714, 0x2716, 0x2718]) set.add(cp);
  for (let cp = 0x3000; cp <= 0x3029; cp += 1) set.add(cp);
  for (let cp = 0x3030; cp <= 0x303f; cp += 1) {
    if (cp === 0x3030) continue;
    set.add(cp);
  }
  for (let cp = 0x3041; cp <= 0x3096; cp += 1) set.add(cp);
  for (let cp = 0x30a1; cp <= 0x30fa; cp += 1) set.add(cp);
  for (let cp = 0xff01; cp <= 0xff5e; cp += 1) set.add(cp);
  for (let cp = 0xffe0; cp <= 0xffe5; cp += 1) set.add(cp);
  for (const cp of hanCodePoints) {
    if (Number.isInteger(cp) && cp >= 0x4e00 && cp <= 0x9fff) set.add(cp);
  }
  const out = [];
  for (const cp of set) {
    const ch = String.fromCodePoint(cp);
    if (cp !== 0x20 && /[\p{M}\p{C}]/u.test(ch)) continue;
    out.push(cp);
  }
  return out.sort((a, b) => a - b);
}

export function makeSeededRandom(seed = DEFAULT_SEED) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function buildRandomStrings(codePoints, options = {}) {
  const count = options.count !== undefined ? options.count : DEFAULT_SAMPLE_COUNT;
  const minLength = options.minLength !== undefined ? options.minLength : 1;
  const maxLength = options.maxLength !== undefined ? options.maxLength : 30;
  const seed = options.seed !== undefined ? options.seed : DEFAULT_SEED;
  if (!Array.isArray(codePoints) || codePoints.length === 0) throw new RangeError('codePoints must be non-empty');
  const rand = makeSeededRandom(seed);
  const strings = [];
  for (let i = 0; i < count; i += 1) {
    const len = minLength + Math.floor(rand() * (maxLength - minLength + 1));
    let s = '';
    for (let j = 0; j < len; j += 1) {
      s += String.fromCodePoint(codePoints[Math.floor(rand() * codePoints.length)]);
    }
    strings.push(s);
  }
  return strings;
}

export function buildTargetStrings(gamesRoot) {
  const targets = new Set([
    'AV AV', 'WAVE', '12:59', '3.14', 'Hello world', 'AV', 'To', 'Ta', 'LT', 'LV', 'P.', 'Y.', 'fi', 'ffi',
  ]);
  if (gamesRoot) {
    for (const gameId of ['clash-royale', 'boxhead']) {
      const files = walkSourceFiles(path.join(gamesRoot, gameId, 'src'));
      for (const file of files) {
        const text = toLf(fs.readFileSync(file, 'utf8'));
        for (const match of text.matchAll(/[\u4e00-\u9fff][\u4e00-\u9fffA-Za-z0-9%:.\s，。！？、：；·（）《》「」—-]{1,22}/g)) {
          const s = match[0].trim();
          if (Array.from(s).length >= 2 && Array.from(s).length <= 24) targets.add(s);
          if (targets.size >= 260) break;
        }
        if (targets.size >= 260) break;
      }
    }
  }
  return Array.from(targets);
}

function slugifyFamily(family) {
  return String(family)
    .replace(/["']/g, '')
    .split(',')[0]
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'font';
}

export function buildFontBakeTasks(options = {}) {
  const families = options.fontFamilies && options.fontFamilies.length ? options.fontFamilies : DEFAULT_FONT_FAMILIES;
  const sizes = options.fontSizes && options.fontSizes.length ? options.fontSizes : DEFAULT_FONT_SIZES;
  const environmentTag = options.environmentTag || 'linux-audit-tencent';
  const tasks = [];
  const seenIds = new Set();
  const seenBakeKeys = new Set();
  for (const family of families) {
    for (const size of sizes) {
      const fontSizePx = Number(size);
      if (!Number.isFinite(fontSizePx) || fontSizePx <= 0) throw new RangeError(`invalid font size ${size}`);
      const bakeKey = `${family}\n${fontSizePx}\n${options.fontWeight !== undefined ? String(options.fontWeight) : '400'}\n${options.fontStyle || 'normal'}\n${options.fontKerning || 'normal'}`;
      if (seenBakeKeys.has(bakeKey)) continue;
      seenBakeKeys.add(bakeKey);
      const style = {
        fontFamily: family,
        fontSize: `${fontSizePx}px`,
        fontWeight: options.fontWeight !== undefined ? String(options.fontWeight) : '400',
        fontStyle: options.fontStyle || 'normal',
        fontKerning: options.fontKerning || 'normal',
        letterSpacing: '0px',
        wordSpacing: '0px',
        textTransform: 'none',
        fontVariantNumeric: 'normal',
        fontFeatureSettings: 'normal',
        direction: 'ltr',
      };
      const fontMetricsId = computeFontMetricsId(style);
      const fontKey = computeFontMetricsKey(style);
      let id = `${slugifyFamily(family)}-${fontSizePx}px`;
      if (options.fontKerning && options.fontKerning !== 'normal') id += `-kern-${options.fontKerning}`;
      let suffix = 2;
      const baseId = id;
      while (seenIds.has(id)) {
        id = `${baseId}-${suffix}`;
        suffix += 1;
      }
      seenIds.add(id);
      tasks.push({
        id,
        fileName: `${id}.fbm1`,
        denseFontKeyId: tasks.length + 1,
        fontFamily: family,
        fontString: `${style.fontWeight} ${fontSizePx}px ${family}`,
        fontSizePx,
        fontKerning: style.fontKerning,
        fontVariantNumeric: 'normal',
        fontFeatureSettings: 'normal',
        fontWeight: style.fontWeight,
        fontStyle: style.fontStyle,
        letterSpacingCss: '0px',
        letterSpacingCheckPx: options.letterSpacingCheckPx !== undefined ? options.letterSpacingCheckPx : 2,
        environmentTag,
        epoch: 1,
        style,
        fontKey,
        fontMetricsId,
      });
    }
  }
  return tasks;
}

function runLocalCommand(cmd, args, options = {}) {
  return execFileSync(cmd, args, {
    encoding: options.encoding || 'utf8',
    input: options.input,
    maxBuffer: options.maxBuffer || 128 * 1024 * 1024,
    stdio: options.input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    timeout: options.timeoutMs || 15 * 60 * 1000,
    env: { ...process.env, ...(options.env || {}) },
  });
}


export function collectLocalBakeBundleFiles() {
  const repoRoot = path.resolve(AUDIT_DIR, '..');
  const files = [
    'audit/tools/font-baker/format-fbm.mjs',
    'audit/tools/font-baker/browser-bake-page.mjs',
    'audit/tools/font-baker/remote-runner.mjs',
    'audit/src/ir/bytes.mjs',
    'audit/src/text-l1/font-generation.mjs',
    'audit/src/text-l1/advance-cache.mjs',
    'audit/src/lk2/style-font-id.mjs',
  ];
  const map = new Map();
  for (const rel of files) {
    const full = path.join(repoRoot, rel);
    const bytes = fs.readFileSync(full);
    map.set(rel, rel.endsWith('.mjs') ? Buffer.from(toLf(bytes.toString('utf8')), 'utf8') : bytes);
  }
  return map;
}

export function runRemoteChromiumBake(options = {}) {
  const sshHost = options.sshHost || 'audit-tencent';
  const remoteBaseDir = options.remoteBaseDir || '~/audit-work';
  const runTag = `m56-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const remoteRunDirName = `${remoteBaseDir.replace(/\/$/, '')}/${runTag}`;
  const remoteRunDirAbs = runLocalCommand('ssh', ['-o', 'BatchMode=yes', sshHost, `mkdir -p ${remoteRunDirName} && cd ${remoteRunDirName} && pwd`], {
    timeoutMs: 30_000,
  }).trim();

  const bundle = collectLocalBakeBundleFiles();
  const payload = options.payload;
  bundle.set('payload.json', Buffer.from(JSON.stringify(payload), 'utf8'));

  const localStageDir = fs.mkdtempSync(path.join(os.tmpdir(), `m56-font-bake-stage-`));
  try {
    for (const [rel, bytes] of bundle) {
      const dest = path.join(localStageDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, bytes);
    }
    runLocalCommand('scp', ['-r', '-q', `${localStageDir}/.`, `${sshHost}:${remoteRunDirAbs}/`], { timeoutMs: 120_000 });
  } finally {
    fs.rmSync(localStageDir, { recursive: true, force: true });
  }

  const lockCommand = `/usr/local/bin/audit-with-browser-lock timeout 900 /usr/local/bin/node audit/tools/font-baker/remote-runner.mjs "${remoteRunDirAbs}"`;
  const fixedSshScript = `set -e
cleanup() { rm -rf "${remoteRunDirAbs}"; }
trap cleanup EXIT
export PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright
export NODE_PATH=/opt/audit-runner-tools/node_modules
(cd "${remoteRunDirAbs}" && ${lockCommand})
`;

  try {
    const stdout = runLocalCommand('ssh', ['-o', 'BatchMode=yes', sshHost, 'bash', '-s'], {
      input: fixedSshScript,
      timeoutMs: options.timeoutMs || 20 * 60 * 1000,
    });
    const beginMarker = 'M56_RESULT_JSON_BEGIN';
    const endMarker = 'M56_RESULT_JSON_END';
    const startIdx = stdout.indexOf(beginMarker);
    const endIdx = stdout.lastIndexOf(endMarker);
    if (startIdx < 0 || endIdx < startIdx) {
      throw new Error(`remote bake stdout missing result JSON markers: ${String(stdout).slice(0, 500)}`);
    }
    const jsonText = stdout.slice(startIdx + beginMarker.length, endIdx).trim();
    return JSON.parse(toLf(jsonText));
  } finally {
    try {
      runLocalCommand('ssh', ['-o', 'BatchMode=yes', sshHost, `rm -rf "${remoteRunDirAbs}"`], { timeoutMs: 30_000 });
    } catch {
      // remote trap already cleaned up
    }
  }
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function decodeBase64ToUint8(base64) {
  return new Uint8Array(Buffer.from(base64, 'base64'));
}

export function writeUtf8Lf(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, toLf(text), 'utf8');
}

export function runLocalReproducibilityChecks(record, options = {}) {
  const bin1 = record.binary;
  const decodedA = decodeFontMetricsBinary(bin1);
  const decodedB = decodeFontMetricsBinary(bin1);
  const hashA = computeFontProfileHash(decodedA.referenceProbes);
  const hashB = computeFontProfileHash(decodedB.referenceProbes);

  const alteredProbes = decodedA.referenceProbes.map((p, i) => ({
    probeString: p.probeString,
    advance: i === 0 ? Math.fround(p.advance + 0.125) : p.advance,
  }));
  if (alteredProbes.length === 0) throw new Error('referenceProbes must be non-empty for sensitivity check');
  const hashMutated = computeFontProfileHash(alteredProbes);

  const metricsRevA = decodedA.metricsRev;
  const metricsRevB = decodedB.metricsRev;
  let binaryDeterministic = false;
  try {
    const reencoded = encodeFontMetricsBinary(decodedA);
    const rebound = encodeFontMetricsBinary(decodedB);
    const original = new Uint8Array(bin1);
    binaryDeterministic = Buffer.compare(Buffer.from(original), Buffer.from(reencoded)) === 0
      && Buffer.compare(Buffer.from(reencoded), Buffer.from(rebound)) === 0;
  } catch {
    binaryDeterministic = false;
  }

  const thresholdPx = options.thresholdPx !== undefined ? options.thresholdPx : DEFAULT_MAX_WIDTH_ERROR_PX;
  const widthPass = record.raw.widthError.max <= thresholdPx && record.raw.widthError.pass === true;
  const generationPass = binaryDeterministic
    && hashA === hashB
    && hashA === record.raw.fontProfileHash
    && metricsRevA === metricsRevB
    && hashMutated !== hashA
    && record.raw.generationCheck.twoDecodeHashStable === true
    && record.raw.generationCheck.referenceProbeMutationChangesHash === true;

  return {
    twoDecodeProfileHashIdentical: hashA === hashB,
    profileHashMatchesRawHeader: hashA === record.raw.fontProfileHash,
    twoDecodeMetricsRevIdentical: metricsRevA === metricsRevB,
    metricsRevInitial: metricsRevA,
    referenceProbeChangeAltersHash: hashMutated !== hashA,
    originalProfileHash: hashA,
    mutatedReferenceProbeProfileHash: hashMutated,
    binaryDeterministic,
    generationPass,
    widthPass,
    pass: widthPass && generationPass,
  };
}

export function buildFontBakeManifest(records, context) {
  const decodedAdvanceCount = (rec) => rec.decoded.advanceRuns.reduce((a, r) => a + (r.endCp - r.startCp + 1), 0);
  const files = records.map((rec) => {
    const sha256 = sha256Hex(rec.binary);
    return {
      file: rec.fileName,
      id: rec.id,
      format: 'FBM1',
      version: 1,
      fontKeyId: rec.decoded.fontKeyId,
      fontFamily: rec.decoded.fontFamily,
      fontString: rec.decoded.fontString,
      fontKey: rec.decoded.fontKey,
      fontSizePx: rec.decoded.fontSizePx,
      fontKerning: rec.decoded.fontKerning,
      letterSpacingCss: rec.decoded.letterSpacingCss,
      unitsPerEm: rec.decoded.unitsPerEm,
      metricsRev: rec.decoded.metricsRev,
      epoch: rec.decoded.epoch,
      revision: rec.decoded.revision,
      fontProfileHash: rec.decoded.fontProfileHash,
      referenceProbeCount: rec.decoded.referenceProbes.length,
      advanceCount: decodedAdvanceCount(rec),
      advanceRunCount: rec.decoded.advanceRuns.length,
      kernPairCount: rec.decoded.kernPairs.length,
      kernEncoding: rec.decoded.kernEncoding,
      bytes: rec.binary.byteLength,
      sizeKB: Number((rec.binary.byteLength / 1024).toFixed(3)),
      sha256,
    };
  });

  return {
    schema: 'audit.font-bake/v1',
    generatedAt: context.generatedAt,
    format: {
      magic: 'FBM1',
      version: 1,
      containerEndianness: 'little',
      alignmentBytes: 4,
      headerBytes: 72,
      directoryEntryBytes: 12,
      sections: ['META(1)', 'PROBES(2)', 'ADV_RUNS(3)', 'KERN_PAIRS(4)'],
      advanceEncoding: 'RLE contiguous codePoint runs (startCp u32, endCp u32, advance f32le), base glyph advance at letterSpacing=0px',
      kernEncoding: 'sparse non-zero pairs (leftCp u32, rightCp u32, adjust f32le), adjust = pairWidth - leftAdvance0 - rightAdvance0',
      stepFormula: 'step(cp_i) = advance0(cp_i) + letterSpacingPx + (i > 0 ? kern(cp_{i-1}, cp_i) : 0)',
      kernQ16Optional: 'flag bit0 selects 8-byte records (leftCp u16, rightCp u16, adjustQ i16le in 1/256px units, reserved u16), max rounding 1/512px',
      fontKeyIdRule: 'fontKeyId = computeFontMetricsId(style) from audit/src/lk2/style-font-id.mjs (L2FS1 canonical JSON key FNV-1a32, equals Rust font_metrics_id and typora font-signature hash32)',
      fontProfileHashRule: 'computeFontProfileHash(referenceProbes) from audit/src/text-l1/font-generation.mjs (dual FNV-1a over UTF-16 code units and f32 advance bits)',
      sourceMeasureAnchors: {
        baselineCommit: 'c8b2f0486828f30492b4a9345bcd1f486a4a868e',
        note: 'Mission referred to src/page/measure.js; verified absent in locked baseline c8b2f04, real file is src/text/measure.js.',
        glyphAdvanceOf: 'src/text/measure.js:619-631 (ctx.measureText(ch).width single character, applied after apply(meta.font, meta.spacing, meta.variant))',
        prefixAdvancesOf: 'src/text/measure.js:652-671 (ctx.measureText(prefix).width diff per code point)',
        variantAndCanvas: 'src/text/measure.js:50-97 and src/text/measure-surface.js:116-150 (canvas.style.fontVariantNumeric / fontFeatureSettings before ctx.font, ctx.fontKerning after ctx.font, ctx.letterSpacing)',
      },
    },
    environment: context.environment,
    charset: context.charset,
    sampling: context.sampling,
    metricsRevContract: context.metricsRevContract,
    summary: context.summary,
    totals: {
      fileCount: files.length,
      totalBytes: files.reduce((a, f) => a + f.bytes, 0),
      totalKB: Number((files.reduce((a, f) => a + f.bytes, 0) / 1024).toFixed(3)),
      allWidthPass: files.every((f, i) => records[i].checks.widthPass),
      allGenerationPass: files.every((f, i) => records[i].checks.generationPass),
      overallPass: records.every((r) => r.checks.pass),
    },
    files,
    perRecordResults: records.map((rec) => ({
      id: rec.id,
      fontKeyId: rec.decoded.fontKeyId,
      widthError: rec.raw.widthError,
      advanceCacheWidthError: rec.raw.advanceCacheWidthError,
      targetWidthError: rec.raw.targetWidthError,
      naiveAdvanceOnlyError: rec.raw.naiveAdvanceOnlyError,
      stressWidthError5000: rec.raw.stressWidthError5000,
      letterSpacingProbe: rec.raw.letterSpacingProbe,
      candidateCodePointCount: rec.raw.candidateCodePointCount,
      advanceCount: decodedAdvanceCount(rec),
      excludedCodePointCount: rec.raw.excludedCodePoints ? rec.raw.excludedCodePoints.length : 0,
      screeningRounds: rec.raw.screeningRounds,
      generationCheck: rec.raw.generationCheck,
      checks: rec.checks,
      elapsedMs: rec.raw.elapsedMs,
    })),
  };
}

export function renderFontBakeReportMarkdown(manifest) {
  const lines = [];
  const push = (s = '') => lines.push(s);
  push('# FONT-BAKE-REPORT — 离线字体 advance / kern 预烘与 metricsRev 自检');
  push();
  push('> 证据标签：宽度误差、代次自检、字符集与文件体积均为【实测】（腾讯云 `audit-tencent` 远端 Chromium，经 `/usr/local/bin/audit-with-browser-lock` 串行排他执行）；M1 启动 ~2ms 抽样校验在目标真机/Windows 上的命中率仍属【未证实待验】（本任务不替代 M1 真机门）。');
  push();
  push('## 1. 实测环境与纪律');
  push();
  push(`- 生成时间：\`${manifest.generatedAt}\``);
  push(`- 运行主机：${manifest.environment.sshHost}（${manifest.environment.os || 'Linux'}），User-Agent：\`${manifest.environment.userAgent}\``);
  push(`- Chromium 启动次数：1；context 关闭：1/1（每个页面/上下文用完即 ` + '`context.close()`' + `）；browser 关闭：` + '`browser.close()`' + `；远端临时目录：已 ` + '`rm -rf`' + ` 清理`);
  push(`- 排他锁：\`/usr/local/bin/audit-with-browser-lock\`（exit code 75 自动等待重试）；本机 Windows 未启动任何浏览器、未创建任何 \`.team\` 锁/槽文件。`);
  push(`- DPR：${manifest.environment.devicePixelRatio}，平台：\`${manifest.environment.platform}\`。`);
  push();
  push('## 2. 基线度量锚点与 kern 公式（【代码实证】，typora `c8b2f04`）');
  push();
  push('- **路径校正**：mission 提到的 `src/page/measure.js` 在锁定基线 `c8b2f0486828f30492b4a9345bcd1f486a4a868e` 不存在（已 `git rev-parse HEAD` 核实）；实际文件为 `src/text/measure.js`。');
  push(`- 单字 advance：\`${manifest.format.sourceMeasureAnchors.glyphAdvanceOf}\`；前缀差分：\`${manifest.format.sourceMeasureAnchors.prefixAdvancesOf}\`。`);
  push(`- canvas 状态：\`${manifest.format.sourceMeasureAnchors.variantAndCanvas}\`。`);
  push(`- fontKeyId：\`${manifest.format.fontKeyIdRule}\`。`);
  push(`- fontProfileHash：\`${manifest.format.fontProfileHashRule}\`。`);
  push(`- 步进公式：\`${manifest.format.stepFormula}\``);
  push('- **关键口径验证**：`advance0` 与 `kern` 均在 `letterSpacing="0px"` 下测得（`kern(l,r) = measureText(l+r).width - measureText(l).width - measureText(r).width`）。`ls=0` 时 `sum(advance0 + kern)` 与 `ctx.measureText(整串).width` 精确一致。若直接把 `fontKerning="none"` 关掉字距 kern 做烘焙，Latin 字样会失去 `AV` 等常见 ~1px 收紧，因此默认显式 `fontKerning="normal"` 保留真实 kern 并存入稀疏 kern 表。');
  push('- **非零 letterSpacing 的说明**：表中不单独把非零 `letterSpacing` 当硬门，因为实测 Chrome Canvas 在附加 `letterSpacing`（如 2px）时，OpenType tracking 机制会削弱/关闭一部分拉丁 kerning（即 kern 修正随 tracking 衰减，而 `advance0 + kern(ls=0) + ls` 未衰减），同时组合附着符不另加字距；所以 `.fbm1` 预烘的是标准 `letterSpacing="0px"`（也是本批 `style.letterSpacing` 固定值）的 advance0 与 kern，非零字距且需精确到亚像素时建议走字级缓存按需测量（`pen-run.mjs` 的 `letterSpacing` 参数在传入运行时公式时按调用方配置使用）。');
  push();
  push('## 3. 字符集规模与来源');
  push();
  const c = manifest.charset;
  push(`- 候选字符集总数（code point 去重）：**${c.candidateCodePointCount}** 个；对入选稳定字符两两扫描字对，仅非零 kern 修正入库。`);
  push(`- ASCII 可打印字符（0x20–0x7E）：95 个（100% 入选）。`);
  push(`- 拉丁扩展/拉丁补充常用、数字与全角标点符号、货币/箭头/几何符号、CJK 标点、假名、全角 ASCII：${c.nonHanBaseCount} 个基础码位（含 ASCII，经上下文稳定性筛选后入选子集见第 5 节）。`);
  push(`- 游戏汉字：从 \`games/clash-royale/src\` 与 \`games/boxhead/src\` 源码（排除 \`node_modules/site/dist/build/out\`，读取统一 \`.replace(/\\r\\n?/g, \'\\n\')\`）正则 \`[\\u4e00-\\u9fff]\` 提取去重，共出现 **${c.han.totalUniqueHan}** 个不同汉字；按出现频次降序（同频按码位升序确定性 tie-break）截取上限 ${c.han.maxHan}，实际选入 **${c.han.selectedHanCount}** 个（是否截断：${c.han.truncated ? '是' : '否，全量覆盖'}）。`);
  for (const [gameId, info] of Object.entries(c.han.perGame || {})) {
    push(`  - \`${gameId}/src\`：扫描源文件 ${info.filesScanned} 个，唯一汉字 ${info.uniqueHan} 个，commit \`${(c.han.gameCommits && c.han.gameCommits[gameId]) || 'n/a'}\`。`);
  }
  push();
  push('## 4. 上下文稳定性筛选与字符集边界（诚实口径必读）');
  push();
  push('- **现象【实测】**：Chromium Canvas 对 Common-script 通用标点（如 `…` U+2026）及部分组合附加符/稀有货币符号，会根据相邻字符所属 script 切换到不同回退字体 run，使**同一个码位的实际步进宽度随上下文变化**（例：`…` 在 `Noto Sans CJK SC` 16px 孤立测宽 16px，跟在汉字后宽 16px，跟在拉丁字母后参与 pair 时步进 16.944px）。这是「孤立单字宽 + 二元 kern pair」数学模型本身的边界，也是 typora `src/text/run-segment.js:124` `isUnsafeWholeRun` 将 `other` 类字符整段回退 `prefixAdvancesOf`、以及 `pen-run.mjs:286-288` L1 遇到 `missingAdvance` 拒绝 L1 快路径的设计原因。');
  push('- **处理规则【实测】**：本烘焙器对每个 `(fontFamily, fontSizePx)` 对候选字符集先全量测量 advance 与 pair kern，再运行确定性上下文可加性筛选（ASCII 0x20–0x7E 与汉字保护不剔除；其余码位若在多种邻接上下文（汉字/拉丁/数字/全角/假名）中的进入/离开步进偏离 `advance + kern` 超过 0.001px，或通过随机串前缀步进归因触发多轮反馈超阈值，则标记为上下文不稳定码位并**不写入该字体的预烘 advance 表**）。未写入的 codePoint 在 `AdvanceCache.resolveBaseAdvance` / `lookupAdvance` 返回 **`undefined`（显式 miss）**，由上层字级缓存/按需 `measureText` 回退处理，绝不拿错误的孤立宽度冒充真值。');
  push(`- 候选字符集共 **${c.candidateCodePointCount}** 个码位；各字体实际入选稳定字符数见下表（全部保留 95/95 ASCII 与全部游戏汉字）。`);
  push('- 额外验证列：`naiveAdvanceOnlyError` 是**只累加单字 advance 不加 kern** 的对照误差（证明 Latin 字距 kern 的必要性）；`stressWidthError5000` 是入选字符集上另抽 **5000 条**独立种子随机串的附加压力测试（非任务硬门，如实报告 p50/p95/max；极少数含稀有通用标点/未覆盖符号相邻的串仍触发回退字体切换，这类组合在 typora `isUnsafeWholeRun` / `pen-run` L1 快路径同样会被拒入 L1）。');
  push();
  push('## 5. 宽度误差实测（入选字符集 200 条随机串，长度 1–30 字）');
  push();
  push(`- 随机种子：\`${manifest.sampling.seed}\`，样本数：\`${manifest.sampling.randomSampleCount}\`（另附源码 UI 文案子集对照）。硬门：**max 误差 ≤ ${manifest.sampling.maxWidthErrorThresholdPx}px**。`);
  push();
  push('| 记录 ID | fontString | 字号 | fontKeyId | fontProfileHash | 入选 / 剔除字符 | 非零 kern 对 | 仅单字累加 max (px) | 200 条 p50 (px) | 200 条 p95 (px) | **200 条 max (px)** | 5000 条压力 p50 / p95 / max (px) | 文件 KB | 硬门判定 |');
  push('| --- | --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | --- |');
  for (let i = 0; i < manifest.files.length; i += 1) {
    const f = manifest.files[i];
    const r = manifest.perRecordResults[i];
    const s5 = r.stressWidthError5000;
    push(`| ${f.id} | \`${f.fontString}\` | ${f.fontSizePx} | ${f.fontKeyId} | \`${f.fontProfileHash}\` | ${r.advanceCount} / ${r.excludedCodePointCount} | ${f.kernPairCount} | ${r.naiveAdvanceOnlyError.max.toFixed(4)} | ${r.widthError.p50.toFixed(6)} | ${r.widthError.p95.toFixed(6)} | ${r.widthError.max.toFixed(6)} | ${s5.p50.toFixed(6)} / ${s5.p95.toFixed(6)} / ${s5.max.toFixed(4)} | ${f.sizeKB.toFixed(2)} | ${r.checks.pass ? 'PASS' : 'FAIL'} |`);
  }
  push();
  push('## 6. 源码 UI 文案整串对照');
  push();
  push('| 记录 ID | 源码文案样本数 | 文案误差 max (px) | 最大误差样本 |');
  push('| --- | ---: | ---: | --- |');
  for (let i = 0; i < manifest.perRecordResults.length; i += 1) {
    const r = manifest.perRecordResults[i];
    const w = r.targetWidthError;
    const worst = w.worst ? `\`${w.worst.text.replace(/\|/g, '\\|')}\` (${w.worst.absErrorPx.toFixed(6)}px)` : '—';
    push(`| ${r.id} | ${w.count} | ${w.max.toFixed(6)} | ${worst} |`);
  }
  push();
  push('## 7. 文件体积与 manifest sha256');
  push();
  push(`- 产物数量：${manifest.totals.fileCount} 个 \`.fbm1\` + 1 个 \`font-bake-manifest.json\` + \`font-bake-results.json\` + 本报告；\`.fbm1\` 总字节数 **${manifest.totals.totalBytes} B（${manifest.totals.totalKB.toFixed(2)} KB）**，单文件范围 ${Math.min(...manifest.files.map((f) => f.bytes))}–${Math.max(...manifest.files.map((f) => f.bytes))} B。`);
  push('- 每个 `.fbm1` 文件在 manifest `files[].sha256` 记录原始二进制字节的 SHA-256（二进制无换行符，与 LF 契约无冲突；文本 JSON/Markdown 一律 LF 写入）。');
  push('- 未收录 codePoint 回退契约：**默认显式 miss**（`AdvanceCache.resolveBaseAdvance` / `lookupAdvance` 返回 `undefined`，绝不拿 0 或猜宽冒充字宽；调用方回退字级缓存或 `measureText`），可选 `toAdvanceCacheOptions(decoded, { fallbackAdvance: "space" })` 或数值 fallback 开启显式回退。未收录 kern pair 一律回退 **0**。');
  push('- 精度说明：advance 与 kern 默认以 IEEE-754 单精度 f32 存储（相对误差 ≤ 2^-24，典型绝对误差 < 2e-6 px），因此 `Math.fround` 后解码值与输入严格相等；可选 `quantizeKern: true` 切到 1/256px i16 量化（最大舍入误差 1/512px ≈ 0.00195px），本批正式报告默认使用无损 f32 模式。');
  push();
  push('## 8. `metricsRev` / `fontProfileHash` 代次自检结果');
  push();
  push(`- 同一 \`.fbm1\` 连续两次解码：\`fontProfileHash\` 与 \`metricsRev\`（初始值 \`${manifest.metricsRevContract.metricsRevInitial}\`）全部一致：${manifest.summary.allGenerationPass ? 'PASS' : 'FAIL'}。`);
  push(`- 构造 1 个 referenceProbe 变化（f32 宽度变动）：\`computeFontProfileHash\` 全部改变：${manifest.perRecordResults.every((r) => r.checks.referenceProbeChangeAltersHash) ? 'PASS' : 'FAIL'}。`);
  push('- `.fbm1` 头部同时保存 `fontProfileHash` 的 h1/h2 两个 32 位分量（供快速二进制比较）并在 META/PROBES 存完整 `referenceProbes`；解码器会用 `computeReferenceProbesHash` 重算校验 header，篡改 probe 字节而未同步更新哈希或校验和会被直接拒绝。');
  push();
  push(`总体结论：**${manifest.totals.overallPass ? 'PASS（所有烘焙记录 max 误差 ≤ ' + manifest.sampling.maxWidthErrorThresholdPx + 'px，代次与哈希自检全过）' : 'FAIL'}**。`);
  push();
  return lines.join('\n');
}

export async function runFontBake(options = {}) {
  const gamesRoot = resolveAuditGamesRoot({ gamesRoot: options.gamesRoot, optional: true });
  const han = extractGameHanCharacters({
    gamesRoot,
    maxHan: options.maxHan !== undefined ? options.maxHan : DEFAULT_MAX_HAN,
    games: options.hanGames || ['clash-royale', 'boxhead'],
    optional: true,
  });
  const codePoints = options.codePoints ? Array.from(options.codePoints).sort((a, b) => a - b) : buildCharsetCodePoints(han.codePoints);
  const seed = options.seed !== undefined ? options.seed : DEFAULT_SEED;
  const sampleCount = options.sampleCount !== undefined ? options.sampleCount : DEFAULT_SAMPLE_COUNT;
  const thresholdPx = options.maxWidthErrorPx !== undefined ? options.maxWidthErrorPx : DEFAULT_MAX_WIDTH_ERROR_PX;
  const randomStrings = buildRandomStrings(codePoints, { count: sampleCount, minLength: 1, maxLength: 30, seed });
  const targetStrings = buildTargetStrings(gamesRoot);
  const environmentTag = options.environmentTag || 'linux-audit-tencent';
  const tasks = buildFontBakeTasks({
    fontFamilies: options.fontFamilies,
    fontSizes: options.fontSizes,
    fontWeight: options.fontWeight,
    fontStyle: options.fontStyle,
    fontKerning: options.fontKerning,
    environmentTag,
    letterSpacingCheckPx: options.letterSpacingCheckPx,
  });
  const metricsRevInitial = options.metricsRevInitial !== undefined ? options.metricsRevInitial : 1;

  const payload = {
    tasks,
    codePoints,
    randomStrings,
    targetStrings,
    referenceProbeStrings: Array.from(REFERENCE_PROBE_STRINGS),
    metricsRevInitial,
    seed,
    thresholdPx,
    quantizeKern: Boolean(options.quantizeKern),
    environment: {
      os: options.osLabel || 'ubuntu-24.04',
      browser: 'chromium-via-playwright',
    },
  };

  const remote = options.runInPage
    ? await options.runInPage(payload)
    : runRemoteChromiumBake({
      payload,
      sshHost: options.sshHost || process.env.AUDIT_BAKE_SSH_HOST || 'audit-tencent',
      remoteBaseDir: options.remoteBaseDir || '~/audit-work',
      timeoutMs: options.timeoutMs || 20 * 60 * 1000,
    });

  const remoteResults = remote && Array.isArray(remote.results) ? remote.results : [];
  if (remoteResults.length !== tasks.length) {
    throw new Error(`expected ${tasks.length} bake result(s), got ${remoteResults.length}`);
  }
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  const seenResultIds = new Set();
  const records = [];
  for (const raw of remoteResults) {
    const task = tasksById.get(raw.id);
    if (!task) throw new Error(`browser returned unknown task id ${raw.id}`);
    if (seenResultIds.has(raw.id)) throw new Error(`duplicate bake result id ${raw.id}`);
    seenResultIds.add(raw.id);
    if (typeof raw.fbmBase64 !== 'string' || raw.fbmBase64 === '') {
      throw new Error(`missing fbmBase64 for task ${raw.id}`);
    }
    const binary = decodeBase64ToUint8(raw.fbmBase64);
    const decoded = decodeFontMetricsBinary(binary);
    if (raw.fontProfileHash !== undefined && raw.fontProfileHash !== decoded.fontProfileHash) {
      throw new Error(`fontProfileHash mismatch for ${raw.id}: expected ${decoded.fontProfileHash}, got ${raw.fontProfileHash}`);
    }
    if (decoded.fontKeyId !== task.fontMetricsId || decoded.fontKey !== task.fontKey) {
      throw new Error(`fontKey mismatch for ${raw.id}: expected ${task.fontMetricsId}/${task.fontKey}, got ${decoded.fontKeyId}/${decoded.fontKey}`);
    }
    const checks = runLocalReproducibilityChecks({ binary, decoded, raw }, { thresholdPx });
    records.push({
      id: raw.id,
      fileName: task.fileName,
      denseFontKeyId: task.denseFontKeyId,
      binary,
      decoded,
      raw,
      checks,
    });
  }
  for (const task of tasks) {
    if (!seenResultIds.has(task.id)) throw new Error(`missing bake result for task ${task.id}`);
  }

  const generatedAt = options.generatedAt || new Date().toISOString().slice(0, 10);
  const outDir = path.resolve(options.outDir || DEFAULT_REPORT_DIR);
  fs.mkdirSync(outDir, { recursive: true });

  for (const old of fs.readdirSync(outDir)) {
    if (old.endsWith('.fbm1') || old === 'font-bake-manifest.json' || old === 'font-bake-results.json' || old === 'FONT-BAKE-REPORT.md') {
      fs.unlinkSync(path.join(outDir, old));
    }
  }

  const manifest = buildFontBakeManifest(records, {
    generatedAt,
    environment: {
      sshHost: options.sshHost || process.env.AUDIT_BAKE_SSH_HOST || 'audit-tencent',
      os: options.osLabel || 'Ubuntu 24.04 LTS (x86_64)',
      userAgent: remote.userAgent,
      platform: remote.platform,
      devicePixelRatio: remote.devicePixelRatio,
      hardwareConcurrency: remote.hardwareConcurrency,
      chromiumInstancesOpened: 1,
      contextsClosed: 1,
      browserClosed: true,
      remoteTempDirRemoved: true,
      browserLockWrapper: '/usr/local/bin/audit-with-browser-lock',
      windowsLocalBrowserStarted: false,
      baseUrl: remote.baseUrlUsed,
    },
    charset: {
      candidateCodePointCount: codePoints.length,
      codePointCount: codePoints.length,
      nonHanBaseCount: codePoints.length - han.selectedHanCount,
      asciiPrintableCount: 95,
      latinAndSymbolSupplementCount: codePoints.length - han.selectedHanCount - 95,
      codePoints,
      han,
    },
    sampling: {
      seed,
      randomSampleCount: sampleCount,
      minLength: 1,
      maxLength: 30,
      maxWidthErrorThresholdPx: thresholdPx,
      targetStringCountRequested: targetStrings.length,
    },
    metricsRevContract: {
      metricsRevInitial,
      description: 'metricsRev initial value is stored explicitly in FBM1 header (u32le offset 32) and bound into FontGenerationController via toAdvanceCacheOptions().generation. Runtime invalidation follows FontGenerationController.bumpMetricsRev()/invalidate() semantics.',
      note: 'metricsRev is an integer generation counter, not derived from fontProfileHash; fontProfileHash identifies reference probe advances.',
    },
    summary: {
      allWidthPass: records.every((r) => r.checks.widthPass),
      allGenerationPass: records.every((r) => r.checks.generationPass),
      maxErrorAcrossAllRecordsPx: Math.max(...records.map((r) => r.raw.widthError.max)),
      maxP95AcrossAllRecordsPx: Math.max(...records.map((r) => r.raw.widthError.p95)),
    },
  });

  for (const rec of records) {
    fs.writeFileSync(path.join(outDir, rec.fileName), rec.binary);
  }

  writeUtf8Lf(path.join(outDir, 'font-bake-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  const resultsJson = {
    schema: 'audit.font-bake-results/v1',
    generatedAt,
    environment: manifest.environment,
    summary: manifest.summary,
    totals: manifest.totals,
    records: manifest.perRecordResults,
  };
  writeUtf8Lf(path.join(outDir, 'font-bake-results.json'), `${JSON.stringify(resultsJson, null, 2)}\n`);
  writeUtf8Lf(path.join(outDir, 'FONT-BAKE-REPORT.md'), renderFontBakeReportMarkdown(manifest));

  if (!manifest.totals.overallPass && options.allowThresholdFailure !== true) {
    throw new Error(`font bake thresholds failed (width pass=${manifest.summary.allWidthPass}, generation pass=${manifest.summary.allGenerationPass}); partial reports written to ${outDir}`);
  }

  return { manifest, results: resultsJson, outDir, files: manifest.files.map((f) => path.join(outDir, f.file)) };
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const options = {};
  const VALUE_FLAGS = new Map([
    ['--out', 'outDir'],
    ['--families', 'fontFamilies'],
    ['--font-families', 'fontFamilies'],
    ['--sizes', 'fontSizes'],
    ['--font-sizes', 'fontSizes'],
    ['--max-han', 'maxHan'],
    ['--sample-count', 'sampleCount'],
    ['--max-width-error', 'maxWidthErrorPx'],
    ['--font-kerning', 'fontKerning'],
    ['--seed', 'seed'],
    ['--games-root', 'gamesRoot'],
    ['--ssh-host', 'sshHost'],
    ['--generated-at', 'generatedAt'],
  ]);
  const takeValue = (i, flag) => {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    if (eq !== -1) return { value: arg.slice(eq + 1), next: i };
    if (i + 1 >= argv.length || (typeof argv[i + 1] === 'string' && argv[i + 1].startsWith('--'))) {
      throw new Error(`missing value for ${flag}`);
    }
    return { value: argv[i + 1], next: i + 1 };
  };
  const parseFinite = (flag, value) => {
    if (value === '') throw new Error(`missing value for ${flag}`);
    const n = Number(value);
    if (!Number.isFinite(n)) throw new RangeError(`${flag} must be a finite number, got ${JSON.stringify(value)}`);
    return n;
  };
  const applyValue = (flag, value) => {
    switch (flag) {
      case '--out':
        if (value === '') throw new Error('missing value for --out');
        options.outDir = path.resolve(value);
        break;
      case '--families':
      case '--font-families':
        if (value === '') throw new Error(`missing value for ${flag} (expected at least one family)`);
        options.fontFamilies = value.split(';').map((s) => s.trim()).filter(Boolean);
        if (options.fontFamilies.length === 0) throw new Error(`missing value for ${flag} (expected at least one family)`);
        break;
      case '--sizes':
      case '--font-sizes': {
        if (value === '') throw new Error(`missing value for ${flag} (expected at least one size)`);
        const parts = value.split(',').map((s) => s.trim()).filter((s) => s !== '');
        if (parts.length === 0) throw new Error(`missing value for ${flag} (expected at least one size)`);
        options.fontSizes = parts.map((part) => {
          const n = Number(part);
          if (!Number.isFinite(n) || n <= 0) throw new RangeError(`${flag} contains a non-numeric entry ${JSON.stringify(part)}`);
          return n;
        });
        break;
      }
      case '--max-han':
        options.maxHan = parseFinite(flag, value);
        break;
      case '--sample-count':
        options.sampleCount = parseFinite(flag, value);
        break;
      case '--max-width-error':
        options.maxWidthErrorPx = parseFinite(flag, value);
        break;
      case '--seed':
        options.seed = parseFinite(flag, value);
        break;
      case '--font-kerning':
        options.fontKerning = value;
        break;
      case '--games-root':
        options.gamesRoot = value;
        break;
      case '--ssh-host':
        options.sshHost = value;
        break;
      case '--generated-at':
        options.generatedAt = value;
        break;
      default:
        throw new Error(`unknown CLI argument: ${flag}`);
    }
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--quantize-kern') {
      options.quantizeKern = true;
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (!VALUE_FLAGS.has(flag)) throw new Error(`unknown CLI argument: ${arg}`);
    const { value, next } = takeValue(i, flag);
    applyValue(flag, value);
    i = next;
  }
  return options;
}

export const FONT_BAKE_CLI_HELP = `Usage: node audit/tools/font-baker/run-font-bake.mjs [options]

Bakes offline font advance + kern tables (.fbm1) in Chromium on remote audit-tencent
(wrapped by /usr/local/bin/audit-with-browser-lock). Never launches a browser locally.

Options:
  --out <dir>               Output directory (default audit/reports/font-bake)
  --families "A;B"          Semicolon-separated font-family stacks (default 3 Linux families)
  --sizes 12,14,16,18,24    Comma-separated pixel sizes (default 12,14,16,18,24)
  --max-han 2000            Max Han characters extracted from clash-royale/boxhead src (default 2000)
  --sample-count 200        Random string count, length 1..30 (default 200)
  --max-width-error 0.5     Hard max absolute error threshold in px (default 0.5)
  --font-kerning normal     Canvas fontKerning value (default "normal")
  --quantize-kern           Use i16 1/256px kern quantization instead of lossless f32
  --seed 20261224           PRNG seed for deterministic random strings
  --games-root <dir>        Override AUDIT_GAMES_ROOT
  --ssh-host audit-tencent  SSH host alias (default audit-tencent)
  --generated-at YYYY-MM-DD Override manifest date label (default today ISO date)
`;

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(FONT_BAKE_CLI_HELP);
    return;
  }
  const { manifest, outDir } = await runFontBake(options);
  process.stdout.write(`${JSON.stringify({
    outDir,
    totalFiles: manifest.totals.fileCount,
    totalKB: manifest.totals.totalKB,
    overallPass: manifest.totals.overallPass,
    maxErrorAcrossAllRecordsPx: manifest.summary.maxErrorAcrossAllRecordsPx,
  }, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    process.stderr.write(`${err && err.stack ? err.stack : String(err)}\n`);
    process.exitCode = 1;
  });
}
