// M1142 (ADR-037): BOOTPRELINKFAILCLOSED — early shader warmup in boot.mjs is the
// single prelink path on real-assembly boots:
//   1) `disableShaderWarmup` is retired and rejected fail-closed at factory time
//      with typed AirWebBootError `AIR_WEB_BOOT_INVALID_OPTIONS` (like the other
//      LEGACY_BOOT_OPTION_KEYS), never silently skipping warmup.
//   2) Early warmup GL acquisition failure / early parallel link failure fails
//      `boot.init()` closed with a typed AirWebBootError — NEVER falling back to
//      a second compile/link at assembly or in the renderer — and deletes the
//      failed early program exactly once (no leak, no double delete on dispose).
// Includes fixed BASE_SHA baseline contrast and source-mutation negative tests
// proving both fail-closed guards catch regressions.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createAirGameBoot } from '../../src/air-web-boot/boot.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { createFakeEnv, createMockGL2, createFetchTable } from './helpers.mjs';

const BASE_SHA = '6529d7b591d68b699f6b04833474f07087cc746c';
const BASE = 'https://games.test/prelink-failclosed/index.html';
const HTML = '<html><body><div style="width:40px;height:20px;background:#226688">hi</div></body></html>';
const COMPLETION_STATUS_KHR = 0x91b1;

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
const BOOT_DIR = path.join(REPO_ROOT, 'src', 'air-web-boot');
const BOOT_REL = 'src/air-web-boot/boot.mjs';

const BAKED = bakeCssTextsToPrecompiledTable([]);
const TEST_CORE_WASM = readFileSync(path.join(REPO_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm'));
const TEST_FONT_ASSET = encodeFontAsset({
  version: 2,
  unitsPerEm: 1000,
  fontSizePx: 1000,
  ascenderUnits: 800,
  descenderUnits: 200,
  lineGapUnits: 0,
  faceIndex: 0,
  fontHash: 0x05ec1735,
  codePoints: Array.from({ length: 95 }, (_v, i) => 0x20 + i),
  advancesUnits: Array.from({ length: 95 }, () => 500),
});

const tempDirs = [];
test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function rewriteBootSource(source) {
  return source
    .replace(/(from\s+)(['"])(\.[^'"]+)\2/g, (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(path.resolve(BOOT_DIR, spec)).href}'`)
    .replace(/(import\s*\(\s*)(['"])(\.[^'"]+)\2/g, (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(path.resolve(BOOT_DIR, spec)).href}'`);
}

async function loadBootModuleFromSource(source, tag) {
  const dir = mkdtempSync(path.join(tmpdir(), `m1142-prelink-${tag}-`));
  tempDirs.push(dir);
  const file = path.join(dir, `boot-${tag}.mjs`);
  writeFileSync(file, rewriteBootSource(source), 'utf8');
  return import(pathToFileURL(file).href);
}

function replaceOnce(source, needle, replacement, label) {
  const idx = source.indexOf(needle);
  assert.notEqual(idx, -1, `mutation anchor must exist: ${label}`);
  assert.equal(source.indexOf(needle, idx + needle.length), -1, `mutation anchor must be unique: ${label}`);
  return source.slice(0, idx) + replacement + source.slice(idx + needle.length);
}

function instrumentGl(gl, { failLinkNumbers = [], throwOnLinkNumber = 0, completion = true } = {}) {
  const programs = [];
  const deletedPrograms = [];
  const deleteCounts = new Map();
  const compiledSources = [];
  let linkCount = 0;

  gl.getExtension = (name) => (name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null);
  const origCreateProgram = gl.createProgram.bind(gl);
  gl.createProgram = () => {
    const p = origCreateProgram();
    p.__index = programs.length;
    programs.push(p);
    return p;
  };
  const origCompileShader = gl.compileShader.bind(gl);
  gl.compileShader = (s, ...rest) => {
    compiledSources.push(s.source);
    return origCompileShader(s, ...rest);
  };
  const origLinkProgram = gl.linkProgram.bind(gl);
  gl.linkProgram = (p) => {
    linkCount += 1;
    p.__linkIndex = linkCount;
    if (throwOnLinkNumber === linkCount) {
      throw new Error(`injected linkProgram throw #${linkCount}`);
    }
    if (failLinkNumbers.includes(linkCount)) {
      p.linked = false;
      return;
    }
    return origLinkProgram(p);
  };
  const origGetProgramParameter = gl.getProgramParameter.bind(gl);
  gl.getProgramParameter = (p, pname) => {
    if (pname === COMPLETION_STATUS_KHR) return completion;
    if (pname === gl.LINK_STATUS) return p.linked !== false;
    return origGetProgramParameter(p, pname);
  };
  const origDeleteProgram = gl.deleteProgram.bind(gl);
  gl.deleteProgram = (p) => {
    if (p) {
      deletedPrograms.push(p);
      deleteCounts.set(p, (deleteCounts.get(p) || 0) + 1);
    }
    return origDeleteProgram(p);
  };

  return {
    programs,
    deletedPrograms,
    compiledSources,
    get linkCount() { return linkCount; },
    deleteCountOf(p) { return deleteCounts.get(p) || 0; },
  };
}

function makeBootInput(gl, extraOptions = {}, topExtra = {}) {
  const envBundle = createFakeEnv({ gl });
  const fetchTable = createFetchTable({ [BASE]: HTML });
  return {
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    options: {
      precompiledRules: BAKED.bytes,
      keyframes: BAKED.keyframes,
      coreWasm: TEST_CORE_WASM,
      fontAsset: TEST_FONT_ASSET,
      deps: { getSharedWebGL2: () => gl },
      ...extraOptions,
    },
    ...topExtra,
  };
}

async function runEarlyLinkFailureScenario(createBoot) {
  const gl = createMockGL2({});
  const rec = instrumentGl(gl, { failLinkNumbers: [1] });
  const boot = createBoot(makeBootInput(gl));
  let rejected = null;
  let resolved = false;
  try {
    await boot.init();
    resolved = true;
  } catch (err) {
    rejected = err;
  }
  return { boot, rec, rejected, resolved };
}

function assertEarlyLinkFailureFailClosed({ boot, rec, rejected, resolved }) {
  assert.equal(resolved, false, 'boot.init() must reject on early parallel link failure (no fallback compile)');
  assert.ok(rejected, 'typed error captured');
  assert.equal(rejected.name, 'AirWebBootError', `expected AirWebBootError, got ${rejected && rejected.name}`);
  assert.equal(rejected.code, 'AIR_WEB_BOOT_ASSEMBLY_FAILED', `expected ASSEMBLY_FAILED, got ${rejected && rejected.code}`);
  assert.equal(rec.programs.length, 1, 'exactly one program created (the failed early link); zero second/fallback program');
  assert.equal(rec.linkCount, 1, 'linkProgram called exactly once — renderer never ran a sync fallback link');
  assert.equal(rec.compiledSources.length, 2, 'only the early VS+FS compiled — zero fallback compileShader calls');
  assert.deepEqual(rec.deletedPrograms, [rec.programs[0]], 'failed early program deleted exactly once');
  assert.equal(rec.deleteCountOf(rec.programs[0]), 1, 'early program deleteProgram count is exactly 1');
  boot.dispose();
  boot.dispose();
  assert.equal(rec.deleteCountOf(rec.programs[0]), 1, 'repeated dispose() after failed init never double-deletes');
  assert.equal(rec.deletedPrograms.length, 1);
}

test('(1) retired disableShaderWarmup option fails closed INVALID_OPTIONS synchronously at factory time (options and top-level, truthy and false)', () => {
  const cases = [
    ['options true', { disableShaderWarmup: true }, {}],
    ['options false (non-null legacy key still rejected)', { disableShaderWarmup: false }, {}],
    ['options string truthy', { disableShaderWarmup: 'yes' }, {}],
    ['top-level true', {}, { disableShaderWarmup: true }],
    ['both options and top-level', { disableShaderWarmup: true }, { disableShaderWarmup: true }],
  ];
  for (const [label, extraOptions, topExtra] of cases) {
    const gl = createMockGL2({});
    const rec = instrumentGl(gl);
    const input = makeBootInput(gl, extraOptions, topExtra);
    assert.throws(() => createAirGameBoot(input), (err) => {
      assert.equal(err.name, 'AirWebBootError', `${label}: AirWebBootError`);
      assert.equal(err.code, 'AIR_WEB_BOOT_INVALID_OPTIONS', `${label}: exact INVALID_OPTIONS code`);
      assert.ok(err.message.includes('disableShaderWarmup'), `${label}: message names disableShaderWarmup`);
      return true;
    }, label);
    assert.equal(rec.programs.length, 0, `${label}: zero programs created`);
    assert.equal(rec.linkCount, 0, `${label}: zero links posted`);
    assert.equal(rec.compiledSources.length, 0, `${label}: zero shaders compiled`);
    assert.equal(rec.deletedPrograms.length, 0, `${label}: zero deletes needed`);
  }
});

test('(2) early parallel link failure (LINK_STATUS false) fails closed ASSEMBLY_FAILED with exact single deletion and NO second compile', async () => {
  const outcome = await runEarlyLinkFailureScenario(createAirGameBoot);
  assertEarlyLinkFailureFailClosed(outcome);
});

test('(3) early warmup linkProgram throw and early warm GL acquisition throw fail closed with typed errors and zero fallback compiles', async () => {
  // 3a: linkProgram throws synchronously during early warmup posting.
  {
    const gl = createMockGL2({});
    const rec = instrumentGl(gl, { throwOnLinkNumber: 1 });
    const boot = createAirGameBoot(makeBootInput(gl));
    await assert.rejects(boot.init(), (err) => {
      assert.equal(err.name, 'AirWebBootError');
      assert.equal(err.code, 'AIR_WEB_BOOT_ASSEMBLY_FAILED');
      return true;
    });
    assert.equal(rec.programs.length, 1, 'only failed early program created');
    assert.equal(rec.linkCount, 1, 'no second linkProgram at assembly');
    assert.equal(rec.compiledSources.length, 2, 'no fallback shader compilation');
    assert.equal(rec.deleteCountOf(rec.programs[0]), 1, 'thrown-link program deleted exactly once');
    boot.dispose();
    assert.equal(rec.deleteCountOf(rec.programs[0]), 1);
  }

  // 3b: getSharedWebGL2 throws at early warmup — never retried at assembly.
  {
    const gl = createMockGL2({});
    const rec = instrumentGl(gl);
    const injected = new Error('host WebGL2 context lost at early warmup');
    let glCalls = 0;
    const input = makeBootInput(gl, {
      deps: {
        getSharedWebGL2: () => {
          glCalls += 1;
          throw injected;
        },
      },
    });
    const boot = createAirGameBoot(input);
    await assert.rejects(boot.init(), (err) => {
      assert.equal(err.name, 'AirWebBootError');
      assert.equal(err.code, 'AIR_WEB_BOOT_WEBGL2_UNAVAILABLE');
      assert.equal(err.cause, injected, 'original GL acquisition error preserved as cause');
      return true;
    });
    assert.equal(glCalls, 1, 'early GL acquisition attempted once; assembly did not retry');
    assert.equal(rec.programs.length, 0, 'zero programs created');
    assert.equal(rec.linkCount, 0, 'zero linkProgram calls');
    assert.equal(rec.compiledSources.length, 0, 'zero compileShader calls');
    boot.dispose();
    assert.equal(rec.deletedPrograms.length, 0);
  }
});

test('(4) source hygiene, LEGACY_BOOT_OPTION_KEYS retirement and fixed BASE_SHA baseline contrast', async () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const current = readFileSync(path.join(REPO_ROOT, BOOT_REL), 'utf8');
  assert.equal(current.includes('\r'), false, 'boot.mjs uses LF line endings');
  assert.doesNotMatch(current, /\brequire\s*\(/, 'boot.mjs is pure ESM');

  const legacyListMatch = current.match(/const LEGACY_BOOT_OPTION_KEYS = \[([\s\S]*?)\];/);
  assert.ok(legacyListMatch, 'LEGACY_BOOT_OPTION_KEYS array literal found');
  assert.ok(legacyListMatch[1].includes("'disableShaderWarmup'"), 'disableShaderWarmup listed in LEGACY_BOOT_OPTION_KEYS');
  assert.equal(current.includes('options.disableShaderWarmup !== true'), false, 'no disableShaderWarmup skip branch remains');

  const earlyStartBlock = current.slice(current.indexOf('// M888: fire the non-blocking'), current.indexOf('// 2. Viewport'));
  assert.ok(earlyStartBlock.includes('CODES.WEBGL2_UNAVAILABLE'), 'early GL acquisition failure throws typed WEBGL2_UNAVAILABLE');
  assert.ok(earlyStartBlock.includes('catch (err)'), 'early warmup uses catch-and-rethrow typed error, not catch-swallow');
  assert.equal(earlyStartBlock.includes('} catch {'), false, 'early warmup has zero catch-swallow blocks');

  const assemblyStart = current.indexOf('// M888: reuse the early compile+link handle');
  const assemblyBlock = current.slice(assemblyStart, current.indexOf('let created;', assemblyStart));
  assert.ok(assemblyBlock.length > 500, 'assembly prelink block located');
  assert.ok(assemblyBlock.includes('no fallback compile'), 'assembly failed branch explicitly fails closed');
  assert.equal(assemblyBlock.includes('startParallelProgramCompileLink('), false, 'assembly never starts a fallback parallel link');

  const baseline = execFileSync('git', ['show', `${BASE_SHA}:${BOOT_REL}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.ok(baseline.includes('options.disableShaderWarmup !== true'), 'BASE_SHA baseline has disableShaderWarmup skip branch');
  assert.ok(baseline.includes('fail-open: keep default synchronous compile'), 'BASE_SHA baseline has sync-compile fallback on handoff failure');
  const baseLegacy = baseline.match(/const LEGACY_BOOT_OPTION_KEYS = \[([\s\S]*?)\];/);
  assert.ok(baseLegacy && !baseLegacy[1].includes('disableShaderWarmup'), 'BASE_SHA baseline does not retire disableShaderWarmup');

  // Runtime contrast: BASE_SHA factory silently accepts disableShaderWarmup:true,
  // while current factory throws typed INVALID_OPTIONS.
  const baselineModule = await loadBootModuleFromSource(baseline, 'base');
  const gl = createMockGL2({});
  instrumentGl(gl);
  const baseBoot = baselineModule.createAirGameBoot(makeBootInput(gl, { disableShaderWarmup: true }));
  assert.equal(typeof baseBoot.init, 'function', 'BASE_SHA baseline accepted disableShaderWarmup:true without throwing');
  baseBoot.dispose();
});

test('(5) mutation negative A: removing disableShaderWarmup from LEGACY_BOOT_OPTION_KEYS re-admits the retired opt-out (caught by factory assertion)', async () => {
  const current = readFileSync(path.join(REPO_ROOT, BOOT_REL), 'utf8');
  const mutated = replaceOnce(
    current,
    `    'styleKernelMode', 'styleKernelFallback', 'renderPlanMode', 'renderPlanFallback',\n    'disableShaderWarmup',`,
    `    'styleKernelMode', 'styleKernelFallback', 'renderPlanMode', 'renderPlanFallback',`,
    'drop disableShaderWarmup from LEGACY_BOOT_OPTION_KEYS',
  );
  const mutModule = await loadBootModuleFromSource(mutated, 'mut-legacy');
  const gl = createMockGL2({});
  const rec = instrumentGl(gl);
  const assertRejectsOption = (createBoot) => {
    assert.throws(() => createBoot(makeBootInput(gl, { disableShaderWarmup: true })), (err) => (
      err && err.code === 'AIR_WEB_BOOT_INVALID_OPTIONS'
    ));
  };
  // Real factory passes the assertion.
  assertRejectsOption(createAirGameBoot);
  // Mutant silently accepts disableShaderWarmup -> factory assertion fails.
  let mutantAccepted = false;
  let mutantBoot = null;
  try {
    mutantBoot = mutModule.createAirGameBoot(makeBootInput(gl, { disableShaderWarmup: true }));
    mutantAccepted = true;
  } catch {
    mutantAccepted = false;
  } finally {
    if (mutantBoot) mutantBoot.dispose();
  }
  assert.equal(mutantAccepted, true, 'mutant really re-admitted disableShaderWarmup');
  assert.throws(() => assertRejectsOption(mutModule.createAirGameBoot), assert.AssertionError, 'mutant fails the INVALID_OPTIONS contract check');
  assert.equal(rec.linkCount, 0, 'factory construction alone never links programs');
});

test('(6) mutation negative B: restoring assembly sync fallback on failed early link makes failure test fail (caught by fail-closed invariant)', async () => {
  const current = readFileSync(path.join(REPO_ROOT, BOOT_REL), 'utf8');
  const mutated = replaceOnce(
    current,
    `            throw airWebBootError(CODES.ASSEMBLY_FAILED, 'air-web-boot: early parallel shader link failed before assembly (no fallback compile)');`,
    `            // MUTANT: swallow failed early link and fall back to renderer sync compile`,
    'restore sync compile fallback on raceState failed',
  );
  const mutModule = await loadBootModuleFromSource(mutated, 'mut-fallback');
  const mutantOutcome = await runEarlyLinkFailureScenario(mutModule.createAirGameBoot);
  assert.equal(mutantOutcome.resolved, true, 'mutant boot.init() resolved by running the forbidden fallback compile');
  assert.equal(mutantOutcome.rec.programs.length, 2, 'mutant created a second renderer sync-fallback program');
  assert.equal(mutantOutcome.rec.linkCount, 2, 'mutant ran linkProgram a second time for the fallback program');
  assert.throws(() => assertEarlyLinkFailureFailClosed(mutantOutcome), assert.AssertionError, 'mutant fails the fail-closed single-program/single-delete invariant');
  mutantOutcome.boot.dispose();

  // Real implementation passes the exact same invariant.
  const realOutcome = await runEarlyLinkFailureScenario(createAirGameBoot);
  assertEarlyLinkFailureFailClosed(realOutcome);
});
