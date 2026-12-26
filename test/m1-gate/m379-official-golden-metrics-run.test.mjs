// M379 official golden metrics runner CLI — pure-Node teeth tests (no Chrome, no pngjs/pixelmatch dependency).
//
// Covers tools/m1/official-golden-metrics-run.mjs:
//   - module contract (LF only, no browser/network/static pngjs import, frozen
//     official thresholds, no threshold override flags, default out under out/)
//   - arg parser + out-dir guard (reports/ refused by default, opt-in explicit)
//   - synthetic M335 official golden corpus fixture (battle/deck x DPR1/DPR2,
//     real verifyOfficialGoldenCorpus path) + fake codec modules
//   - normal run: identical candidates -> zero paint/blob/ink/inkMass, measured
//     counts, pass=true, official thresholds, corpusHash/goldenKind/provenance,
//     deep-frozen independent copy, semantic equivalence with M374 bridge
//   - --arm end-to-end: equals M374 buildOfficialGoldenVsChromeArmFromResults /
//     M335 buildOfficialGoldenVsChromeArm and is accepted by M255 adapter
//   - over-gate candidates (blob / paint / ink / inkMass) still compute
//     verbatim (pass=false inside JSON); worst-case per-DPR aggregation
//   - candidate specs: template {scene}/{dpr}, explicit scene@dpr overrides,
//     injected RGBA/PNG-bytes images, candidate text tables + textMismatches
//   - fail-closed: missing/duplicate/unknown candidates, missing corpus,
//     missing corpusHash, tampered hashes/metadata, non official-golden
//     manifest, dimension mismatch, decode failure, unmeasured inkMass,
//     module resolution failure, reports/ refusal
//   - CLI spawn e2e: exit 0 on pass AND on over-gate fail (pass/fail in JSON);
//     exit 2 fail-closed with NO output file; --out -; --help; stderr summary
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  OFFICIAL_GOLDEN_CAPTURE_SCHEMA_VERSION,
  OFFICIAL_GOLDEN_SCENES,
  OFFICIAL_GOLDEN_DPRS,
  OFFICIAL_GOLDEN_DEFAULT_SEED,
  SCENE_SPECS,
  crc32,
  sha256Hex,
  computeCorpusHashFromFiles,
  buildGoldenEvidenceForAdapter,
  buildOfficialGoldenCorpusArtifacts,
  buildOfficialGoldenVsChromeArm,
  writeOfficialGoldenCorpusFiles,
  verifyOfficialGoldenCorpus,
} from '../../tools/m1/official-golden-capture.mjs';
import {
  OFFICIAL_GOLDEN_METRICS_SCHEMA_VERSION,
  OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS,
  computeOfficialGoldenVsChromeMetrics,
  computeOfficialGoldenSceneVsChromeMetrics,
  buildOfficialGoldenVsChromeArmFromResults,
} from '../../tools/m1/official-golden-metrics.mjs';
import { GOLDEN_THRESHOLDS } from '../../tools/golden-compare/compare-metrics.mjs';
import { normalizeVisualEvidence } from '../../tools/m1/visual-evidence-adapter.mjs';
import { M1_THRESHOLDS } from '../../src/perf-gate/evaluator.mjs';
import {
  OFFICIAL_GOLDEN_METRICS_RUN_SCHEMA_VERSION,
  OFFICIAL_GOLDEN_METRICS_RUN_KIND,
  DEFAULT_OUT_PATH,
  EXIT_SEMANTICS,
  USAGE,
  OfficialGoldenMetricsRunError,
  parseOfficialGoldenMetricsRunArgs,
  resolveMetricsRunOutPath,
  loadMetricsCodecModules,
  loadVerifiedOfficialGoldenCorpus,
  runOfficialGoldenMetrics,
  runCli,
} from '../../tools/m1/official-golden-metrics-run.mjs';
import { makeFormalEnvManifest, makeVisualEvidenceInput } from './helpers.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const CLI_PATH = path.join(AUDIT_ROOT, 'tools', 'm1', 'official-golden-metrics-run.mjs');
const SRC_PATH = CLI_PATH;

const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';
const VW = 390;
const VH = 844;
const GOLDEN_TEXTS = Object.freeze({
  battle: ['1:45', '战斗卡组'],
  deck: ['8/8', '22'],
});

// --------------------------------------------------------------- shared image/glyph layout

// Deterministic RGBA generator shared between unit tests and the fake pngjs
// module written into temp node_modules. Variants:
//   0 identical to golden, 1 = 8x8 spot (blob fail), 2 = 60x60 block (paint+blob fail),
//   3 = dimmer glyphs (inkMass fail), 4 = glyphs shifted 4px (ink fail),
//   9 = decode failure marker (fake pngjs throws).
// The CSS layout matches makeSceneMetadata(): text blocks sit inside the
// visibleTextRect/window bands; spots sit outside every textRect and edge.
function drawPixels(width, height, variant) {
  const BG = [13, 21, 38];
  const WHITE = [240, 240, 240];
  const GRAY = [120, 120, 120];
  const dpr = width / 390;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const at = i * 4;
    data[at] = BG[0];
    data[at + 1] = BG[1];
    data[at + 2] = BG[2];
    data[at + 3] = 255;
  }
  const fill = (x, y, w, h, rgb) => {
    const x0 = Math.max(0, Math.round(x));
    const y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(width, Math.round(x + w));
    const y1 = Math.min(height, Math.round(y + h));
    for (let py = y0; py < y1; py += 1) {
      let at = (py * width + x0) * 4;
      for (let px = x0; px < x1; px += 1) {
        data[at] = rgb[0];
        data[at + 1] = rgb[1];
        data[at + 2] = rgb[2];
        data[at + 3] = 255;
        at += 4;
      }
    }
  };
  const shift = variant === 4 ? 4 : 0;
  const glyph = variant === 3 ? GRAY : WHITE;
  fill((28 + shift) * dpr, 34 * dpr, 52 * dpr, 12 * dpr, glyph);
  fill((28 + shift) * dpr, 74 * dpr, 84 * dpr, 12 * dpr, glyph);
  if (variant === 1) fill(300 * dpr, 500 * dpr, 8 * dpr, 8 * dpr, WHITE);
  if (variant === 2) fill(300 * dpr, 500 * dpr, 60 * dpr, 60 * dpr, WHITE);
  return data;
}

function makePseudoPng(width, height, marker = 0) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 6;
  const typeAndData = Buffer.concat([Buffer.from('IHDR', 'ascii'), ihdrData]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(13, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(typeAndData), 0);
  // Trailing marker byte after the IHDR chunk (computePngDimensions reads only
  // the header; the fake decoder/unit decodePng read byte 33 as the variant).
  return Buffer.concat([sig, len, Buffer.from('IHDR', 'ascii'), ihdrData, crcBuf, Buffer.from([marker])]);
}

function decodePseudoPng(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a pseudo png');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const marker = buf.length > 33 ? buf[33] : 0;
  if (marker === 9) throw new Error('pseudo png decode failure (marker 9)');
  return { width, height, data: drawPixels(width, height, marker) };
}

function pixelmatchStub(a, b, diff, width, height, opts = {}) {
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : 0.1;
  let changed = 0;
  for (let i = 0; i < width * height; i += 1) {
    const at = i * 4;
    const delta = Math.max(
      Math.abs(a[at] - b[at]),
      Math.abs(a[at + 1] - b[at + 1]),
      Math.abs(a[at + 2] - b[at + 2]),
    ) / 255;
    if (delta > threshold) {
      changed += 1;
      if (diff) {
        diff[at] = 255;
        diff[at + 1] = 0;
        diff[at + 2] = 0;
        diff[at + 3] = 255;
      }
    }
  }
  return changed;
}

// --------------------------------------------------------------- corpus fixture

function makeSceneMetadata(sceneId, dpr, { lowMass = false } = {}) {
  const texts = GOLDEN_TEXTS[sceneId];
  const textBoxes = lowMass
    ? [{
      id: `${sceneId}:text:0`,
      path: `#screen-${sceneId} > i#tiny`,
      text: '1',
      x: 8, y: 8, width: 8, height: 8,
      textRect: [10, 10, 4, 4],
      lineRects: [[10, 10, 4, 4]],
      visibleTextRect: [10, 10, 4, 4],
      fontSizeCss: 2,
      baselineCss: 13,
      clipRects: [],
    }]
    : [
      {
        id: `${sceneId}:text:0`,
        path: `#screen-${sceneId} > b#timer`,
        text: texts[0],
        x: 20, y: 28, width: 68, height: 24,
        textRect: [24, 30, 60, 20],
        lineRects: [[24, 30, 60, 20]],
        visibleTextRect: [24, 30, 60, 20],
        fontSizeCss: 20,
        baselineCss: 46,
        clipRects: [],
      },
      {
        id: `${sceneId}:text:1`,
        path: `#screen-${sceneId} > p#hint`,
        text: texts[1],
        x: 20, y: 68, width: 108, height: 24,
        textRect: [24, 70, 100, 20],
        lineRects: [[24, 70, 100, 20]],
        visibleTextRect: [24, 70, 100, 20],
        fontSizeCss: 20,
        baselineCss: 86,
        clipRects: [],
      },
    ];
  return {
    schemaVersion: OFFICIAL_GOLDEN_CAPTURE_SCHEMA_VERSION,
    scene: sceneId,
    dpr,
    viewport: { width: VW, height: VH },
    window: { innerWidth: VW, innerHeight: VH, devicePixelRatio: dpr, scrollX: 0, scrollY: 0 },
    canvas: {
      id: 'stage',
      rect: [0, 0, VW, VH],
      width: Math.floor(VW * Math.min(dpr, 1.75)),
      height: Math.floor(VH * Math.min(dpr, 1.75)),
      cssWidth: VW,
      cssHeight: VH,
      devicePixelRatio: dpr,
      pixelRatio: Math.min(dpr, 1.75),
      rendererPixelRatio: Math.min(dpr, 1.75),
    },
    freezeCssApplied: true,
    counts: {
      boxes: 0,
      textBoxes: textBoxes.length,
      textRects: textBoxes.length,
      clippedTextBoxes: 0,
    },
    boxes: [],
    textBoxes,
    clippedTextBoxes: [],
    frozenState: {
      scene: sceneId,
      seed: OFFICIAL_GOLDEN_DEFAULT_SEED,
      runtimeNow: 0.1,
      runtimeStopped: true,
      framesAdvanced: 5,
      game: {
        phase: sceneId === 'battle' ? 'normal' : 'menu',
        paused: sceneId === 'battle',
        time: 0,
        countdown: 0,
        timeLeft: sceneId === 'battle' ? 105 : 180,
        elixir: [8, 5],
        crowns: [2, 1],
        selected: -1,
      },
      hud: null,
      domReadback: { activeScreens: [sceneId === 'battle' ? 'screen-battle' : 'screen-deck'] },
    },
    screenshot: { file: 'golden.png', width: VW * dpr, height: VH * dpr, devicePixelRatio: dpr },
  };
}

function makeCorpusArtifacts({ lowMass = false } = {}) {
  const scenes = OFFICIAL_GOLDEN_SCENES.map((id) => ({
    id,
    urlPath: SCENE_SPECS[id].urlPath,
    rootSelector: SCENE_SPECS[id].rootSelector,
    primeFrames: SCENE_SPECS[id].primeFrames,
    postFreezeFrames: SCENE_SPECS[id].postFreezeFrames,
    frozenState: SCENE_SPECS[id].frozenState,
    mapping: SCENE_SPECS[id].mapping,
    expectedReadback: SCENE_SPECS[id].expectedReadback,
    perDpr: {
      1: { metadata: makeSceneMetadata(id, 1, { lowMass }), screenshot: makePseudoPng(VW, VH, 0) },
      2: { metadata: makeSceneMetadata(id, 2, { lowMass }), screenshot: makePseudoPng(VW * 2, VH * 2, 0) },
    },
  }));
  return buildOfficialGoldenCorpusArtifacts({
    environment: makeFormalEnvManifest(),
    scenes,
    source: {
      game: 'clash-royale',
      entry: 'game.html',
      repoHead: null,
      gameHtmlSha256: 'a'.repeat(64),
      gameJsSha256: 'b'.repeat(64),
      gameCssSha256: 'c'.repeat(64),
      glbCount: 0,
      iconCount: 0,
      servedFrom: 'site',
    },
    seed: OFFICIAL_GOLDEN_DEFAULT_SEED,
    capturedAt: FIXED_GENERATED_AT,
    run: { windowValid: false, test: true },
    generator: { tool: 'm379-test', node: process.version },
  });
}

function writeCorpus(dir, options = {}) {
  writeOfficialGoldenCorpusFiles(dir, makeCorpusArtifacts(options));
  return dir;
}

function writeCandidateTree(dir, variantsByKey = {}) {
  for (const scene of OFFICIAL_GOLDEN_SCENES) {
    for (const dpr of OFFICIAL_GOLDEN_DPRS) {
      const variant = variantsByKey[`${scene}@${dpr}`] || 0;
      const file = path.join(dir, scene, `dpr${dpr}.png`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, makePseudoPng(VW * dpr, VH * dpr, variant));
    }
  }
  return dir;
}

function writeCandidateFile(file, { dpr = 1, variant = 0, width = null, height = null } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, makePseudoPng(width === null ? VW * dpr : width, height === null ? VH * dpr : height, variant));
  return file;
}

function withTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

function setupFixture(t, { variants = {}, lowMass = false, candidateName = 'candidates' } = {}) {
  const root = withTempDir(t, 'm379-run-');
  const corpusDir = path.join(root, 'corpus');
  writeCorpus(corpusDir, { lowMass });
  const candDir = path.join(root, candidateName);
  writeCandidateTree(candDir, variants);
  const template = path.join(candDir, '{scene}', 'dpr{dpr}.png');
  return { root, corpusDir, candDir, template };
}

// Fake read-only node_modules root (pngjs + pixelmatch) so CLI spawn tests run
// without any external dependency.
function writeFakeModules(rootDir, { pngjsMode = 'ok', pixelmatchMode = 'ok' } = {}) {
  const pngjsDir = path.join(rootDir, 'node_modules', 'pngjs');
  const pmDir = path.join(rootDir, 'node_modules', 'pixelmatch');
  fs.mkdirSync(pngjsDir, { recursive: true });
  fs.mkdirSync(pmDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'package.json'), `${JSON.stringify({ name: 'm379-fake-modules', private: true })}\n`);
  fs.writeFileSync(path.join(pngjsDir, 'package.json'), `${JSON.stringify({ name: 'pngjs', version: '7.0.0-fake', main: 'index.js' })}\n`);
  fs.writeFileSync(path.join(pmDir, 'package.json'), `${JSON.stringify({ name: 'pixelmatch', version: '5.3.0-fake', main: 'index.js' })}\n`);
  const pngjsCode = `'use strict';
const drawPixels = ${drawPixels.toString()};
function read(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('fake pngjs: invalid signature');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const marker = buf.length > 33 ? buf[33] : 0;
  if (marker === 9) throw new Error('fake pngjs decode failure (marker 9)');
  if (marker > 9) throw new Error('fake pngjs: unknown marker ' + marker);
  return { width, height, data: drawPixels(width, height, marker) };
}
const PNG = { sync: { read } };
${pngjsMode === 'broken' ? 'module.exports = { PNG: {} };' : 'module.exports = { PNG };'}
`;
  fs.writeFileSync(path.join(pngjsDir, 'index.js'), pngjsCode);
  const pmCode = pixelmatchMode === 'ok'
    ? `'use strict';
function pixelmatch(a, b, diff, width, height, opts) {
  const threshold = opts && typeof opts.threshold === 'number' ? opts.threshold : 0.1;
  let changed = 0;
  for (let i = 0; i < width * height; i += 1) {
    const at = i * 4;
    const delta = Math.max(Math.abs(a[at] - b[at]), Math.abs(a[at + 1] - b[at + 1]), Math.abs(a[at + 2] - b[at + 2])) / 255;
    if (delta > threshold) {
      changed += 1;
      if (diff) { diff[at] = 255; diff[at + 1] = 0; diff[at + 2] = 0; diff[at + 3] = 255; }
    }
  }
  return changed;
}
module.exports = pixelmatch;
module.exports.default = pixelmatch;
`
    : "'use strict';\nmodule.exports = { notAFunction: true };\n";
  fs.writeFileSync(path.join(pmDir, 'index.js'), pmCode);
  return rootDir;
}

function makeCandidateTexts({ deckDpr2Wrong = false } = {}) {
  const out = [];
  for (const scene of OFFICIAL_GOLDEN_SCENES) {
    for (const dpr of OFFICIAL_GOLDEN_DPRS) {
      const texts = GOLDEN_TEXTS[scene];
      out.push({
        scene,
        dpr,
        textContents: [
          { id: `${scene}:text:0`, text: texts[0] },
          { id: `${scene}:text:1`, text: deckDpr2Wrong && scene === 'deck' && dpr === 2 ? 'WRONG' : texts[1] },
        ],
      });
    }
  }
  return out;
}

function runOn(ctx, extra = {}) {
  return runOfficialGoldenMetrics({
    corpusDir: ctx.corpusDir,
    candidateTemplate: ctx.template,
    pixelmatch: pixelmatchStub,
    decodePng: decodePseudoPng,
    cwd: ctx.root,
    generatedAt: FIXED_GENERATED_AT,
    ...extra,
  });
}

// --------------------------------------------------------------- assertion helpers

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function assertDeepFrozen(value, label = 'result') {
  if (value === null || typeof value !== 'object') return;
  assert.ok(Object.isFrozen(value), `${label} must be frozen`);
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], `${label}.${key}`);
}

function expectRunError(fn, expectedCode, pattern = null) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected error with code ${expectedCode}`);
  assert.equal(caught.code, expectedCode, `code=${caught.code} message=${caught.message}`);
  if (pattern !== null) assert.match(caught.message, pattern);
  return caught;
}

function runCliSpawn(args, { cwd = AUDIT_ROOT } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
  });
}

function makeSink() {
  const sink = { text: '', write(chunk) { sink.text += chunk; return true; } };
  return sink;
}

function scenePairList() {
  return OFFICIAL_GOLDEN_SCENES.flatMap((scene) => OFFICIAL_GOLDEN_DPRS.map((dpr) => ({ scene, dpr })));
}

// --------------------------------------------------------------- 1. module contract

test('m379: module contract — LF only, no browser/network/static pngjs import, frozen official thresholds, no threshold override flags, default out under out/', () => {
  const source = fs.readFileSync(SRC_PATH, 'utf8');
  assert.ok(!source.includes('\r'), 'official-golden-metrics-run.mjs must be LF-only');
  // No static dependency on pngjs/pixelmatch/browser drivers (lazy createRequire only).
  assert.ok(!/\bfrom\s+['"](?:pngjs|pixelmatch|playwright|puppeteer)/.test(source), 'must not statically import pngjs/pixelmatch/playwright');
  assert.ok(!/\brequire\s*\(/.test(source), 'must use createRequire lazily, not bare require()');
  assert.ok(!/playwright|puppeteer/i.test(source), 'must not reference browser automation packages');
  assert.ok(!/\.launch\s*\(/.test(source), 'must never launch a browser');
  assert.ok(!/path\.join\([^)]*['"]\.team['"]|\.team[\\/]chrome\.lock|readdirSync\([^)]*slots/.test(source), 'must never touch .team locks/slots');
  assert.ok(!/http\.createServer|https?\.request|\bfetch\s*\(|net\.connect|dgram\./.test(source), 'must never hit the network');
  assert.ok(!/writeFileSync[^\n]*reports/.test(source), 'must not write into reports by default');
  // Frozen thresholds: runner must not define its own threshold values or override flags.
  assert.ok(!/--paint-max|--blob-max|--ink-max|--ink-mass-max|--threshold/i.test(source), 'no threshold override flag');
  assert.ok(!/paintMax\s*[:=]\s*0?\.\d/.test(source), 'paintMax comes from the M374 bridge, never re-declared');
  assert.ok(!/blobMax\s*[:=]\s*\d/.test(source), 'blobMax comes from the M374 bridge, never re-declared');
  assert.ok(!/inkMax\s*[:=]\s*0?\.\d/.test(source), 'inkMax comes from the M374 bridge, never re-declared');
  assert.ok(!/inkMassMax\s*[:=]\s*0?\.\d/.test(source), 'inkMassMax comes from the M374 bridge, never re-declared');
  // Exact M374 / M335 wiring.
  assert.match(source, /verifyOfficialGoldenCorpus\(/);
  assert.match(source, /buildGoldenEvidenceForAdapter\(/);
  assert.match(source, /computeOfficialGoldenVsChromeMetrics\(/);
  assert.match(source, /buildOfficialGoldenVsChromeArmFromResults\(/);
  assert.match(source, /return deepFreeze\(result\)/);
  assert.ok(!/analyze\b/.test(source));

  assert.equal(OFFICIAL_GOLDEN_METRICS_RUN_SCHEMA_VERSION, 'audit-m1-official-golden-metrics-run/1');
  assert.equal(OFFICIAL_GOLDEN_METRICS_RUN_KIND, 'audit-m1-official-golden-metrics-run');
  assert.match(USAGE, /--corpus <dir>/);
  assert.match(USAGE, /exit 0.*pass\/fail|退出码[\s\S]*0 = 指标计算完成/);
  assert.match(USAGE, /2 = fail-closed/);

  assert.equal(EXIT_SEMANTICS.computed, 0);
  assert.equal(EXIT_SEMANTICS.failClosed, 2);
  assert.ok(Object.isFrozen(EXIT_SEMANTICS));
  assert.match(EXIT_SEMANTICS.note, /exit 0 = metrics computed/);
  assert.match(EXIT_SEMANTICS.note, /pass\/fail lives in result\.pass/);
  assert.match(EXIT_SEMANTICS.note, /exit 2 = fail-closed/);
  assert.match(EXIT_SEMANTICS.note, /NO result JSON/);

  assert.equal(path.isAbsolute(DEFAULT_OUT_PATH), true);
  const relToAudit = path.relative(AUDIT_ROOT, DEFAULT_OUT_PATH);
  assert.ok(relToAudit.startsWith(`out${path.sep}`), `default out must live under audit/out, got ${DEFAULT_OUT_PATH}`);
  assert.ok(!relToAudit.split(/[\\/]+/).some((s) => s.toLowerCase() === 'reports'), 'default out must not be inside reports/');
  assert.ok(DEFAULT_OUT_PATH.endsWith('.json'));

  // Official thresholds remain identical to GOLDEN_THRESHOLDS and M1_EXACT hard gates.
  assert.deepEqual(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS, {
    paintMax: 0.005,
    blobMax: 16,
    inkMax: 0.5,
    inkMassMax: 0.15,
  });
  assert.equal(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.paintMax, GOLDEN_THRESHOLDS.paintMax);
  assert.equal(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.blobMax, GOLDEN_THRESHOLDS.blobMax);
  assert.equal(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.inkMax, GOLDEN_THRESHOLDS.inkMax);
  assert.equal(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.inkMassMax, GOLDEN_THRESHOLDS.inkMassMax);
  assert.equal(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.paintMax, M1_THRESHOLDS.vsChrome.paint);
  assert.equal(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.blobMax, M1_THRESHOLDS.vsChrome.blob);
  assert.equal(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.inkMax, M1_THRESHOLDS.vsChrome.ink);
  assert.equal(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.inkMassMax, M1_THRESHOLDS.vsChrome.inkMass);

  // --help returns 0 and prints usage to stdout (no stderr).
  const out = makeSink();
  const err = makeSink();
  assert.equal(runCli(['--help'], { stdout: out, stderr: err }), 0);
  assert.match(out.text, /usage: node tools\/m1\/official-golden-metrics-run\.mjs/);
  assert.equal(err.text, '');
  assert.equal(USAGE.length > 200, true);
});

// --------------------------------------------------------------- 2. arg parser

test('m379: parseOfficialGoldenMetricsRunArgs — defaults, full options and fail-closed validation', () => {
  const base = parseOfficialGoldenMetricsRunArgs(['--corpus', 'out/corpus']);
  assert.deepEqual(base, {
    corpusDir: 'out/corpus',
    candidateTemplate: null,
    candidatePairs: [],
    candidateTextPairs: [],
    outPath: DEFAULT_OUT_PATH,
    includeArm: false,
    generatedAt: null,
    modulesFrom: null,
    allowReportsWrite: false,
    help: false,
  });

  const full = parseOfficialGoldenMetricsRunArgs([
    '--corpus', 'out/corpus',
    '--candidate', 'battle@1=out/b1.png',
    '--candidate', 'deck@2=out/d2.png',
    '--candidate', 'out/{scene}/dpr{dpr}.png',
    '--candidate-text', 'battle@1=out/b1-text.json',
    '--out', 'out/result.json',
    '--arm',
    '--generated-at', FIXED_GENERATED_AT,
    '--modules-from', 'out/modules',
    '--allow-reports-write',
  ]);
  assert.equal(full.corpusDir, 'out/corpus');
  assert.deepEqual(full.candidatePairs, [
    { scene: 'battle', dpr: 1, path: 'out/b1.png' },
    { scene: 'deck', dpr: 2, path: 'out/d2.png' },
  ]);
  assert.equal(full.candidateTemplate, 'out/{scene}/dpr{dpr}.png');
  assert.deepEqual(full.candidateTextPairs, [{ scene: 'battle', dpr: 1, path: 'out/b1-text.json' }]);
  assert.equal(full.outPath, 'out/result.json');
  assert.equal(full.includeArm, true);
  assert.equal(full.generatedAt, FIXED_GENERATED_AT);
  assert.equal(full.modulesFrom, 'out/modules');
  assert.equal(full.allowReportsWrite, true);
  assert.equal(full.help, false);

  assert.equal(parseOfficialGoldenMetricsRunArgs(['--help']).help, true);
  assert.equal(parseOfficialGoldenMetricsRunArgs(['-h']).help, true);

  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--candidate', 'battle@1=a.png']), /missing --corpus/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus', 'c', '--candidate', 'battle@1=a.png', '--candidate', 'battle@1=b.png']), /duplicate --candidate pair battle@1/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus', 'c', '--candidate', 'a/{scene}.png', '--candidate', 'b/{scene}.png']), /template may be given at most once/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus', 'c', '--candidate', 'menu@1=a.png']), /unknown scene "menu"/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus', 'c', '--candidate', 'battle@3=a.png']), /unknown dpr "3"/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus', 'c', '--candidate-text', 'battle=x.png']), /--candidate-text requires scene@dpr=<path>/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus', 'c', '--candidate-text', 'battle@1']), /--candidate-text requires scene@dpr=<path>/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus', 'c', '--candidate-text', 'battle@1=a.json', '--candidate-text', 'battle@1=b.json']), /duplicate --candidate-text pair battle@1/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus', 'c', '--candidate-text', 'menu@1=a.json']), /unknown scene/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus']), /--corpus requires a value/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus', 'c', '--candidate']), /--candidate requires a value/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus', 'c', '--out']), /--out requires a value/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus', 'c', '--generated-at']), /--generated-at requires a value/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus', 'c', '--modules-from']), /--modules-from requires a value/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus', 'c', '--paint-max', '0.1']), /unknown argument --paint-max/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus', 'c', '--threshold', '0.5']), /unknown argument --threshold/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus', 'c', '--unknown']), /unknown argument --unknown/);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs('--corpus c'), TypeError);
  assert.throws(() => parseOfficialGoldenMetricsRunArgs(['--corpus', 42]), TypeError);
});

// --------------------------------------------------------------- 3. corpus loading

test('m379: synthetic M335 corpus fixture verifies and loads battle/deck x DPR1/2 evidence + golden bytes + corpusHash', (t) => {
  const root = withTempDir(t, 'm379-corpus-');
  const corpusDir = writeCorpus(root);
  const verify = verifyOfficialGoldenCorpus(corpusDir);
  assert.equal(verify.ok, true, JSON.stringify(verify.errors));
  assert.equal(verify.manifest.goldenKind, 'official-golden');
  assert.equal(verify.manifest.goldenProvenance, 'official-chrome');

  const loaded = loadVerifiedOfficialGoldenCorpus(corpusDir);
  assert.equal(loaded.dir, path.resolve(corpusDir));
  assert.equal(loaded.corpusHash, verify.corpusHash);
  assert.equal(loaded.corpusHash, verify.manifest.corpusHash);
  assert.match(loaded.corpusHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(loaded.sceneIds, ['battle', 'deck']);
  assert.deepEqual(loaded.manifest, verify.manifest);
  assert.deepEqual(loaded.environment, verify.environment);
  assert.deepEqual(loaded.entries.map((e) => `${e.scene}@${e.dpr}`), ['battle@1', 'battle@2', 'deck@1', 'deck@2']);
  for (const entry of loaded.entries) {
    assert.equal(entry.evidence.scene, entry.scene);
    assert.equal(entry.evidence.dpr, entry.dpr);
    assert.equal(entry.evidence.textNodes.length, 2);
    assert.equal(entry.evidence.counts.textRectsCount, 2);
    assert.equal(entry.evidence.counts.evaluatedInkMassBands, 2);
    assert.equal(entry.evidence.counts.clippedTextBoxes, 0);
    // Device-px textRects scale with DPR.
    assert.deepEqual(entry.evidence.textNodes[0].textRects[0], [24 * entry.dpr, 30 * entry.dpr, 60 * entry.dpr, 20 * entry.dpr]);
    const diskBytes = fs.readFileSync(path.join(corpusDir, entry.scene, `dpr${entry.dpr}`, 'golden.png'));
    assert.equal(entry.goldenBytes.equals(diskBytes), true);
    assert.equal(entry.goldenBytesLength, diskBytes.byteLength);
    assert.equal(entry.goldenSha256, sha256Hex(diskBytes));
  }
  // Loader malformed-argument and missing-dir fail closed.
  assert.throws(() => loadVerifiedOfficialGoldenCorpus(''), /corpusDir must be a non-empty string/);
  assert.throws(() => loadVerifiedOfficialGoldenCorpus(42), /corpusDir must be a non-empty string/);
  expectRunError(() => loadVerifiedOfficialGoldenCorpus(path.join(root, 'nope')), 'corpus-missing', /corpus directory not found/);
  const filePath = path.join(root, 'not-a-dir.txt');
  fs.writeFileSync(filePath, 'x');
  expectRunError(() => loadVerifiedOfficialGoldenCorpus(filePath), 'corpus-missing', /not a directory/);
  const emptyDir = path.join(root, 'empty-corpus');
  fs.mkdirSync(emptyDir);
  expectRunError(() => loadVerifiedOfficialGoldenCorpus(emptyDir), 'corpus-missing', /cannot read manifest\.json/);
});

// --------------------------------------------------------------- 4. normal run

test('m379: normal run — identical candidates -> zero metrics, measured counts, pass=true, official thresholds, deep-frozen result, M374 semantic equivalence', (t) => {
  const ctx = setupFixture(t);
  const verify = verifyOfficialGoldenCorpus(ctx.corpusDir);
  const result = runOn(ctx);

  assert.equal(result.schemaVersion, OFFICIAL_GOLDEN_METRICS_RUN_SCHEMA_VERSION);
  assert.equal(result.kind, OFFICIAL_GOLDEN_METRICS_RUN_KIND);
  assert.equal(result.generatedAt, FIXED_GENERATED_AT);
  assert.equal(result.goldenKind, 'official-golden');
  assert.equal(result.goldenProvenance, 'official-chrome');
  assert.equal(result.corpusHash, verify.corpusHash);
  assert.equal(result.goldenSource, verify.manifest.goldenSource);
  assert.equal(result.seed, OFFICIAL_GOLDEN_DEFAULT_SEED);
  assert.deepEqual(result.viewport, { width: VW, height: VH });
  assert.deepEqual(result.dprs, [1, 2]);
  assert.deepEqual(result.scenes, ['battle', 'deck']);
  assert.deepEqual(result.corpus, {
    dir: path.resolve(ctx.corpusDir),
    verifyOk: true,
    manifestSchemaVersion: 'audit-m1-official-golden-corpus/1',
    environmentFormalCheck: true,
    filesVerified: 10,
  });
  assert.equal(result.codec, null);
  assert.equal(result.arm, null);

  // Candidate inputs are recorded with resolved path + sha256 + bytes in canonical order.
  assert.deepEqual(result.candidateInputs.map((c) => `${c.scene}@${c.dpr}:${c.kind}`), [
    'battle@1:path', 'battle@2:path', 'deck@1:path', 'deck@2:path',
  ]);
  for (const info of result.candidateInputs) {
    const expectedPath = path.join(ctx.candDir, info.scene, `dpr${info.dpr}.png`);
    assert.equal(info.path, path.resolve(expectedPath));
    const bytes = fs.readFileSync(expectedPath);
    assert.equal(info.bytes, bytes.byteLength);
    assert.equal(info.sha256, sha256Hex(bytes));
    assert.equal(hasOwn(info, 'textContentsProvided'), false);
  }

  assert.equal(result.sceneResults.length, 4);
  assert.deepEqual(result.sceneResults.map((r) => `${r.scene}@${r.dpr}`), ['battle@1', 'battle@2', 'deck@1', 'deck@2']);
  for (const sceneResult of result.sceneResults) {
    assert.equal(sceneResult.schemaVersion, OFFICIAL_GOLDEN_METRICS_SCHEMA_VERSION);
    assert.deepEqual(sceneResult.metrics, {
      paint: 0,
      blob: 0,
      ink: 0,
      inkMass: 0,
      textRectsCount: 2,
      evaluatedInkMassBands: 2,
    });
    assert.equal(hasOwn(sceneResult.metrics, 'textMismatches'), false);
    assert.deepEqual(sceneResult.failingMetrics, []);
    assert.equal(sceneResult.pass, true);
    assert.equal(sceneResult.details.textCompared, false);
    assert.equal(sceneResult.details.clippedTextBoxCount, 0);
  }
  assert.deepEqual(result.perDpr, {
    1: { paint: 0, blob: 0, ink: 0, inkMass: 0, textRectsCount: 4, evaluatedInkMassBands: 4 },
    2: { paint: 0, blob: 0, ink: 0, inkMass: 0, textRectsCount: 4, evaluatedInkMassBands: 4 },
  });
  assert.deepEqual(result.thresholds, { paintMax: 0.005, blobMax: 16, inkMax: 0.5, inkMassMax: 0.15 });
  assert.deepEqual(result.verdicts, {
    1: { pass: true, failingMetrics: [] },
    2: { pass: true, failingMetrics: [] },
  });
  assert.deepEqual(result.failingDprs, []);
  assert.equal(result.pass, true);
  assert.deepEqual(result.exitSemantics, {
    computed: 0,
    failClosed: 2,
    note: EXIT_SEMANTICS.note,
  });
  assert.match(result.disclosure.runner, /M379 official golden metrics runner/);
  assert.match(result.disclosure.candidate, /never resizes, aligns, clamps or fabricates/);
  assert.equal(result.disclosure.exitCode, EXIT_SEMANTICS.note);
  assert.match(result.disclosure.noThresholdOverride, /no threshold override flag/);
  assert.equal(result.disclosure.goldenKind, 'official-golden');
  assert.equal(result.disclosure.goldenProvenance, 'official-chrome');

  // Deep-frozen independent copy; repeated calls deterministic; inputs untouched.
  assertDeepFrozen(result);
  assert.throws(() => { result.pass = false; }, TypeError);
  assert.throws(() => { result.perDpr[1].paint = 1; }, TypeError);
  const again = runOn(ctx);
  assert.deepEqual(again, result);
  for (const info of result.candidateInputs) {
    assert.equal(sha256Hex(fs.readFileSync(info.path)), info.sha256, 'candidate file must not be mutated');
  }
  for (const scene of OFFICIAL_GOLDEN_SCENES) {
    for (const dpr of OFFICIAL_GOLDEN_DPRS) {
      const goldenPath = path.join(ctx.corpusDir, scene, `dpr${dpr}`, 'golden.png');
      assert.equal(verifyOfficialGoldenCorpus(ctx.corpusDir).ok, true);
      assert.equal(sha256Hex(fs.readFileSync(goldenPath)), verify.hashes.files[`${scene}/dpr${dpr}/golden.png`].sha256);
    }
  }

  // Semantic equivalence: direct M374 bridge call on the same entries yields identical sceneResults/perDpr/verdicts/pass.
  const entries = [];
  for (const pair of scenePairList()) {
    const evidence = buildGoldenEvidenceForAdapter(makeSceneMetadata(pair.scene, pair.dpr));
    const goldenBytes = fs.readFileSync(path.join(ctx.corpusDir, pair.scene, `dpr${pair.dpr}`, 'golden.png'));
    const candidateBytes = fs.readFileSync(path.join(ctx.candDir, pair.scene, `dpr${pair.dpr}.png`));
    entries.push({ evidence, goldenImage: goldenBytes, candidateImage: candidateBytes });
  }
  const bridge = computeOfficialGoldenVsChromeMetrics({ entries, pixelmatch: pixelmatchStub, decodePng: decodePseudoPng });
  assert.deepEqual(result.sceneResults, JSON.parse(JSON.stringify(bridge.results)));
  assert.deepEqual(result.perDpr, JSON.parse(JSON.stringify(bridge.perDpr)));
  assert.deepEqual(result.verdicts, JSON.parse(JSON.stringify(bridge.verdicts)));
  assert.equal(result.pass, bridge.pass);
  assert.deepEqual(result.thresholds, JSON.parse(JSON.stringify(bridge.thresholds)));
});

// --------------------------------------------------------------- 5. --arm end-to-end

test('m379: --arm end-to-end — arm equals M374 buildOfficialGoldenVsChromeArmFromResults / M335 buildOfficialGoldenVsChromeArm and is accepted by M255 normalizeVisualEvidence', (t) => {
  const ctx = setupFixture(t);
  const result = runOn(ctx, { includeArm: true });
  const verify = verifyOfficialGoldenCorpus(ctx.corpusDir);
  assert.equal(result.pass, true);
  assert.ok(result.arm);
  assertDeepFrozen(result.arm, 'arm');

  const directViaM374 = buildOfficialGoldenVsChromeArmFromResults({
    manifest: verify.manifest,
    environment: verify.environment,
    results: result.sceneResults,
  });
  const directViaM335 = buildOfficialGoldenVsChromeArm({
    manifest: verify.manifest,
    environment: verify.environment,
    perDprMetrics: result.perDpr,
  });
  assert.deepEqual(result.arm, JSON.parse(JSON.stringify(directViaM374)));
  assert.deepEqual(result.arm, JSON.parse(JSON.stringify(directViaM335)));

  assert.equal(result.arm.goldenKind, 'official-golden');
  assert.equal(result.arm.goldenProvenance, 'official-chrome');
  assert.equal(result.arm.goldenSource, verify.manifest.goldenSource);
  assert.equal(result.arm.goldenCorpusHash, result.corpusHash);
  assert.deepEqual(result.arm.goldenEnvironment, verify.environment);
  assert.deepEqual(result.arm.perDpr, result.perDpr);

  // M255 adapter accepts the emitted official-golden arm and reports the frozen thresholds.
  const input = makeVisualEvidenceInput();
  input.vsChrome = result.arm;
  const normalized = normalizeVisualEvidence(input);
  assert.equal(normalized.ok, true, JSON.stringify(normalized.errors));
  assert.deepEqual(normalized.measurements.vsChrome, { paint: 0, blob: 0, inkMass: 0, ink: 0 });
  assert.equal(normalized.measurements.disclosure.golden.provenance, 'official-chrome');
  assert.equal(normalized.measurements.disclosure.golden.goldenKind, 'official-golden');
  assert.equal(normalized.verdicts.vsChrome.pass, true);
  assert.deepEqual(normalized.verdicts.vsChrome.thresholds, { paint: 0.005, blob: 16, ink: 0.5, inkMass: 0.15 });

  // Over-gate arm flows verbatim (never clamped) into the emitted result + arm.
  const overCtx = setupFixture(t, { variants: { 'battle@1': 1 } });
  const over = runOn(overCtx, { includeArm: true });
  assert.equal(over.pass, false);
  assert.equal(over.arm.perDpr[1].blob, 64);
  assert.equal(over.arm.perDpr[1].paint, over.perDpr[1].paint);
  assert.deepEqual(over.arm.perDpr[2], over.perDpr[2]);
  const overInput = makeVisualEvidenceInput();
  overInput.vsChrome = over.arm;
  const overNorm = normalizeVisualEvidence(overInput);
  assert.equal(overNorm.ok, true, JSON.stringify(overNorm.errors));
  assert.equal(overNorm.verdicts.vsChrome.pass, false);
  assert.deepEqual(overNorm.verdicts.vsChrome.failingMetrics, ['blob']);
  assert.equal(overNorm.measurements.vsChrome.blob, 64);
});

// --------------------------------------------------------------- 6. over-gate metrics + aggregation

test('m379: over-gate candidates still compute verbatim (pass=false) — blob/paint/ink/inkMass verdicts and worst-case per-DPR aggregation', (t) => {
  const dpr1Area = VW * VH;
  const dpr2Area = VW * 2 * VH * 2;

  // 8x8 spot on battle@1 -> blob fails, paint/ink/inkMass clean, DPR2 clean.
  {
    const ctx = setupFixture(t, { variants: { 'battle@1': 1 } });
    const result = runOn(ctx);
    assert.equal(result.pass, false);
    assert.deepEqual(result.failingDprs, [1]);
    assert.deepEqual(result.verdicts[1], { pass: false, failingMetrics: ['blob'] });
    assert.deepEqual(result.verdicts[2], { pass: true, failingMetrics: [] });
    assert.deepEqual(result.sceneResults[0].failingMetrics, ['blob']);
    assert.equal(result.sceneResults[0].metrics.blob, 64);
    assert.ok(Math.abs(result.sceneResults[0].metrics.paint - 64 / dpr1Area) < 1e-12);
    assert.ok(result.sceneResults[0].metrics.ink < 1e-9, `clean ink must be ~0, got ${result.sceneResults[0].metrics.ink}`);
    assert.ok(result.sceneResults[0].metrics.inkMass < 1e-9, `clean inkMass must be ~0, got ${result.sceneResults[0].metrics.inkMass}`);
    assert.equal(result.sceneResults[0].metrics.textRectsCount, 2);
    assert.equal(result.sceneResults[0].metrics.evaluatedInkMassBands, 2);
    assert.equal(result.sceneResults[1].pass, true);
    assert.equal(result.sceneResults[2].pass, true);
    assert.equal(result.sceneResults[3].pass, true);
    assert.equal(result.perDpr[1].blob, 64);
    assert.ok(Math.abs(result.perDpr[1].paint - 64 / dpr1Area) < 1e-12);
    assert.deepEqual(result.perDpr[2], { paint: 0, blob: 0, ink: 0, inkMass: 0, textRectsCount: 4, evaluatedInkMassBands: 4 });

    // Direct M374 recomputation of the failing scene matches verbatim.
    const evidence = buildGoldenEvidenceForAdapter(makeSceneMetadata('battle', 1));
    const goldenBytes = fs.readFileSync(path.join(ctx.corpusDir, 'battle', 'dpr1', 'golden.png'));
    const candidateBytes = fs.readFileSync(path.join(ctx.candDir, 'battle', 'dpr1.png'));
    const direct = computeOfficialGoldenSceneVsChromeMetrics({
      evidence,
      goldenImage: goldenBytes,
      candidateImage: candidateBytes,
      pixelmatch: pixelmatchStub,
      decodePng: decodePseudoPng,
    });
    assert.deepEqual(result.sceneResults[0], JSON.parse(JSON.stringify(direct)));
  }

  // 60x60 block on battle@1 -> paint + blob fail (DPR1 3600/329160 > 0.005).
  {
    const ctx = setupFixture(t, { variants: { 'battle@1': 2 } });
    const result = runOn(ctx);
    assert.equal(result.pass, false);
    assert.deepEqual(result.verdicts[1], { pass: false, failingMetrics: ['paint', 'blob'] });
    assert.deepEqual(result.sceneResults[0].failingMetrics, ['paint', 'blob']);
    assert.equal(result.sceneResults[0].metrics.blob, 3600);
    assert.ok(Math.abs(result.sceneResults[0].metrics.paint - 3600 / dpr1Area) < 1e-12);
    assert.ok(result.sceneResults[0].metrics.paint > OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.paintMax);
    assert.equal(result.perDpr[1].blob, 3600);
    assert.equal(result.verdicts[2].pass, true);
  }

  // Dimmer glyphs on battle@2 -> inkMass fails, paint/blob/ink clean.
  {
    const ctx = setupFixture(t, { variants: { 'battle@2': 3 } });
    const result = runOn(ctx);
    assert.equal(result.pass, false);
    assert.deepEqual(result.failingDprs, [2]);
    assert.deepEqual(result.verdicts[2], { pass: false, failingMetrics: ['inkMass'] });
    const scene = result.sceneResults[1];
    assert.equal(scene.scene, 'battle');
    assert.equal(scene.dpr, 2);
    assert.deepEqual(scene.failingMetrics, ['inkMass']);
    assert.equal(scene.metrics.paint, 0);
    assert.equal(scene.metrics.blob, 0);
    assert.ok(scene.metrics.ink < 1e-9, `dimmer glyphs keep the same profile geometry; ink should be ~0, got ${scene.metrics.ink}`);
    assert.ok(scene.metrics.inkMass > OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.inkMassMax);
    assert.ok(scene.metrics.inkMass < 0.6, `dimmer ratio delta should be ~0.55, got ${scene.metrics.inkMass}`);
    assert.equal(result.verdicts[1].pass, true);
  }

  // Shifted glyphs on battle@1 -> ink fails (shift 4px > inkMax 0.5), paint/blob/inkMass clean.
  {
    const ctx = setupFixture(t, { variants: { 'battle@1': 4 } });
    const result = runOn(ctx);
    assert.equal(result.pass, false);
    assert.deepEqual(result.verdicts[1], { pass: false, failingMetrics: ['ink'] });
    const scene = result.sceneResults[0];
    assert.ok(Math.abs(scene.metrics.ink - 4) < 1e-9, `shift 4px ink should be ~4, got ${scene.metrics.ink}`);
    assert.ok(scene.metrics.ink > OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.inkMax);
    assert.equal(scene.metrics.paint, 0);
    assert.equal(scene.metrics.blob, 0);
    assert.ok(scene.metrics.inkMass <= OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.inkMassMax, `inkMass=${scene.metrics.inkMass}`);
    assert.equal(result.verdicts[2].pass, true);
  }

  // Worst-case across scenes (never averaged): battle@1 spot-8 (64) + deck@1 block-60 (3600) -> perDpr[1] = 3600/3600.
  {
    const ctx = setupFixture(t, { variants: { 'battle@1': 1, 'deck@1': 2 } });
    const result = runOn(ctx);
    assert.equal(result.pass, false);
    assert.deepEqual(result.failingDprs, [1]);
    assert.equal(result.sceneResults[0].metrics.blob, 64);
    assert.equal(result.sceneResults[2].metrics.blob, 3600);
    assert.equal(result.perDpr[1].blob, 3600, 'aggregation must be worst-case max, not average');
    assert.ok(Math.abs(result.perDpr[1].paint - 3600 / dpr1Area) < 1e-12);
    assert.deepEqual(result.verdicts[1], { pass: false, failingMetrics: ['paint', 'blob'] });
    assert.equal(result.perDpr[2].blob, 0);
    assert.equal(result.sceneResults[1].pass, true);
    assert.equal(result.sceneResults[3].pass, true);
  }

  // DPR2 over-gate densities remain identical to DPR1 (CSS-scaled spot/block).
  {
    const ctx = setupFixture(t, { variants: { 'deck@2': 2 } });
    const result = runOn(ctx);
    assert.equal(result.pass, false);
    assert.deepEqual(result.failingDprs, [2]);
    assert.equal(result.sceneResults[3].metrics.blob, 14400);
    assert.ok(Math.abs(result.sceneResults[3].metrics.paint - 3600 / dpr1Area) < 1e-12);
    assert.ok(Math.abs(result.sceneResults[3].metrics.paint - 14400 / dpr2Area) < 1e-12);
    assert.deepEqual(result.verdicts[2], { pass: false, failingMetrics: ['paint', 'blob'] });
  }
});

// --------------------------------------------------------------- 7. candidate specs + text tables

test('m379: candidate specs — explicit scene@dpr overrides template, injected RGBA/PNG bytes, placeholder-less template, candidate text tables', (t) => {
  // Explicit battle@1 spot overrides the identical template for all other pairs.
  {
    const ctx = setupFixture(t);
    const spotFile = writeCandidateFile(path.join(ctx.root, 'override-battle-dpr1.png'), { dpr: 1, variant: 1 });
    const result = runOn(ctx, { candidates: [{ scene: 'battle', dpr: 1, path: spotFile }] });
    assert.deepEqual(result.sceneResults.map((r) => r.pass), [false, true, true, true]);
    assert.equal(result.sceneResults[0].metrics.blob, 64);
    assert.equal(result.candidateInputs[0].path, path.resolve(spotFile));
    assert.equal(result.candidateInputs[0].sha256, sha256Hex(fs.readFileSync(spotFile)));
    assert.equal(result.candidateInputs[1].path, path.resolve(ctx.candDir, 'battle', 'dpr2.png'));
    assert.equal(result.candidateInputs[2].path, path.resolve(ctx.candDir, 'deck', 'dpr1.png'));
    assert.equal(result.candidateInputs[3].path, path.resolve(ctx.candDir, 'deck', 'dpr2.png'));
  }

  // Injected RGBA object for deck@2 (no decodePng needed for the candidate; golden still decoded).
  {
    const ctx = setupFixture(t);
    const injected = { width: VW * 2, height: VH * 2, data: drawPixels(VW * 2, VH * 2, 1) };
    const before = sidHash(injected.data);
    const result = runOn(ctx, { candidates: [{ scene: 'deck', dpr: 2, image: injected }] });
    assert.equal(sidHash(injected.data), before, 'injected RGBA data must not be mutated');
    assert.equal(result.candidateInputs[3].kind, 'rgba');
    assert.equal(result.candidateInputs[3].width, VW * 2);
    assert.equal(result.candidateInputs[3].height, VH * 2);
    assert.equal(hasOwn(result.candidateInputs[3], 'sha256'), false);
    assert.deepEqual(result.sceneResults[3].failingMetrics, ['blob']);
    assert.equal(result.sceneResults[3].metrics.blob, 256);
    assert.equal(result.sceneResults[2].pass, true);
    assert.deepEqual(result.failingDprs, [2]);
  }

  // Injected PNG bytes for battle@1 are decoded through the injected decodePng.
  {
    const ctx = setupFixture(t);
    const bytes = makePseudoPng(VW, VH, 1);
    const result = runOn(ctx, { candidates: [{ scene: 'battle', dpr: 1, image: bytes }] });
    assert.equal(result.candidateInputs[0].kind, 'png-bytes');
    assert.equal(result.candidateInputs[0].bytes, bytes.byteLength);
    assert.equal(result.candidateInputs[0].sha256, sha256Hex(bytes));
    assert.equal(result.sceneResults[0].metrics.blob, 64);
  }

  // Placeholder-less template applies the same file to every pair -> DPR2 dimension mismatch fails closed.
  {
    const ctx = setupFixture(t);
    const sameFile = path.join(ctx.candDir, 'battle', 'dpr1.png');
    expectRunError(() => runOn(ctx, { candidateTemplate: sameFile }), 'dimension-mismatch', /dimension mismatch/);
  }

  // Candidate text tables: matching all pairs -> textMismatches=0, textCompared=true.
  {
    const ctx = setupFixture(t);
    const result = runOn(ctx, { candidateTexts: makeCandidateTexts() });
    assert.equal(result.pass, true);
    assert.equal(result.perDpr[1].textMismatches, 0);
    assert.equal(result.perDpr[2].textMismatches, 0);
    for (const sceneResult of result.sceneResults) {
      assert.equal(sceneResult.metrics.textMismatches, 0);
      assert.equal(sceneResult.details.textCompared, true);
      assert.equal(sceneResult.details.text.compared, 2);
      assert.equal(sceneResult.details.text.pass, true);
      assert.deepEqual(sceneResult.details.text.extraCandidateIds, []);
    }
    assert.equal(result.candidateInputs.every((c) => c.textContentsProvided === true), true);
  }

  // Mismatching text on deck@2 + extra candidate id -> text verdict fails at DPR2 only.
  {
    const ctx = setupFixture(t);
    const texts = makeCandidateTexts({ deckDpr2Wrong: true });
    const deck2 = texts.find((e) => e.scene === 'deck' && e.dpr === 2);
    deck2.textContents.push({ id: 'deck:extra:0', text: 'extra' });
    const result = runOn(ctx, { candidateTexts: texts });
    assert.equal(result.pass, false);
    assert.deepEqual(result.failingDprs, [2]);
    assert.deepEqual(result.verdicts[2], { pass: false, failingMetrics: ['text'] });
    assert.equal(result.sceneResults[3].metrics.textMismatches, 1);
    assert.equal(result.sceneResults[3].details.text.mismatches[0].id, 'deck:text:1');
    assert.deepEqual(result.sceneResults[3].details.text.extraCandidateIds, ['deck:extra:0']);
    assert.equal(result.perDpr[2].textMismatches, 1);
    assert.equal(result.perDpr[1].textMismatches, 0);
    assert.deepEqual(result.sceneResults[2].failingMetrics, []);
  }

  // Object-map candidate text form works too.
  {
    const ctx = setupFixture(t);
    const texts = scenePairList().map((pair) => ({
      scene: pair.scene,
      dpr: pair.dpr,
      textContents: { [`${pair.scene}:text:0`]: GOLDEN_TEXTS[pair.scene][0], [`${pair.scene}:text:1`]: GOLDEN_TEXTS[pair.scene][1] },
    }));
    const result = runOn(ctx, { candidateTexts: texts });
    assert.equal(result.pass, true);
    assert.equal(result.perDpr[1].textMismatches, 0);
    assert.equal(result.perDpr[2].textMismatches, 0);
  }

  // Mixed textMismatches presence within a DPR fails closed (M374 invariant).
  {
    const ctx = setupFixture(t);
    expectRunError(
      () => runOn(ctx, { candidateTexts: [{ scene: 'battle', dpr: 1, textContents: makeCandidateTexts()[0].textContents }] }),
      'metrics-failed',
      /mixed textMismatches presence at DPR=1/,
    );
  }

  // A candidate entry may carry inline textContents (CLI path) instead of candidateTexts.
  {
    const ctx = setupFixture(t);
    const candidates = scenePairList().map((pair, i) => ({
      scene: pair.scene,
      dpr: pair.dpr,
      path: path.join(ctx.candDir, pair.scene, `dpr${pair.dpr}.png`),
      textContents: makeCandidateTexts()[i].textContents,
    }));
    const result = runOn(ctx, { candidates });
    assert.equal(result.pass, true);
    assert.equal(result.perDpr[1].textMismatches, 0);
  }

  // candidateTexts validation.
  expectRunError(
    () => runOn(setupFixture(t), { candidateTexts: [{ scene: 'menu', dpr: 1, textContents: [] }] }),
    'candidate-invalid',
    /unknown scene/,
  );
  expectRunError(
    () => runOn(setupFixture(t), { candidateTexts: [{ scene: 'battle', dpr: 1 }] }),
    'candidate-invalid',
    /textContents is required/,
  );
  expectRunError(
    () => runOn(setupFixture(t), {
      candidateTexts: [
        { scene: 'battle', dpr: 1, textContents: [] },
        { scene: 'battle', dpr: 1, textContents: [] },
      ],
    }),
    'candidate-invalid',
    /duplicate textContents for battle@1/,
  );
});

function sidHash(data) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < data.length; i += 1) {
    h ^= data[i];
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16);
}

// --------------------------------------------------------------- 8. candidate validation

test('m379: candidate validation fail-closed — missing/duplicate/unknown/both/neither/bad path/images and malformed options', (t) => {
  const ctx = setupFixture(t);
  // No candidates at all.
  expectRunError(() => runOn(ctx, { candidateTemplate: null }), 'candidate-missing', /no candidate screenshot for battle@1, battle@2, deck@1, deck@2/);
  // One pair missing when explicit pairs cover the rest.
  const threePairs = scenePairList().slice(0, 3).map((p) => ({
    scene: p.scene,
    dpr: p.dpr,
    path: path.join(ctx.candDir, p.scene, `dpr${p.dpr}.png`),
  }));
  expectRunError(() => runOn(ctx, { candidateTemplate: null, candidates: threePairs }), 'candidate-missing', /no candidate screenshot for deck@2/);
  // Duplicate pair.
  expectRunError(() => runOn(ctx, {
    candidates: [
      { scene: 'battle', dpr: 1, path: threePairs[0].path },
      { scene: 'battle', dpr: 1, path: threePairs[0].path },
    ],
  }), 'candidate-invalid', /duplicate candidate for battle@1/);
  // Unknown scene / dpr / wrong types.
  expectRunError(() => runOn(ctx, { candidates: [{ scene: 'menu', dpr: 1, path: threePairs[0].path }] }), 'candidate-invalid', /unknown scene "menu"/);
  expectRunError(() => runOn(ctx, { candidates: [{ scene: 'battle', dpr: 3, path: threePairs[0].path }] }), 'candidate-invalid', /unknown dpr 3/);
  expectRunError(() => runOn(ctx, { candidates: [{ scene: 'battle', dpr: '1', path: threePairs[0].path }] }), 'candidate-invalid', /unknown dpr "1"/);
  expectRunError(() => runOn(ctx, { candidates: [null] }), 'candidate-invalid', /must be a plain object/);
  // Both path and image / neither / bad path / bad image.
  expectRunError(() => runOn(ctx, {
    candidates: [{ scene: 'battle', dpr: 1, path: threePairs[0].path, image: { width: 1, height: 1, data: new Uint8ClampedArray(4) } }],
  }), 'candidate-invalid', /exactly one of path or image/);
  expectRunError(() => runOn(ctx, { candidates: [{ scene: 'battle', dpr: 1 }] }), 'candidate-invalid', /exactly one of path or image/);
  expectRunError(() => runOn(ctx, { candidates: [{ scene: 'battle', dpr: 1, path: '' }] }), 'candidate-invalid', /path must be a non-empty string/);
  expectRunError(() => runOn(ctx, { candidates: [{ scene: 'battle', dpr: 1, path: 42 }] }), 'candidate-invalid', /path must be a non-empty string/);
  expectRunError(() => runOn(ctx, { candidates: [{ scene: 'battle', dpr: 1, image: 42 }] }), 'candidate-invalid', /image must be an RGBA object/);
  expectRunError(() => runOn(ctx, { candidates: [{ scene: 'battle', dpr: 1, path: path.join(ctx.root, 'missing.png') }] }), 'candidate-missing', /cannot read candidate screenshot for battle@1/);
  // Candidate path resolved relative to cwd.
  const relResult = runOn(ctx, { candidates: [{ scene: 'battle', dpr: 1, path: path.relative(ctx.root, threePairs[0].path) }] });
  assert.equal(relResult.candidateInputs[0].path, path.resolve(ctx.root, path.relative(ctx.root, threePairs[0].path)));

  // Options validation.
  assert.throws(() => runOfficialGoldenMetrics(), TypeError);
  assert.throws(() => runOfficialGoldenMetrics(null), TypeError);
  assert.throws(() => runOfficialGoldenMetrics([]), TypeError);
  assert.throws(() => runOfficialGoldenMetrics({ pixelmatch: pixelmatchStub }), /options\.corpusDir must be a non-empty string/);
  assert.throws(() => runOfficialGoldenMetrics({ corpusDir: ctx.corpusDir }), /options\.pixelmatch must be an injected pixelmatch function/);
  assert.throws(() => runOfficialGoldenMetrics({ corpusDir: ctx.corpusDir, pixelmatch: 'nope' }), /options\.pixelmatch must be an injected pixelmatch function/);
  assert.throws(() => runOfficialGoldenMetrics({ corpusDir: ctx.corpusDir, pixelmatch: pixelmatchStub, decodePng: 5 }), /options\.decodePng must be a function/);
  assert.throws(() => runOfficialGoldenMetrics({ corpusDir: ctx.corpusDir, pixelmatch: pixelmatchStub, includeArm: 'yes' }), /options\.includeArm must be a boolean/);
  assert.throws(() => runOfficialGoldenMetrics({ corpusDir: ctx.corpusDir, pixelmatch: pixelmatchStub, generatedAt: 5 }), /options\.generatedAt must be a non-empty string or null/);
  assert.throws(() => runOfficialGoldenMetrics({ corpusDir: ctx.corpusDir, pixelmatch: pixelmatchStub, candidates: {} }), /options\.candidates must be an array/);
  assert.throws(() => runOfficialGoldenMetrics({ corpusDir: ctx.corpusDir, pixelmatch: pixelmatchStub, candidateTemplate: '' }), /options\.candidateTemplate must be a non-empty string/);
  assert.throws(() => runOfficialGoldenMetrics({ corpusDir: ctx.corpusDir, pixelmatch: pixelmatchStub, candidateTexts: {} }), /options\.candidateTexts must be an array/);
  assert.throws(() => runOfficialGoldenMetrics({ corpusDir: ctx.corpusDir, pixelmatch: pixelmatchStub, cwd: '' }), /options\.cwd must be a non-empty string/);
  assert.throws(() => runOfficialGoldenMetrics({ corpusDir: ctx.corpusDir, pixelmatch: pixelmatchStub, codecInfo: 'x' }), /options\.codecInfo must be a plain object or null/);
});

// --------------------------------------------------------------- 9. corpus fail-closed

test('m379: corpus fail-closed — missing corpusHash, tampered hash/metadata, non official-golden manifest all throw coded errors', (t) => {
  const root = withTempDir(t, 'm379-corpus-bad-');
  const baseCorpus = path.join(root, 'base');
  writeCorpus(baseCorpus);
  const copyCorpus = (name) => {
    const dst = path.join(root, name);
    fs.cpSync(baseCorpus, dst, { recursive: true });
    return dst;
  };
  const editManifest = (dir, mutate) => {
    const manifestPath = path.join(dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    mutate(manifest);
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  };

  // Missing corpusHash (field removed / empty / non-hex / non-string) -> dedicated code.
  for (const [label, mutate] of [
    ['removed', (m) => { delete m.corpusHash; }],
    ['empty', (m) => { m.corpusHash = ''; }],
    ['non-hex', (m) => { m.corpusHash = 'zz'.repeat(32); }],
    ['number', (m) => { m.corpusHash = 123; }],
    ['short', (m) => { m.corpusHash = 'abcd'; }],
  ]) {
    const dir = copyCorpus(`corpus-nohash-${label}`);
    editManifest(dir, mutate);
    const err = expectRunError(() => loadVerifiedOfficialGoldenCorpus(dir), 'corpus-hash-missing', /corpusHash/);
    assert.match(err.message, /64-hex sha256/);
  }

  // Tampered golden PNG bytes -> verify hash-mismatch.
  {
    const dir = copyCorpus('corpus-tampered');
    const goldenPath = path.join(dir, 'deck', 'dpr2', 'golden.png');
    fs.writeFileSync(goldenPath, Buffer.concat([fs.readFileSync(goldenPath), Buffer.from([7])]));
    const err = expectRunError(() => loadVerifiedOfficialGoldenCorpus(dir), 'corpus-invalid', /verification failed/);
    assert.ok(Array.isArray(err.details));
    assert.ok(err.details.some((e) => e.code === 'hash-mismatch' && e.path === 'deck/dpr2/golden.png'), JSON.stringify(err.details));
  }

  // Deleted metadata file -> verify missing-file.
  {
    const dir = copyCorpus('corpus-missing-meta');
    fs.rmSync(path.join(dir, 'battle', 'dpr1', 'metadata.json'));
    const err = expectRunError(() => loadVerifiedOfficialGoldenCorpus(dir), 'corpus-invalid');
    assert.ok(err.details.some((e) => e.code === 'missing-file'), JSON.stringify(err.details));
  }

  // Deleted golden screenshot -> verify missing-file.
  {
    const dir = copyCorpus('corpus-missing-png');
    fs.rmSync(path.join(dir, 'battle', 'dpr2', 'golden.png'));
    const err = expectRunError(() => loadVerifiedOfficialGoldenCorpus(dir), 'corpus-invalid');
    assert.ok(err.details.some((e) => e.code === 'missing-file'), JSON.stringify(err.details));
  }

  // Manifest not claiming official-golden -> golden-kind-invalid.
  {
    const dir = copyCorpus('corpus-dom-mirror');
    editManifest(dir, (m) => { m.goldenKind = 'dom-mirror'; });
    const err = expectRunError(() => loadVerifiedOfficialGoldenCorpus(dir), 'corpus-invalid');
    assert.ok(err.details.some((e) => e.code === 'golden-kind-invalid'), JSON.stringify(err.details));
  }

  // Manifest wrong provenance -> golden-provenance-invalid.
  {
    const dir = copyCorpus('corpus-typora-prov');
    editManifest(dir, (m) => { m.goldenProvenance = 'typora'; });
    const err = expectRunError(() => loadVerifiedOfficialGoldenCorpus(dir), 'corpus-invalid');
    assert.ok(err.details.some((e) => e.code === 'golden-provenance-invalid'), JSON.stringify(err.details));
  }

  // Corrupted PNG IHDR (CRC flip) at metadata path: rewrite hashes + corpusHash
  // consistently so verifyOfficialGoldenCorpus reaches PNG IHDR validation and
  // fails png-invalid (not just hash drift).
  {
    const dir = copyCorpus('corpus-bad-png-header');
    const goldenPath = path.join(dir, 'deck', 'dpr1', 'golden.png');
    const buf = Buffer.from(fs.readFileSync(goldenPath));
    buf[29] ^= 0xff; // flip IHDR CRC -> computePngDimensions rejects
    fs.writeFileSync(goldenPath, buf);
    const hashesPath = path.join(dir, 'hashes.json');
    const hashes = JSON.parse(fs.readFileSync(hashesPath, 'utf8'));
    hashes.files['deck/dpr1/golden.png'] = { sha256: sha256Hex(buf), bytes: buf.byteLength };
    hashes.corpusHash = computeCorpusHashFromFiles(hashes.files);
    fs.writeFileSync(hashesPath, `${JSON.stringify(hashes, null, 2)}\n`, 'utf8');
    editManifest(dir, (m) => {
      const entry = m.files.find((f) => f.path === 'deck/dpr1/golden.png');
      entry.sha256 = sha256Hex(buf);
      entry.bytes = buf.byteLength;
      m.corpusHash = hashes.corpusHash;
    });
    const err = expectRunError(() => loadVerifiedOfficialGoldenCorpus(dir), 'corpus-invalid');
    assert.ok(err.details.some((e) => e.code === 'png-invalid' && e.path === 'deck/dpr1/golden.png'), JSON.stringify(err.details));
  }
});

// --------------------------------------------------------------- 10. metrics fail-closed

test('m379: metrics fail-closed — dimension mismatch (candidate/golden), decode failure, bad decoder output, throwing pixelmatch, unmeasured inkMass', (t) => {
  const ctx = setupFixture(t);
  const baseEvidence = buildGoldenEvidenceForAdapter(makeSceneMetadata('battle', 1));
  const goldenBytes = fs.readFileSync(path.join(ctx.corpusDir, 'battle', 'dpr1', 'golden.png'));

  // Candidate RGBA dimensions wrong for DPR1.
  {
    const wrong = { width: VW + 1, height: VH, data: new Uint8ClampedArray((VW + 1) * VH * 4) };
    const err = expectRunError(() => runOn(ctx, { candidates: [{ scene: 'battle', dpr: 1, image: wrong }] }), 'dimension-mismatch', /dimension mismatch/);
    assert.match(err.message, /candidate/);
  }

  // Candidate file with dimension mismatch at DPR2 (780x1688 expected, file 779x1688).
  {
    const badSize = writeCandidateFile(path.join(ctx.root, 'wrong-size.png'), { width: VW * 2 - 1, height: VH * 2, variant: 0 });
    const err = expectRunError(() => runOn(ctx, { candidates: [{ scene: 'deck', dpr: 2, path: badSize }] }), 'dimension-mismatch', /dimension mismatch/);
    assert.match(err.message, /deck/);
  }

  // Golden image decoded to wrong dimensions -> dimension mismatch.
  {
    const wrongGoldenDecoder = (bytes) => ({ width: VW - 1, height: VH, data: new Uint8ClampedArray((VW - 1) * VH * 4) });
    const err = expectRunError(() => runOn(ctx, { decodePng: wrongGoldenDecoder }), 'dimension-mismatch', /dimension mismatch/);
    assert.match(err.message, /golden/);
  }

  // Golden image decoded with missing data -> bridge TypeError -> metrics-failed.
  {
    expectRunError(() => runOn(ctx, { decodePng: () => ({ width: VW, height: VH }) }), 'metrics-failed', /data must be Uint8Array/);
  }

  // decodePng throws -> decode-failed (wraps the decoder message).
  {
    const throwingDecoder = () => { throw new Error('boom decoder'); };
    const err = expectRunError(() => runOn(ctx, { decodePng: throwingDecoder }), 'decode-failed', /decodePng failed: boom decoder/);
    assert.match(err.message, /official-golden-metrics/);
  }

  // Candidate PNG bytes with decode failure marker -> decode-failed.
  {
    const badBytes = makePseudoPng(VW, VH, 9);
    expectRunError(() => runOn(ctx, { candidates: [{ scene: 'battle', dpr: 1, image: badBytes }] }), 'decode-failed', /decodePng failed/);
  }

  // Missing decodePng for raw PNG bytes -> bridge fail-closed.
  {
    expectRunError(() => runOfficialGoldenMetrics({
      corpusDir: ctx.corpusDir,
      candidateTemplate: ctx.template,
      pixelmatch: pixelmatchStub,
      cwd: ctx.root,
    }), 'metrics-failed', /decodePng/);
  }

  // Throwing pixelmatch -> metrics-failed.
  {
    const badPixelmatch = () => { throw new Error('pixelmatch exploded'); };
    expectRunError(() => runOn(ctx, { pixelmatch: badPixelmatch }), 'metrics-failed', /pixelmatch exploded/);
  }

  // Unmeasured inkMass (all bands below the official want>2000 skip) fails closed at aggregation.
  {
    const lowRoot = withTempDir(t, 'm379-lowmass-');
    const lowCorpus = path.join(lowRoot, 'corpus');
    writeCorpus(lowCorpus, { lowMass: true });
    const lowCand = path.join(lowRoot, 'candidates');
    writeCandidateTree(lowCand, {});
    const lowTemplate = path.join(lowCand, '{scene}', 'dpr{dpr}.png');
    // The tiny 2px-font band at [10,10,4,4] has zero mass in band -> skipped -> evaluatedInkMassBands=0.
    const err = expectRunError(() => runOfficialGoldenMetrics({
      corpusDir: lowCorpus,
      candidateTemplate: lowTemplate,
      pixelmatch: pixelmatchStub,
      decodePng: decodePseudoPng,
      cwd: lowRoot,
    }), 'metrics-failed', /evaluatedInkMassBands=0/);
    assert.match(err.message, /scene "battle" DPR=1|evaluatedInkMassBands/);
  }

  // The direct bridge computes the low-mass scene as pass=false (failingMetrics
  // evaluatedInkMassBands) and refuses to aggregate it: the runner failure is the
  // M374 anti-fake guard, not a silent pass.
  {
    const lowEvidence1 = buildGoldenEvidenceForAdapter(makeSceneMetadata('battle', 1, { lowMass: true }));
    const golden1 = { width: VW, height: VH, data: drawPixels(VW, VH, 0) };
    const directScene = computeOfficialGoldenSceneVsChromeMetrics({
      evidence: lowEvidence1,
      goldenImage: golden1,
      candidateImage: golden1,
      pixelmatch: pixelmatchStub,
    });
    assert.equal(directScene.metrics.evaluatedInkMassBands, 0);
    assert.deepEqual(directScene.failingMetrics, ['evaluatedInkMassBands']);
    assert.equal(directScene.pass, false);
    const lowEvidence2 = buildGoldenEvidenceForAdapter(makeSceneMetadata('battle', 2, { lowMass: true }));
    const golden2 = { width: VW * 2, height: VH * 2, data: drawPixels(VW * 2, VH * 2, 0) };
    assert.throws(
      () => computeOfficialGoldenVsChromeMetrics({
        entries: [
          { evidence: lowEvidence1, goldenImage: golden1, candidateImage: golden1 },
          { evidence: lowEvidence2, goldenImage: golden2, candidateImage: golden2 },
        ],
        pixelmatch: pixelmatchStub,
      }),
      /evaluatedInkMassBands=0 \(inkMass unmeasured/,
    );
  }

  // Sanity: base fixture evidence/pixels used above actually compute (guard against vacuous assertions).
  {
    const clean = computeOfficialGoldenSceneVsChromeMetrics({
      evidence: baseEvidence,
      goldenImage: goldenBytes,
      candidateImage: goldenBytes,
      pixelmatch: pixelmatchStub,
      decodePng: decodePseudoPng,
    });
    assert.equal(clean.pass, true);
    assert.equal(clean.metrics.evaluatedInkMassBands, 2);
  }
});

// --------------------------------------------------------------- 11. codec module resolution

test('m379: codec module loading — --modules-from / env / mainRoot typora-wt-audit fallback, broken/missing modules fail closed', (t) => {
  const root = withTempDir(t, 'm379-modules-');
  const modulesRoot = writeFakeModules(path.join(root, 'modules-ok'));
  const loaded = loadMetricsCodecModules({ modulesFrom: modulesRoot, env: {} });
  assert.equal(typeof loaded.decodePng, 'function');
  assert.equal(typeof loaded.pixelmatch, 'function');
  assert.equal(loaded.versions.pngjs, '7.0.0-fake');
  assert.equal(loaded.versions.pixelmatch, '5.3.0-fake');
  assert.equal(loaded.resolvedFrom, path.join(modulesRoot, 'package.json'));
  const decoded = loaded.decodePng(makePseudoPng(VW, VH, 0));
  assert.equal(decoded.width, VW);
  assert.equal(decoded.height, VH);
  assert.equal(decoded.data.length, VW * VH * 4);
  assert.equal(loaded.pixelmatch(new Uint8Array(16), new Uint8Array(16), new Uint8Array(16), 2, 2, { threshold: 0.12 }), 0);
  const a = new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 255]);
  const b = new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 255]);
  assert.equal(loaded.pixelmatch(a, b, new Uint8Array(16), 2, 2, { threshold: 0.12 }), 1);
  // Explicit modulesFrom pointing directly at package.json also works.
  const viaPkg = loadMetricsCodecModules({ modulesFrom: path.join(modulesRoot, 'package.json'), env: {} });
  assert.equal(viaPkg.resolvedFrom, path.join(modulesRoot, 'package.json'));

  // Decoder failure propagates through the codec.
  assert.throws(() => loaded.decodePng(makePseudoPng(VW, VH, 9)), /fake pngjs decode failure/);

  // Missing / unreadable modules fail closed.
  expectRunError(() => loadMetricsCodecModules({ modulesFrom: path.join(root, 'nope'), env: {} }), 'modules-unavailable', /unable to resolve pngjs\/pixelmatch/);
  const emptyDir = path.join(root, 'empty');
  fs.mkdirSync(emptyDir);
  expectRunError(() => loadMetricsCodecModules({ modulesFrom: emptyDir, env: {} }), 'modules-unavailable');
  const brokenPm = writeFakeModules(path.join(root, 'modules-broken-pm'), { pixelmatchMode: 'broken' });
  expectRunError(() => loadMetricsCodecModules({ modulesFrom: brokenPm, env: {} }), 'modules-unavailable', /pixelmatch export is not a function/);
  const brokenPng = writeFakeModules(path.join(root, 'modules-broken-png'), { pngjsMode: 'broken' });
  expectRunError(() => loadMetricsCodecModules({ modulesFrom: brokenPng, env: {} }), 'modules-unavailable', /pngjs\.PNG\.sync\.read missing/);
  assert.throws(() => loadMetricsCodecModules({ modulesFrom: 42 }), /modulesFrom must be a non-empty string/);

  // $AUDIT_M1_MODULES_DIR fallback (only consulted when --modules-from is absent).
  const envModules = writeFakeModules(path.join(root, 'env-modules'));
  const viaEnv = loadMetricsCodecModules({ env: { AUDIT_M1_MODULES_DIR: envModules }, mainRoot: path.join(root, 'no-such-main') });
  assert.equal(viaEnv.resolvedFrom, path.join(envModules, 'package.json'));
  const viaExplicit = loadMetricsCodecModules({ modulesFrom: modulesRoot, env: { AUDIT_M1_MODULES_DIR: envModules } });
  assert.equal(viaExplicit.resolvedFrom, path.join(modulesRoot, 'package.json'));

  // <mainRoot>/typora-wt-audit/package.json fallback (locked read-only environment).
  const mainRoot = path.join(root, 'main-root');
  writeFakeModules(path.join(mainRoot, 'typora-wt-audit'));
  const viaMain = loadMetricsCodecModules({ env: {}, mainRoot });
  assert.equal(viaMain.resolvedFrom, path.join(mainRoot, 'typora-wt-audit', 'package.json'));

  // End-to-end through runOfficialGoldenMetrics with loaded codec + decoder failure candidate.
  const ctx = setupFixture(t);
  const codec = loadMetricsCodecModules({ modulesFrom: modulesRoot, env: {} });
  const ok = runOfficialGoldenMetrics({
    corpusDir: ctx.corpusDir,
    candidateTemplate: ctx.template,
    pixelmatch: codec.pixelmatch,
    decodePng: codec.decodePng,
    cwd: ctx.root,
  });
  assert.equal(ok.pass, true);
  const badFile = writeCandidateFile(path.join(ctx.root, 'decode-fail.png'), { dpr: 1, variant: 9 });
  expectRunError(() => runOfficialGoldenMetrics({
    corpusDir: ctx.corpusDir,
    candidateTemplate: ctx.template,
    candidates: [{ scene: 'battle', dpr: 1, path: badFile }],
    pixelmatch: codec.pixelmatch,
    decodePng: codec.decodePng,
    cwd: ctx.root,
  }), 'decode-failed', /decodePng failed/);
});

// --------------------------------------------------------------- 12. out-dir guard

test('m379: out-dir guard — reports/ refused by default (audit reports, relative, nested, case-insensitive), opt-in explicit, out/ allowed', (t) => {
  const root = withTempDir(t, 'm379-out-');
  expectRunError(() => resolveMetricsRunOutPath(path.join(AUDIT_ROOT, 'reports', 'm379.json')), 'reports-write-refused', /refusing to write --out into reports\//);
  expectRunError(() => resolveMetricsRunOutPath('reports/m379.json', { cwd: AUDIT_ROOT }), 'reports-write-refused');
  expectRunError(() => resolveMetricsRunOutPath(path.join(root, 'nested', 'reports', 'result.json')), 'reports-write-refused');
  expectRunError(() => resolveMetricsRunOutPath(path.join(root, 'Reports', 'result.json')), 'reports-write-refused');
  // Path under audit/out is allowed and resolved.
  assert.equal(resolveMetricsRunOutPath(path.join(AUDIT_ROOT, 'out', 'm379', 'result.json')), path.resolve(AUDIT_ROOT, 'out', 'm379', 'result.json'));
  assert.equal(resolveMetricsRunOutPath('out/x/result.json', { cwd: root }), path.resolve(root, 'out', 'x', 'result.json'));
  // Explicit opt-in still works (tested against a temp reports segment, never committed reports/).
  assert.equal(
    resolveMetricsRunOutPath(path.join(root, 'reports', 'result.json'), { allowReportsWrite: true }),
    path.resolve(root, 'reports', 'result.json'),
  );
  assert.throws(() => resolveMetricsRunOutPath(''), /outPath must be a non-empty string/);
  assert.throws(() => resolveMetricsRunOutPath(null), /outPath must be a non-empty string/);
});

// --------------------------------------------------------------- 13. CLI spawn e2e

test('m379: CLI spawn e2e — exit 0 pass & over-gate (pass/fail in JSON), exit 2 fail-closed with no output, --out -, --help, reports refusal, modules missing', (t) => {
  const root = withTempDir(t, 'm379-cli-');
  const corpusDir = path.join(root, 'corpus');
  writeCorpus(corpusDir);
  const verify = verifyOfficialGoldenCorpus(corpusDir);
  assert.equal(verify.ok, true);

  const passCandDir = writeCandidateTree(path.join(root, 'cand-pass'), {});
  const passTemplate = path.join(passCandDir, '{scene}', 'dpr{dpr}.png');
  const failCandDir = writeCandidateTree(path.join(root, 'cand-fail'), { 'battle@1': 2 });
  const failTemplate = path.join(failCandDir, '{scene}', 'dpr{dpr}.png');
  const modulesDir = writeFakeModules(path.join(root, 'modules-ok'));
  const modulesPkg = path.join(modulesDir, 'package.json');
  const emptyModules = path.join(root, 'modules-empty');
  fs.mkdirSync(emptyModules);

  // --- success + --arm: exit 0, JSON written, stdout clean, stderr summary.
  {
    const outPath = path.join(root, 'out-pass', 'result.json');
    const res = runCliSpawn([
      '--corpus', corpusDir,
      '--candidate', passTemplate,
      '--out', outPath,
      '--modules-from', modulesDir,
      '--generated-at', FIXED_GENERATED_AT,
      '--arm',
    ]);
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /\[official-golden-metrics-run\] corpusHash=[0-9a-f]{64} pass=true failingDprs=none out=/);
    assert.ok(res.stderr.includes(`corpusHash=${verify.corpusHash}`));
    const result = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(result.schemaVersion, OFFICIAL_GOLDEN_METRICS_RUN_SCHEMA_VERSION);
    assert.equal(result.generatedAt, FIXED_GENERATED_AT);
    assert.equal(result.goldenKind, 'official-golden');
    assert.equal(result.goldenProvenance, 'official-chrome');
    assert.equal(result.corpusHash, verify.corpusHash);
    assert.equal(result.pass, true);
    assert.deepEqual(result.failingDprs, []);
    assert.deepEqual(result.thresholds, { paintMax: 0.005, blobMax: 16, inkMax: 0.5, inkMassMax: 0.15 });
    assert.deepEqual(result.codec, {
      pngjs: '7.0.0-fake',
      pixelmatch: '5.3.0-fake',
      resolvedFrom: modulesPkg,
    });
    assert.ok(result.arm);
    assert.equal(result.arm.goldenCorpusHash, verify.corpusHash);
    assert.deepEqual(result.arm.perDpr, result.perDpr);
    assert.equal(result.candidateInputs[0].kind, 'path');
    assert.equal(result.candidateInputs[0].path, path.resolve(passCandDir, 'battle', 'dpr1.png'));
    assert.deepEqual(result.perDpr[1], { paint: 0, blob: 0, ink: 0, inkMass: 0, textRectsCount: 4, evaluatedInkMassBands: 4 });
    assert.equal(result.exitSemantics.computed, 0);
    assert.equal(result.exitSemantics.failClosed, 2);
  }

  // --- over-gate result is still exit 0; pass=false + failingDprs live inside JSON.
  {
    const outPath = path.join(root, 'out-fail', 'result.json');
    const res = runCliSpawn([
      '--corpus', corpusDir,
      '--candidate', failTemplate,
      '--out', outPath,
      '--modules-from', modulesPkg,
      '--generated-at', FIXED_GENERATED_AT,
    ]);
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /pass=false failingDprs=1/);
    const result = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(result.pass, false);
    assert.deepEqual(result.failingDprs, [1]);
    assert.deepEqual(result.verdicts[1], { pass: false, failingMetrics: ['paint', 'blob'] });
    assert.equal(result.sceneResults[0].metrics.blob, 3600);
    assert.equal(result.arm, null, '--arm omitted -> arm null');
  }

  // --- explicit --candidate pair overrides template (scene@dpr=path parser path).
  {
    const overrideFile = writeCandidateFile(path.join(root, 'override.png'), { dpr: 1, variant: 1 });
    const outPath = path.join(root, 'out-override', 'result.json');
    const res = runCliSpawn([
      '--corpus', corpusDir,
      '--candidate', passTemplate,
      '--candidate', `battle@1=${overrideFile}`,
      '--out', outPath,
      '--modules-from', modulesDir,
      '--generated-at', FIXED_GENERATED_AT,
    ]);
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    const result = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(result.pass, false);
    assert.deepEqual(result.failingDprs, [1]);
    assert.deepEqual(result.verdicts[1], { pass: false, failingMetrics: ['blob'] });
    assert.equal(result.candidateInputs[0].path, path.resolve(overrideFile));
    assert.equal(result.candidateInputs[1].path, path.resolve(passCandDir, 'battle', 'dpr2.png'));
  }

  // --- --out - prints JSON to stdout (no file written); stderr keeps the summary.
  {
    const res = runCliSpawn([
      '--corpus', corpusDir,
      '--candidate', passTemplate,
      '--out', '-',
      '--modules-from', modulesDir,
      '--generated-at', FIXED_GENERATED_AT,
    ]);
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    const result = JSON.parse(res.stdout);
    assert.equal(result.pass, true);
    assert.equal(result.generatedAt, FIXED_GENERATED_AT);
    assert.match(res.stderr, /pass=true failingDprs=none out=-/);
  }

  // --- --help exit 0; unknown arg exit 2.
  {
    const help = runCliSpawn(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /usage: node tools\/m1\/official-golden-metrics-run\.mjs/);
    assert.equal(help.stderr, '');
    const bad = runCliSpawn(['--corpus', corpusDir, '--paint-max', '0.5']);
    assert.equal(bad.status, 2);
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, /error: unknown argument --paint-max/);
    assert.match(bad.stderr, /usage: node tools\/m1\/official-golden-metrics-run\.mjs/);
    const noCorpus = runCliSpawn(['--candidate', passTemplate]);
    assert.equal(noCorpus.status, 2);
    assert.match(noCorpus.stderr, /missing --corpus <dir>/);
  }

  // --- fail-closed exit 2 cases: no output JSON written, stdout empty.
  const runFailCase = (label, args, outPath, pattern) => {
    const res = runCliSpawn(args);
    assert.equal(res.status, 2, `${label}: stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.stdout, '', `${label}: stdout must stay empty on exit 2`);
    assert.match(res.stderr, /error: /, `${label}: stderr=${res.stderr}`);
    assert.match(res.stderr, pattern, `${label}: stderr=${res.stderr}`);
    if (outPath) assert.equal(fs.existsSync(outPath), false, `${label}: no output JSON may be written on exit 2`);
    return res;
  };

  // missing corpus dir
  {
    const outPath = path.join(root, 'out-missing-corpus', 'result.json');
    runFailCase('missing-corpus', [
      '--corpus', path.join(root, 'no-corpus'),
      '--candidate', passTemplate,
      '--out', outPath,
      '--modules-from', modulesDir,
    ], outPath, /corpus directory not found/);
  }
  // missing corpusHash
  {
    const noHashCorpus = path.join(root, 'corpus-nohash');
    fs.cpSync(corpusDir, noHashCorpus, { recursive: true });
    const manifestPath = path.join(noHashCorpus, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    delete manifest.corpusHash;
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const outPath = path.join(root, 'out-nohash', 'result.json');
    runFailCase('missing-corpusHash', [
      '--corpus', noHashCorpus,
      '--candidate', passTemplate,
      '--out', outPath,
      '--modules-from', modulesDir,
    ], outPath, /corpusHash/);
  }
  // tampered corpus hashes
  {
    const tampered = path.join(root, 'corpus-tampered');
    fs.cpSync(corpusDir, tampered, { recursive: true });
    const goldenPath = path.join(tampered, 'battle', 'dpr1', 'golden.png');
    fs.writeFileSync(goldenPath, Buffer.concat([fs.readFileSync(goldenPath), Buffer.from([1])]));
    const outPath = path.join(root, 'out-tampered', 'result.json');
    const res = runFailCase('tampered-corpus', [
      '--corpus', tampered,
      '--candidate', passTemplate,
      '--out', outPath,
      '--modules-from', modulesDir,
    ], outPath, /verification failed|hash-mismatch/);
    assert.match(res.stderr, /hash-mismatch/);
  }
  // dimension mismatch candidate
  {
    const wrongSize = writeCandidateFile(path.join(root, 'wrong-389.png'), { width: 389, height: VH, variant: 0 });
    const outPath = path.join(root, 'out-dims', 'result.json');
    runFailCase('dimension-mismatch', [
      '--corpus', corpusDir,
      '--candidate', passTemplate,
      '--candidate', `battle@1=${wrongSize}`,
      '--out', outPath,
      '--modules-from', modulesDir,
    ], outPath, /dimension mismatch/);
  }
  // decode failure candidate (marker 9 -> fake pngjs throws)
  {
    const badDecode = writeCandidateFile(path.join(root, 'decode-fail.png'), { dpr: 2, variant: 9 });
    const outPath = path.join(root, 'out-decode', 'result.json');
    runFailCase('decode-failure', [
      '--corpus', corpusDir,
      '--candidate', passTemplate,
      '--candidate', `deck@2=${badDecode}`,
      '--out', outPath,
      '--modules-from', modulesDir,
    ], outPath, /decodePng failed/);
  }
  // missing candidate file
  {
    const outPath = path.join(root, 'out-missing-cand', 'result.json');
    runFailCase('missing-candidate', [
      '--corpus', corpusDir,
      '--candidate', path.join(root, 'no-such-candidates', '{scene}', 'dpr{dpr}.png'),
      '--out', outPath,
      '--modules-from', modulesDir,
    ], outPath, /cannot read candidate screenshot/);
  }
  // modules unavailable
  {
    const outPath = path.join(root, 'out-nomodules', 'result.json');
    runFailCase('modules-missing', [
      '--corpus', corpusDir,
      '--candidate', passTemplate,
      '--out', outPath,
      '--modules-from', emptyModules,
    ], outPath, /unable to resolve pngjs\/pixelmatch/);
  }
  // reports/ refused by default (guard runs before modules/corpus work; never writes committed reports/)
  {
    const reportsTarget = path.join(AUDIT_ROOT, 'reports', 'm379-should-not-exist.json');
    t.after(() => { try { fs.rmSync(reportsTarget, { force: true }); } catch { /* ignore */ } });
    runFailCase('reports-refused', [
      '--corpus', 'does-not-matter',
      '--candidate', 'does-not-matter.png',
      '--out', reportsTarget,
    ], reportsTarget, /refusing to write --out into reports\//);
    assert.equal(fs.existsSync(reportsTarget), false);
  }
  // nested temp reports/ refused; explicit --allow-reports-write opts in (temp dir only)
  {
    const nestedOut = path.join(root, 'reports', 'nested-result.json');
    runFailCase('nested-reports-refused', [
      '--corpus', corpusDir,
      '--candidate', passTemplate,
      '--out', nestedOut,
      '--modules-from', modulesDir,
    ], nestedOut, /refusing to write --out into reports\//);
    assert.equal(fs.existsSync(nestedOut), false);
    const allowed = runCliSpawn([
      '--corpus', corpusDir,
      '--candidate', passTemplate,
      '--out', nestedOut,
      '--modules-from', modulesDir,
      '--generated-at', FIXED_GENERATED_AT,
      '--allow-reports-write',
    ]);
    assert.equal(allowed.status, 0, `stdout=${allowed.stdout}\nstderr=${allowed.stderr}`);
    assert.equal(fs.existsSync(nestedOut), true);
    assert.equal(JSON.parse(fs.readFileSync(nestedOut, 'utf8')).pass, true);
  }
  // unknown candidate scene parsed fail-closed before any work
  {
    const outPath = path.join(root, 'out-badpair', 'result.json');
    runFailCase('bad-pair', [
      '--corpus', corpusDir,
      '--candidate', 'menu@1=x.png',
      '--out', outPath,
      '--modules-from', modulesDir,
    ], outPath, /unknown scene "menu"/);
  }
});

// --------------------------------------------------------------- 14. error class / in-process CLI io

test('m379: in-process runCli io — usage errors, injected codec, exit codes; OfficialGoldenMetricsRunError shape', () => {
  const out = makeSink();
  const err = makeSink();
  assert.equal(runCli(['--unknown'], { stdout: out, stderr: err }), 2);
  assert.equal(out.text, '');
  assert.match(err.text, /unknown argument --unknown/);

  // Report guard in-process before any codec/corpus work.
  const guardOut = makeSink();
  const guardErr = makeSink();
  assert.equal(runCli(['--corpus', 'x', '--candidate', 'y', '--out', path.join(AUDIT_ROOT, 'reports', 'm379-inproc.json')], { stdout: guardOut, stderr: guardErr }), 2);
  assert.equal(guardOut.text, '');
  assert.match(guardErr.text, /refusing to write --out into reports\//);

  // OfficialGoldenMetricsRunError carries code + details.
  const e = new OfficialGoldenMetricsRunError('corpus-invalid', 'broken corpus', [{ code: 'hash-mismatch', path: 'x', message: 'bad' }]);
  assert.equal(e.name, 'OfficialGoldenMetricsRunError');
  assert.equal(e.code, 'corpus-invalid');
  assert.match(e.message, /^official-golden-metrics-run: broken corpus$/);
  assert.deepEqual(e.details, [{ code: 'hash-mismatch', path: 'x', message: 'bad' }]);

  // Missing modules in-process returns 2 (never throws out of runCli).
  const modsOut = makeSink();
  const modsErr = makeSink();
  assert.equal(runCli(['--corpus', 'x', '--candidate', 'y', '--out', 'out/x.json', '--modules-from', path.join(os.tmpdir(), 'm379-no-such-modules-dir')], { stdout: modsOut, stderr: modsErr }), 2);
  assert.equal(modsOut.text, '');
  assert.match(modsErr.text, /unable to resolve pngjs\/pixelmatch/);
});
