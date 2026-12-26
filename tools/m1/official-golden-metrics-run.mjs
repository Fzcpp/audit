#!/usr/bin/env node
// M379 — official golden corpus -> vsChrome metrics runner CLI (pure Node, no browser, no network).
//
// M374 (tools/m1/official-golden-metrics.mjs) is the pure metrics bridge:
// official golden evidence + golden/candidate pixels -> per-DPR vsChrome
// metrics, worst-case per-DPR aggregation, frozen official threshold verdicts
// and the M335 buildOfficialGoldenVsChromeArm seam. M335
// (tools/m1/official-golden-capture.mjs) captured the official golden corpus
// from the ORIGINAL clash-royale game page under a gitignored out/ directory:
//   manifest.json + hashes.json + corpus.json + environment.json
//   <scene>/dpr<d>/golden.png + <scene>/dpr<d>/metadata.json
// (scene = battle | deck, dpr = 1 | 2; verified by verifyOfficialGoldenCorpus).
// What was missing is this runner: take a real M335 official golden corpus plus
// caller-supplied candidate screenshots (per scene+DPR), run the M374 bridge,
// and emit one auditable JSON result to gitignored out/.
//
// Flow (all pure Node; never launches a browser, never touches chrome.lock,
// never writes reports/ by default, never fetches the network):
//   1. parse args; refuse any --out inside reports/ (unless --allow-reports-write);
//   2. verify + load the official golden corpus via M335 verifyOfficialGoldenCorpus
//      (corpusHash / hashes / environment / metadata / PNG IHDR checked fail-closed),
//      and build the M335 evidence document (buildGoldenEvidenceForAdapter) for
//      every scene x DPR pair in manifest.scenes x [1, 2];
//   3. resolve candidate screenshots per scene@dpr (explicit scene@dpr=path
//      entries override a {scene}/{dpr} path template; injected RGBA images or
//      PNG bytes are accepted by the pure function API);
//   4. call M374 computeOfficialGoldenVsChromeMetrics with pngjs + pixelmatch
//      resolved lazily from a read-only node_modules root (createRequire; no
//      static dependency; the pure API takes injected pixelmatch/decodePng);
//   5. optionally build the M335 official-golden vsChrome arm
//      (buildOfficialGoldenVsChromeArmFromResults -> buildOfficialGoldenVsChromeArm);
//   6. write JSON result to out/ (default audit/out/m1-official-golden-metrics/
//      official-golden-metrics-result.json) or stdout with --out -.
//
// Exit code semantics (never confuse "metrics computed" with "gate passed"):
//   0 = metrics computed; the result JSON was written/printed. Threshold
//       pass/fail lives in result.pass / result.verdicts / result.failingDprs /
//       result.sceneResults[].failingMetrics — a FAILING metrics result is still
//       exit 0 and is emitted verbatim (never clamped or dropped).
//   2 = fail-closed: usage error, missing corpus/candidate file, corpus verify
//       failure (missing corpusHash, hash/tamper drift, invalid metadata/PNG
//       header), dimension mismatch, PNG decode failure, pixelmatch/pngjs module
//       resolution failure, arm build failure, or refused reports/ write.
//       On exit 2 no result JSON is written or printed.
//
// Thresholds are the frozen official GOLDEN_THRESHOLDS (paintMax 0.005,
// blobMax 16, inkMax 0.5, inkMassMax 0.15; identical to M374
// OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS). This runner has no threshold override
// flag and never loosens or rounds metrics.
//
// PNG decoding / pixelmatch are NOT static dependencies. The CLI resolves
// `pngjs` + `pixelmatch` lazily through createRequire from, in order:
//   --modules-from <dir|package.json>, $AUDIT_M1_MODULES_DIR,
//   <mainRoot>/typora-wt-audit/package.json (read-only locked environment,
//   same resolver style as tools/m1/visual-evidence-capture.mjs).
// The exported pure function takes injected `pixelmatch` / `decodePng`.
//
// Every returned result is a deep-frozen independent copy; inputs (candidate
// images, corpus files on disk, options) are never mutated.
//
// Usage:
//   node tools/m1/official-golden-metrics-run.mjs --corpus <dir>
//     --candidate <scene@dpr=path | template-with-{scene}-{dpr}> [...]
//     [--candidate-text <scene@dpr=path>] [--out <path|->] [--arm]
//     [--generated-at <iso>] [--modules-from <dir|package.json>]
//     [--allow-reports-write] [--help]
//
// Exports:
//   OFFICIAL_GOLDEN_METRICS_RUN_SCHEMA_VERSION, OFFICIAL_GOLDEN_METRICS_RUN_KIND,
//   DEFAULT_OUT_PATH, EXIT_SEMANTICS, USAGE, OfficialGoldenMetricsRunError,
//   parseOfficialGoldenMetricsRunArgs(argv),
//   resolveMetricsRunOutPath(outPath, { allowReportsWrite?, cwd?, auditDir? }),
//   resolveMetricsMainRoot(),
//   loadMetricsCodecModules({ modulesFrom?, mainRoot?, env? }),
//   loadVerifiedOfficialGoldenCorpus(corpusDir),
//   runOfficialGoldenMetrics(options) -> deep-frozen result,
//   runCli(argv, io?) -> exit code (0 computed / 2 fail-closed)

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  OFFICIAL_GOLDEN_DPRS,
  OFFICIAL_GOLDEN_KIND,
  OFFICIAL_GOLDEN_PROVENANCE,
  OFFICIAL_GOLDEN_SCENES,
  buildGoldenEvidenceForAdapter,
  sha256Hex,
  verifyOfficialGoldenCorpus,
} from './official-golden-capture.mjs';
import {
  buildOfficialGoldenVsChromeArmFromResults,
  computeOfficialGoldenVsChromeMetrics,
} from './official-golden-metrics.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(__dirname, '..', '..');

export const OFFICIAL_GOLDEN_METRICS_RUN_SCHEMA_VERSION = 'audit-m1-official-golden-metrics-run/1';
export const OFFICIAL_GOLDEN_METRICS_RUN_KIND = 'audit-m1-official-golden-metrics-run';
export const DEFAULT_OUT_PATH = path.join(AUDIT_DIR, 'out', 'm1-official-golden-metrics', 'official-golden-metrics-result.json');

export const EXIT_SEMANTICS = Object.freeze({
  computed: 0,
  failClosed: 2,
  note: 'exit 0 = metrics computed and result JSON written/printed; threshold pass/fail lives in result.pass / result.verdicts / result.failingDprs (failing metrics are emitted verbatim, not dropped); exit 2 = fail-closed (usage error, missing corpus/candidate, missing corpusHash, corpus verify failure, dimension mismatch, PNG decode failure, module resolution failure, arm failure or refused reports/ write) and NO result JSON is written or printed',
});

export const USAGE = `usage: node tools/m1/official-golden-metrics-run.mjs --corpus <dir> --candidate <scene@dpr=path|template> [options]

纯 Node 把 M335 official golden 语料 + 候选截图跑成可复核 JSON（不启动浏览器、不联网）：
  --corpus <dir>                      official golden 语料目录（manifest.json/hashes.json/corpus.json/environment.json + <scene>/dpr<N>/golden.png + metadata.json）
  --candidate <scene@dpr=path>        按场景/DPR 指定候选截图（可重复，如 battle@1=out/b1.png；优先于模板）
  --candidate <template>              候选路径模板，支持 {scene} 与 {dpr} 占位符（如 out/{scene}/dpr{dpr}.png；无占位符时对所有场景/DPR 使用同一文件）
  --candidate-text <scene@dpr=path>   候选文本表 JSON（[{id,text}] 或 {id:text}，可选；用于 textMismatches）
  --out <path|->                      输出结果 JSON（默认 audit/out/m1-official-golden-metrics/official-golden-metrics-result.json；默认拒绝 reports/；- 表示 stdout）
  --arm                               额外组装 M335 buildOfficialGoldenVsChromeArm 臂（写入结果 arm 字段）
  --generated-at <iso>                结果 generatedAt（默认当前时间）
  --modules-from <dir|package.json>   只读解析 pngjs + pixelmatch 的 node_modules 根（默认 $AUDIT_M1_MODULES_DIR 或主根 typora-wt-audit/package.json）
  --allow-reports-write               显式允许写入 reports/（默认拒绝）
  --help, -h                          显示本帮助

退出码（清晰区分计算完成与门禁通过）：
  0 = 指标计算完成且结果 JSON 已写出/打印；阈值 pass/fail 记录在 JSON 的 pass / verdicts / failingDprs / sceneResults[].failingMetrics 中
  2 = fail-closed：用法错误、缺语料/缺候选文件、语料校验失败（缺 corpusHash、哈希/元数据/PNG 头不匹配）、尺寸不匹配、PNG 解码失败、模块缺失、arm 构建失败或拒绝写 reports/；exit 2 时不产出结果 JSON

阈值冻结为官方 GOLDEN_THRESHOLDS（paintMax 0.005 / blobMax 16 / inkMax 0.5 / inkMassMax 0.15），本工具没有阈值覆盖参数，也不改写任何既有文件或 reports/。`;

const HEX64 = /^[0-9a-f]{64}$/;
const CANDIDATE_PAIR_RE = /^([A-Za-z0-9_-]+)@(\d+)=(.+)$/;

export class OfficialGoldenMetricsRunError extends Error {
  constructor(code, message, details = null) {
    super(`official-golden-metrics-run: ${message}`);
    this.name = 'OfficialGoldenMetricsRunError';
    this.code = code;
    this.details = details;
  }
}

// --------------------------------------------------------------- basic safe helpers

function hasOwn(obj, key) {
  try {
    return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function safeGet(obj, key) {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function isPlainObject(value) {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isPositiveInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function cloneJsonValue(value) {
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = cloneJsonValue(value[key]);
    return out;
  }
  return value;
}

function failType(message) {
  throw new TypeError(`official-golden-metrics-run: ${message}`);
}

function failClosed(code, message, details = null) {
  throw new OfficialGoldenMetricsRunError(code, message, details);
}

// --------------------------------------------------------------- CLI args

export function parseOfficialGoldenMetricsRunArgs(argv) {
  if (!Array.isArray(argv)) throw new TypeError('parseOfficialGoldenMetricsRunArgs: argv must be an array');
  const args = {
    corpusDir: null,
    candidateTemplate: null,
    candidatePairs: [],
    candidateTextPairs: [],
    outPath: DEFAULT_OUT_PATH,
    includeArm: false,
    generatedAt: null,
    modulesFrom: null,
    allowReportsWrite: false,
    help: false,
  };
  const seenCandidatePairs = new Set();
  const seenTextPairs = new Set();
  const takeValue = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`);
    return value;
  };
  const parsePair = (raw, flag) => {
    const m = CANDIDATE_PAIR_RE.exec(raw);
    if (!m) throw new Error(`${flag} requires scene@dpr=<path>, got ${JSON.stringify(raw)}`);
    const scene = m[1];
    const dpr = Number.parseInt(m[2], 10);
    if (!OFFICIAL_GOLDEN_SCENES.includes(scene)) {
      throw new Error(`unknown scene ${JSON.stringify(scene)} in ${flag} (allowed: ${OFFICIAL_GOLDEN_SCENES.join(', ')})`);
    }
    if (!OFFICIAL_GOLDEN_DPRS.includes(dpr)) {
      throw new Error(`unknown dpr ${JSON.stringify(m[2])} in ${flag} (allowed: ${OFFICIAL_GOLDEN_DPRS.join(', ')})`);
    }
    return { scene, dpr, path: m[3] };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (typeof token !== 'string') throw new TypeError(`parseOfficialGoldenMetricsRunArgs: argv[${i}] must be a string`);
    if (token === '--corpus') {
      args.corpusDir = takeValue(i, '--corpus');
      i += 1;
    } else if (token === '--candidate') {
      const raw = takeValue(i, '--candidate');
      i += 1;
      if (CANDIDATE_PAIR_RE.test(raw)) {
        const pair = parsePair(raw, '--candidate');
        const key = `${pair.scene}@${pair.dpr}`;
        if (seenCandidatePairs.has(key)) throw new Error(`duplicate --candidate pair ${key}`);
        seenCandidatePairs.add(key);
        args.candidatePairs.push(pair);
      } else {
        if (args.candidateTemplate !== null) {
          throw new Error('--candidate template may be given at most once; use scene@dpr=path for per-pair overrides');
        }
        args.candidateTemplate = raw;
      }
    } else if (token === '--candidate-text') {
      const raw = takeValue(i, '--candidate-text');
      i += 1;
      const pair = parsePair(raw, '--candidate-text');
      const key = `${pair.scene}@${pair.dpr}`;
      if (seenTextPairs.has(key)) throw new Error(`duplicate --candidate-text pair ${key}`);
      seenTextPairs.add(key);
      args.candidateTextPairs.push(pair);
    } else if (token === '--out') {
      args.outPath = takeValue(i, '--out');
      i += 1;
    } else if (token === '--arm') {
      args.includeArm = true;
    } else if (token === '--generated-at') {
      args.generatedAt = takeValue(i, '--generated-at');
      i += 1;
    } else if (token === '--modules-from') {
      args.modulesFrom = takeValue(i, '--modules-from');
      i += 1;
    } else if (token === '--allow-reports-write') {
      args.allowReportsWrite = true;
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    } else {
      throw new Error(`unknown argument ${token}`);
    }
  }
  if (!args.help && !args.corpusDir) throw new Error('missing --corpus <dir>');
  return args;
}

// --------------------------------------------------------------- out-dir guard

function isInsideDir(parentDir, targetPath) {
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rel = path.relative(fold(parentDir), fold(targetPath));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function hasReportsSegment(resolvedPath) {
  return resolvedPath.split(/[\\/]+/).some((segment) => segment.toLowerCase() === 'reports');
}

// Refuse writing under any reports/ directory by default (committed evidence
// stays read-only for this runner). Same policy as M335 / M2 producer CLIs.
export function resolveMetricsRunOutPath(outPath, { allowReportsWrite = false, cwd = process.cwd(), auditDir = AUDIT_DIR } = {}) {
  if (!isNonEmptyString(outPath)) failType('outPath must be a non-empty string');
  const resolved = path.resolve(cwd, outPath);
  if (!allowReportsWrite) {
    const reportsDir = path.resolve(auditDir, 'reports');
    if (isInsideDir(reportsDir, resolved) || hasReportsSegment(resolved)) {
      failClosed('reports-write-refused', `refusing to write --out into reports/ by default (${resolved}); pass --allow-reports-write to opt in explicitly`);
    }
  }
  return resolved;
}

// --------------------------------------------------------------- lazy codec module resolution

export function resolveMetricsMainRoot() {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: AUDIT_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return common ? path.dirname(common) : path.resolve(AUDIT_DIR, '..');
  } catch {
    return path.resolve(AUDIT_DIR, '..');
  }
}

// Lazily resolve pngjs + pixelmatch from a read-only node_modules root and
// return the decodePng adapter + pixelmatch function for the M374 bridge.
// Never a static import; never runs at module load time.
export function loadMetricsCodecModules({ modulesFrom = null, mainRoot = null, env = process.env } = {}) {
  const candidates = [];
  if (modulesFrom !== null && modulesFrom !== undefined) {
    if (!isNonEmptyString(modulesFrom)) failType('modulesFrom must be a non-empty string when provided');
    const resolved = path.resolve(modulesFrom);
    let marker = resolved;
    try {
      if (fs.statSync(resolved).isDirectory()) marker = path.join(resolved, 'package.json');
    } catch {
      // keep the given path as createRequire base; resolution will fail below if unusable
    }
    candidates.push({ marker, label: `--modules-from ${modulesFrom}` });
  } else {
    const envDir = env && isNonEmptyString(env.AUDIT_M1_MODULES_DIR) ? env.AUDIT_M1_MODULES_DIR : null;
    if (envDir) {
      const dir = path.resolve(envDir);
      candidates.push({ marker: path.join(dir, 'package.json'), label: `AUDIT_M1_MODULES_DIR=${dir}` });
    }
    const root = mainRoot || resolveMetricsMainRoot();
    candidates.push({ marker: path.join(root, 'typora-wt-audit', 'package.json'), label: path.join(root, 'typora-wt-audit', 'package.json') });
  }
  const errors = [];
  for (const { marker, label } of candidates) {
    try {
      const req = createRequire(marker);
      const pngjs = req('pngjs');
      const PNG = pngjs && pngjs.PNG;
      if (!PNG || !PNG.sync || typeof PNG.sync.read !== 'function') throw new Error('pngjs.PNG.sync.read missing');
      const pmMod = req('pixelmatch');
      const pixelmatch = typeof pmMod === 'function' ? pmMod : (pmMod && pmMod.default);
      if (typeof pixelmatch !== 'function') throw new Error('pixelmatch export is not a function');
      const versions = {};
      try { versions.pngjs = req('pngjs/package.json').version; } catch { /* optional */ }
      try { versions.pixelmatch = req('pixelmatch/package.json').version; } catch { /* optional */ }
      const decodePng = (bytes) => {
        const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
        const png = PNG.sync.read(buf);
        return { width: png.width, height: png.height, data: png.data };
      };
      return { decodePng, pixelmatch, PNG, versions, resolvedFrom: marker };
    } catch (err) {
      errors.push(`${label}: ${err && err.message ? err.message : String(err)}`);
    }
  }
  failClosed('modules-unavailable', `unable to resolve pngjs/pixelmatch (${errors.join('; ')}); install them read-only or pass --modules-from <dir>`);
}

// --------------------------------------------------------------- corpus loading

// Verify + load an M335 official golden corpus directory. Fails closed with
// coded OfficialGoldenMetricsRunError before any metrics work:
//   corpus-missing      dir missing / not a directory / manifest unreadable
//   corpus-hash-missing manifest.corpusHash absent or not a 64-hex sha256
//   corpus-invalid      verifyOfficialGoldenCorpus rejected (tampered hashes,
//                       missing files, invalid metadata/PNG header, non
//                       official-golden manifest, non formal-clean environment)
//   evidence-invalid    buildGoldenEvidenceForAdapter rejected metadata
export function loadVerifiedOfficialGoldenCorpus(corpusDir) {
  if (!isNonEmptyString(corpusDir)) failType('corpusDir must be a non-empty string');
  const resolved = path.resolve(corpusDir);
  let stat = null;
  try { stat = fs.statSync(resolved); } catch { /* missing */ }
  if (!stat) failClosed('corpus-missing', `corpus directory not found: ${corpusDir}`);
  if (!stat.isDirectory()) failClosed('corpus-missing', `corpus path is not a directory: ${corpusDir}`);
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(resolved, 'manifest.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    failClosed('corpus-missing', `cannot read manifest.json from ${corpusDir}: ${err && err.message ? err.message : String(err)}`);
  }
  if (!isPlainObject(manifest)) failClosed('corpus-missing', 'manifest.json must contain a JSON object');
  const declaredHash = hasOwn(manifest, 'corpusHash') ? safeGet(manifest, 'corpusHash') : undefined;
  if (typeof declaredHash !== 'string' || !HEX64.test(declaredHash)) {
    failClosed('corpus-hash-missing', 'manifest.corpusHash must be a 64-hex sha256; refusing to run without corpusHash');
  }
  const verify = verifyOfficialGoldenCorpus(resolved);
  if (!verify.ok) {
    const summary = verify.errors.slice(0, 5).map((e) => `${e.code}@${e.path}: ${e.message}`).join('; ');
    failClosed('corpus-invalid', `official golden corpus verification failed (${verify.errors.length} error(s)): ${summary}`, verify.errors);
  }
  if (verify.manifest.goldenKind !== OFFICIAL_GOLDEN_KIND || verify.manifest.goldenProvenance !== OFFICIAL_GOLDEN_PROVENANCE) {
    failClosed('corpus-invalid', `manifest goldenKind/goldenProvenance must be ${OFFICIAL_GOLDEN_KIND}/${OFFICIAL_GOLDEN_PROVENANCE}`);
  }
  if (verify.corpusHash !== declaredHash) {
    failClosed('corpus-invalid', `corpusHash drift after verification: ${verify.corpusHash} != ${declaredHash}`);
  }
  const manifestScenes = Array.isArray(verify.manifest.scenes) ? verify.manifest.scenes : [];
  const sceneIds = OFFICIAL_GOLDEN_SCENES.filter((id) => manifestScenes.includes(id));
  if (sceneIds.length === 0) failClosed('corpus-invalid', 'corpus manifest has no official golden scenes (battle/deck)');
  const viewport = verify.manifest.viewport;
  const entries = [];
  for (const scene of sceneIds) {
    for (const dpr of OFFICIAL_GOLDEN_DPRS) {
      const sceneEntry = verify.scenes && verify.scenes[scene] ? verify.scenes[scene][String(dpr)] : null;
      if (!sceneEntry) failClosed('corpus-invalid', `verified corpus missing scene ${scene} DPR${dpr}`);
      let evidence;
      try {
        evidence = buildGoldenEvidenceForAdapter(sceneEntry.metadata);
      } catch (err) {
        failClosed('evidence-invalid', `${scene} DPR${dpr}: ${err && err.message ? err.message : String(err)}`);
      }
      if (evidence.scene !== scene || evidence.dpr !== dpr) {
        failClosed('evidence-invalid', `${scene} DPR${dpr}: evidence reports scene=${JSON.stringify(evidence.scene)} dpr=${JSON.stringify(evidence.dpr)}`);
      }
      if (evidence.viewport.width !== viewport.width || evidence.viewport.height !== viewport.height) {
        failClosed('evidence-invalid', `${scene} DPR${dpr}: evidence viewport does not match manifest viewport`);
      }
      const goldenPath = path.join(resolved, scene, `dpr${dpr}`, 'golden.png');
      let goldenBytes;
      try {
        goldenBytes = fs.readFileSync(goldenPath);
      } catch (err) {
        failClosed('corpus-invalid', `cannot read golden screenshot ${scene}/dpr${dpr}/golden.png: ${err && err.message ? err.message : String(err)}`);
      }
      entries.push({
        scene,
        dpr,
        evidence,
        goldenPath,
        goldenBytes,
        goldenSha256: sceneEntry.screenshot.sha256,
        goldenBytesLength: sceneEntry.screenshot.bytes,
      });
    }
  }
  return {
    dir: resolved,
    manifest: verify.manifest,
    environment: verify.environment,
    hashes: verify.hashes,
    corpus: verify.corpus,
    corpusHash: verify.corpusHash,
    sceneIds,
    entries,
  };
}

// --------------------------------------------------------------- result assembly

function expandCandidateTemplate(template, scene, dpr) {
  return template.split('{scene}').join(scene).split('{dpr}').join(String(dpr));
}

function classifyMetricsError(message) {
  if (/dimension mismatch/i.test(message)) return 'dimension-mismatch';
  if (/decodePng failed/i.test(message)) return 'decode-failed';
  return 'metrics-failed';
}

// Pure-ish runner: reads the corpus + candidate files from disk (or accepts
// injected candidate images/bytes), computes the M374 bridge metrics and
// returns a deep-frozen independent JSON-serializable result. Takes injected
// `pixelmatch` (required) and `decodePng` (required when any image is PNG
// bytes) so tests never need pngjs/pixelmatch installed.
export function runOfficialGoldenMetrics(options = {}) {
  if (!isPlainObject(options)) failType(`options must be a plain object (got ${options === null ? 'null' : typeof options})`);
  const readOption = (key) => (hasOwn(options, key) ? safeGet(options, key) : undefined);
  const corpusDir = readOption('corpusDir');
  if (!isNonEmptyString(corpusDir)) failType('options.corpusDir must be a non-empty string');
  const pixelmatch = readOption('pixelmatch');
  if (typeof pixelmatch !== 'function') {
    failType('options.pixelmatch must be an injected pixelmatch function (pngjs/pixelmatch are not static dependencies)');
  }
  const decodePng = readOption('decodePng');
  if (decodePng !== undefined && typeof decodePng !== 'function') {
    failType('options.decodePng must be a function when provided');
  }
  const cwd = readOption('cwd');
  if (cwd !== undefined && !isNonEmptyString(cwd)) failType('options.cwd must be a non-empty string when provided');
  const baseCwd = cwd === undefined ? process.cwd() : cwd;
  const generatedAt = readOption('generatedAt');
  if (generatedAt !== undefined && generatedAt !== null && !isNonEmptyString(generatedAt)) {
    failType('options.generatedAt must be a non-empty string or null');
  }
  const includeArm = readOption('includeArm');
  if (includeArm !== undefined && typeof includeArm !== 'boolean') failType('options.includeArm must be a boolean when provided');
  const candidatesRaw = readOption('candidates');
  if (candidatesRaw !== undefined && !Array.isArray(candidatesRaw)) failType('options.candidates must be an array when provided');
  const candidateTemplate = readOption('candidateTemplate');
  if (candidateTemplate !== undefined && candidateTemplate !== null && !isNonEmptyString(candidateTemplate)) {
    failType('options.candidateTemplate must be a non-empty string when provided');
  }
  const candidateTextsRaw = readOption('candidateTexts');
  if (candidateTextsRaw !== undefined && !Array.isArray(candidateTextsRaw)) failType('options.candidateTexts must be an array when provided');
  const codecInfo = readOption('codecInfo');
  if (codecInfo !== undefined && codecInfo !== null && !isPlainObject(codecInfo)) failType('options.codecInfo must be a plain object or null');

  const corpus = loadVerifiedOfficialGoldenCorpus(corpusDir);
  const requiredPairs = corpus.entries.map((entry) => ({ scene: entry.scene, dpr: entry.dpr }));
  const sceneIds = corpus.sceneIds;
  const dprs = OFFICIAL_GOLDEN_DPRS.slice();
  const validatePair = (scene, dpr, label) => {
    if (typeof scene !== 'string' || !sceneIds.includes(scene)) {
      failClosed('candidate-invalid', `${label}: unknown scene ${JSON.stringify(scene)} (allowed: ${sceneIds.join(', ')})`);
    }
    if (!dprs.includes(dpr)) {
      failClosed('candidate-invalid', `${label}: unknown dpr ${JSON.stringify(dpr)} (allowed: ${dprs.join(', ')})`);
    }
    return `${scene}@${dpr}`;
  };

  // 1. explicit / injected candidate entries
  const candidateByKey = new Map();
  for (let i = 0; i < (candidatesRaw || []).length; i += 1) {
    const label = `options.candidates[${i}]`;
    const entry = candidatesRaw[i];
    if (!isPlainObject(entry)) failClosed('candidate-invalid', `${label} must be a plain object`);
    const key = validatePair(safeGet(entry, 'scene'), safeGet(entry, 'dpr'), label);
    if (candidateByKey.has(key)) failClosed('candidate-invalid', `${label}: duplicate candidate for ${key}`);
    const hasPath = hasOwn(entry, 'path') && safeGet(entry, 'path') !== undefined && safeGet(entry, 'path') !== null;
    const hasImage = hasOwn(entry, 'image') && safeGet(entry, 'image') !== undefined && safeGet(entry, 'image') !== null;
    if ((hasPath ? 1 : 0) + (hasImage ? 1 : 0) !== 1) {
      failClosed('candidate-invalid', `${label}: exactly one of path or image is required for ${key}`);
    }
    const candidate = { scene: entry.scene, dpr: entry.dpr };
    if (hasPath) {
      const rawPath = safeGet(entry, 'path');
      if (!isNonEmptyString(rawPath)) failClosed('candidate-invalid', `${label}.path must be a non-empty string`);
      candidate.path = path.resolve(baseCwd, rawPath);
    } else {
      candidate.image = safeGet(entry, 'image');
    }
    if (hasOwn(entry, 'textContents') && safeGet(entry, 'textContents') !== undefined) {
      candidate.textContents = safeGet(entry, 'textContents');
    }
    candidateByKey.set(key, candidate);
  }

  // 2. template fills every required pair not explicitly supplied
  if (candidateTemplate !== undefined && candidateTemplate !== null) {
    for (const pair of requiredPairs) {
      const key = `${pair.scene}@${pair.dpr}`;
      if (candidateByKey.has(key)) continue;
      candidateByKey.set(key, {
        scene: pair.scene,
        dpr: pair.dpr,
        path: path.resolve(baseCwd, expandCandidateTemplate(candidateTemplate, pair.scene, pair.dpr)),
      });
    }
  }

  // 3. optional candidate text tables (merged onto candidate entries)
  for (let i = 0; i < (candidateTextsRaw || []).length; i += 1) {
    const label = `options.candidateTexts[${i}]`;
    const entry = candidateTextsRaw[i];
    if (!isPlainObject(entry)) failClosed('candidate-invalid', `${label} must be a plain object`);
    const key = validatePair(safeGet(entry, 'scene'), safeGet(entry, 'dpr'), label);
    if (!hasOwn(entry, 'textContents') || safeGet(entry, 'textContents') === undefined) {
      failClosed('candidate-invalid', `${label}.textContents is required`);
    }
    const candidate = candidateByKey.get(key);
    if (!candidate) failClosed('candidate-missing', `${label}: no candidate screenshot registered for ${key}`);
    if (hasOwn(candidate, 'textContents') && candidate.textContents !== undefined) {
      failClosed('candidate-invalid', `${label}: duplicate textContents for ${key}`);
    }
    candidate.textContents = safeGet(entry, 'textContents');
  }

  const missing = requiredPairs.filter((pair) => !candidateByKey.has(`${pair.scene}@${pair.dpr}`));
  if (missing.length > 0) {
    failClosed('candidate-missing', `no candidate screenshot for ${missing.map((p) => `${p.scene}@${p.dpr}`).join(', ')} (pass --candidate <scene>@<dpr>=<path> or --candidate <template with {scene}/{dpr}>)`);
  }

  // 4. build bridge entries in canonical scene x DPR order
  const candidateInputs = [];
  const bridgeEntries = [];
  for (const corpusEntry of corpus.entries) {
    const key = `${corpusEntry.scene}@${corpusEntry.dpr}`;
    const candidate = candidateByKey.get(key);
    let candidateImage;
    let candidateInfo;
    if (candidate.path !== undefined) {
      let bytes;
      try {
        bytes = fs.readFileSync(candidate.path);
      } catch (err) {
        failClosed('candidate-missing', `cannot read candidate screenshot for ${key}: ${candidate.path}: ${err && err.message ? err.message : String(err)}`);
      }
      candidateImage = bytes;
      candidateInfo = {
        scene: corpusEntry.scene,
        dpr: corpusEntry.dpr,
        kind: 'path',
        path: candidate.path,
        bytes: bytes.byteLength,
        sha256: sha256Hex(bytes),
      };
    } else if (candidate.image instanceof Uint8Array) {
      candidateImage = candidate.image;
      candidateInfo = {
        scene: corpusEntry.scene,
        dpr: corpusEntry.dpr,
        kind: 'png-bytes',
        bytes: candidate.image.byteLength,
        sha256: sha256Hex(candidate.image),
      };
    } else if (isPlainObject(candidate.image)) {
      candidateImage = candidate.image;
      const w = safeGet(candidate.image, 'width');
      const h = safeGet(candidate.image, 'height');
      candidateInfo = {
        scene: corpusEntry.scene,
        dpr: corpusEntry.dpr,
        kind: 'rgba',
        width: typeof w === 'number' ? w : null,
        height: typeof h === 'number' ? h : null,
      };
    } else {
      failClosed('candidate-invalid', `${key}: image must be an RGBA object { width, height, data } or PNG bytes`);
    }
    if (candidate.textContents !== undefined) candidateInfo.textContentsProvided = true;
    candidateInputs.push(candidateInfo);
    const bridgeEntry = {
      evidence: corpusEntry.evidence,
      goldenImage: corpusEntry.goldenBytes,
      candidateImage,
    };
    if (candidate.textContents !== undefined) bridgeEntry.candidateTextContents = candidate.textContents;
    bridgeEntries.push(bridgeEntry);
  }

  // 5. M374 bridge (frozen thresholds; no override path)
  let bridge;
  try {
    bridge = computeOfficialGoldenVsChromeMetrics({
      entries: bridgeEntries,
      pixelmatch,
      ...(decodePng === undefined ? {} : { decodePng }),
    });
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    failClosed(classifyMetricsError(message), message);
  }

  // 6. optional M335 official-golden vsChrome arm
  let arm = null;
  if (includeArm === true) {
    try {
      arm = buildOfficialGoldenVsChromeArmFromResults({
        manifest: corpus.manifest,
        environment: corpus.environment,
        results: bridge.results,
      });
    } catch (err) {
      failClosed('arm-failed', `cannot build M335 official-golden vsChrome arm: ${err && err.message ? err.message : String(err)}`);
    }
  }

  const failingDprs = OFFICIAL_GOLDEN_DPRS.filter((dpr) => {
    const verdict = bridge.verdicts[String(dpr)];
    return verdict && verdict.pass === false;
  });
  const result = {
    schemaVersion: OFFICIAL_GOLDEN_METRICS_RUN_SCHEMA_VERSION,
    kind: OFFICIAL_GOLDEN_METRICS_RUN_KIND,
    generatedAt: generatedAt === undefined ? null : generatedAt,
    goldenKind: bridge.goldenKind,
    goldenProvenance: bridge.goldenProvenance,
    corpusHash: corpus.corpusHash,
    goldenSource: corpus.manifest.goldenSource,
    seed: corpus.manifest.seed,
    viewport: { width: corpus.manifest.viewport.width, height: corpus.manifest.viewport.height },
    dprs,
    scenes: sceneIds.slice(),
    corpus: {
      dir: corpus.dir,
      verifyOk: true,
      manifestSchemaVersion: corpus.manifest.schemaVersion,
      environmentFormalCheck: Boolean(corpus.manifest.environmentFormalCheck && corpus.manifest.environmentFormalCheck.ok === true),
      filesVerified: Object.keys(corpus.hashes.files).length,
    },
    codec: codecInfo === undefined || codecInfo === null ? null : cloneJsonValue(codecInfo),
    candidateInputs,
    sceneResults: cloneJsonValue(bridge.results),
    perDpr: cloneJsonValue(bridge.perDpr),
    thresholds: cloneJsonValue(bridge.thresholds),
    verdicts: cloneJsonValue(bridge.verdicts),
    failingDprs,
    pass: bridge.pass,
    arm: arm === null ? null : cloneJsonValue(arm),
    exitSemantics: {
      computed: EXIT_SEMANTICS.computed,
      failClosed: EXIT_SEMANTICS.failClosed,
      note: EXIT_SEMANTICS.note,
    },
    disclosure: {
      ...cloneJsonValue(bridge.disclosure),
      runner: 'M379 official golden metrics runner: verifyOfficialGoldenCorpus -> buildGoldenEvidenceForAdapter -> computeOfficialGoldenVsChromeMetrics (M374 bridge) -> optional buildOfficialGoldenVsChromeArmFromResults (M335)',
      candidate: 'candidate screenshots are caller-supplied per scene+DPR (candidateInputs records path/sha256 or injected image shape); this runner never resizes, aligns, clamps or fabricates pixels',
      exitCode: EXIT_SEMANTICS.note,
      arm: includeArm === true
        ? 'arm built from manifest + corpus environment + bridge results via M374 buildOfficialGoldenVsChromeArmFromResults (M335 buildOfficialGoldenVsChromeArm)'
        : 'arm not requested (pass --arm to embed the M335 official-golden vsChrome arm)',
      noThresholdOverride: 'thresholds are the frozen official GOLDEN_THRESHOLDS; this runner exposes no threshold override flag',
    },
  };
  return deepFreeze(result);
}

// --------------------------------------------------------------- CLI

function readCandidateTextFiles(args, cwd) {
  const out = [];
  for (const pair of args.candidateTextPairs) {
    const resolved = path.resolve(cwd, pair.path);
    let text;
    try {
      text = fs.readFileSync(resolved, 'utf8');
    } catch (err) {
      failClosed('candidate-invalid', `cannot read candidate text table for ${pair.scene}@${pair.dpr}: ${pair.path}: ${err && err.message ? err.message : String(err)}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (err) {
      failClosed('candidate-invalid', `invalid JSON in candidate text table for ${pair.scene}@${pair.dpr}: ${pair.path}: ${err && err.message ? err.message : String(err)}`);
    }
    out.push({ scene: pair.scene, dpr: pair.dpr, textContents: parsed });
  }
  return out;
}

function formatCliError(err) {
  const lines = [`error: ${err && err.message ? err.message : String(err)}`];
  if (err && err.name === 'OfficialGoldenMetricsRunError' && Array.isArray(err.details)) {
    for (const e of err.details.slice(0, 10)) {
      const code = e && e.code !== undefined ? e.code : 'error';
      const where = e && e.path !== undefined ? e.path : '$';
      const message = e && e.message !== undefined ? e.message : String(e);
      lines.push(`  - ${code}@${where}: ${message}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const cwd = io.cwd || process.cwd();

  let args;
  try {
    args = parseOfficialGoldenMetricsRunArgs(argv);
  } catch (error) {
    stderr.write(`error: ${error.message}\n${USAGE}\n`);
    return EXIT_SEMANTICS.failClosed;
  }
  if (args.help) {
    stdout.write(`${USAGE}\n`);
    return EXIT_SEMANTICS.computed;
  }

  // Guard output target before any heavy work / module loading.
  if (args.outPath !== '-') {
    try {
      resolveMetricsRunOutPath(args.outPath, { allowReportsWrite: args.allowReportsWrite, cwd });
    } catch (error) {
      stderr.write(formatCliError(error));
      return EXIT_SEMANTICS.failClosed;
    }
  }

  // Lazy: pngjs + pixelmatch are resolved only now (or injected via io.codec).
  let codec;
  try {
    codec = io.codec || loadMetricsCodecModules({ modulesFrom: args.modulesFrom, env: process.env });
    if (!codec || typeof codec.pixelmatch !== 'function') throw new TypeError('injected codec must expose pixelmatch()');
  } catch (error) {
    stderr.write(formatCliError(error));
    return EXIT_SEMANTICS.failClosed;
  }

  let result;
  try {
    const candidates = args.candidatePairs.map((pair) => ({
      scene: pair.scene,
      dpr: pair.dpr,
      path: path.resolve(cwd, pair.path),
    }));
    const candidateTexts = readCandidateTextFiles(args, cwd);
    result = runOfficialGoldenMetrics({
      corpusDir: path.resolve(cwd, args.corpusDir),
      candidates,
      candidateTemplate: args.candidateTemplate,
      candidateTexts,
      pixelmatch: codec.pixelmatch,
      decodePng: codec.decodePng,
      includeArm: args.includeArm,
      generatedAt: args.generatedAt !== null ? args.generatedAt : new Date().toISOString(),
      cwd,
      codecInfo: {
        pngjs: codec.versions && typeof codec.versions.pngjs === 'string' ? codec.versions.pngjs : null,
        pixelmatch: codec.versions && typeof codec.versions.pixelmatch === 'string' ? codec.versions.pixelmatch : null,
        resolvedFrom: typeof codec.resolvedFrom === 'string' ? codec.resolvedFrom : null,
      },
    });
  } catch (error) {
    stderr.write(formatCliError(error));
    return EXIT_SEMANTICS.failClosed;
  }

  const jsonText = `${JSON.stringify(result, null, 2)}\n`;
  try {
    if (args.outPath === '-') {
      stdout.write(jsonText);
    } else {
      const resolvedOut = resolveMetricsRunOutPath(args.outPath, { allowReportsWrite: args.allowReportsWrite, cwd });
      fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
      fs.writeFileSync(resolvedOut, jsonText, 'utf8');
    }
  } catch (error) {
    stderr.write(`error: cannot write output: ${error && error.message ? error.message : String(error)}\n`);
    return EXIT_SEMANTICS.failClosed;
  }

  const failing = result.failingDprs.length > 0 ? result.failingDprs.join(',') : 'none';
  stderr.write(`[official-golden-metrics-run] corpusHash=${result.corpusHash} pass=${result.pass} failingDprs=${failing} out=${args.outPath}\n`);
  return EXIT_SEMANTICS.computed;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  process.exitCode = runCli(process.argv.slice(2));
}
