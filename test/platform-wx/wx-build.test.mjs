import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';

import {
  WX_BUILD_AUDIT_CORE_WASM_PATHS,
  WX_BUILD_MARKER_FILE,
  WX_BUILD_SCHEMA_VERSION,
  WxBuildError,
  buildMinimalAir1,
  buildWxPackage,
  parseBuildWxArgs,
  planWxBuild,
  runCli,
  slugFromAir1Path,
  usageText,
  validateWasmUrl,
} from '../../tools/wx-build/build-wx.mjs';
import {
  buildContainer,
  buildStringsSection,
  openContainer,
  SEC_ENV_BIND,
  SEC_STRINGS,
} from '../../tools/wx-build/air1-container.mjs';
import { inspectWxPackageDir, runPackageGate } from '../../tools/wx-package-gate/package-gate.mjs';
import { buildMinimalAir1BytesForTest } from './helpers.mjs';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

test('buildMinimalAir1 produces a valid AIR1 container', () => {
  const bytes = buildMinimalAir1();
  assert.ok(bytes.byteLength > 0);
  const container = openContainer(bytes);
  assert.equal(container.magic, 'AIR1');
  assert.ok(container.sections.length >= 2);
});

test('inlined AIR1 container builder is byte-deterministic and matches pre-inline golden bytes', () => {
  const toU8 = (b) => (b instanceof Uint8Array ? b : new Uint8Array(b));
  const sha256 = (b) => createHash('sha256').update(Buffer.from(toU8(b))).digest('hex');

  const minimal = buildMinimalAir1();
  assert.equal(minimal.byteLength, 168);
  assert.equal(sha256(minimal), '8bcc37d0fc03a02f94dadd522e434d196724e2e063fd4f00cc9f427abf6e0bbe');
  assert.deepEqual(buildMinimalAir1(), minimal);

  const envBind = new Uint32Array(8);
  envBind[0] = 1;
  envBind[1] = 390;
  envBind[2] = 844;
  envBind[3] = 2;
  envBind[4] = 0x12345678;
  envBind[5] = 16;
  envBind[6] = 7;
  envBind[7] = 0;
  const rich = buildContainer({
    schemaHash: 0xdeadbeef,
    engineHash: 0x12345678,
    fontProfileHash: 7,
    flags: 0,
    sections: [
      { sectionType: SEC_ENV_BIND, elementStride: 32, elementCount: 1, bytes: new Uint8Array(envBind.buffer) },
      buildStringsSection(['audit-wx-build-template', '', '中文字符', 'emoji:😀', 'plain-ascii'], SEC_STRINGS),
    ],
  });
  assert.equal(rich.byteLength, 228);
  assert.equal(sha256(rich), '537b580dbf620e9708e194e8226aee4b12480c03dd6638e5a8f7e5020189b69e');
  const opened = openContainer(rich);
  assert.deepEqual(opened.sections.map((s) => [s.sectionType, s.elementStride, s.elementCount, s.byteOffset, s.byteLength]), [
    [SEC_ENV_BIND, 32, 1, 68, 32],
    [SEC_STRINGS, 0, 5, 100, 128],
  ]);
});

test('probe-only build (--probe-only) writes main+subpackage layout and passes package gate', () => {
  withTempDir('audit-wx-build-', (tmp) => {
    const { buildInfo, gate } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/wx',
      probeOnly: true,
    });
    assert.equal(buildInfo.schemaVersion, WX_BUILD_SCHEMA_VERSION);
    assert.equal(buildInfo.markerFile, WX_BUILD_MARKER_FILE);
    assert.equal(buildInfo.buildMode, 'probe-only');
    assert.equal(buildInfo.probeOnly, true);
    assert.equal(gate.pass, true, `gate must pass, failures=${JSON.stringify(gate.failures)}`);
    assert.equal(gate.exitCode, 0);

    const outDir = path.join(tmp, 'out', 'wx');
    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'game.json'), 'utf8'));
    assert.deepEqual(manifest.subpackages, [{ name: 'audit-smoke', root: 'games/audit-smoke' }]);
    const launcherSrc = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    assert.ok(!launcherSrc.includes('App('), 'launcher must not use mini-program App()');
    assert.ok(launcherSrc.includes('loadSubpackage'), 'launcher must trigger subpackage load');
    const bin = fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', 'package.bin'));
    const container = openContainer(new Uint8Array(bin.buffer, bin.byteOffset, bin.byteLength));
    assert.equal(container.magic, 'AIR1');
    assert.ok(fs.existsSync(path.join(outDir, 'games', 'audit-smoke', 'game.js')));
    assert.ok(fs.existsSync(path.join(outDir, WX_BUILD_MARKER_FILE)), 'wx-build marker must be written');

    // 独立复核：既有包体门对产物目录 exit 语义为 PASS（fail 门接入证据）。
    const again = runPackageGate({ dir: outDir });
    assert.equal(again.pass, true);
    assert.equal(again.actual.mainBytes > 0, true);
    assert.equal(again.actual.subpackages.length, 1);
    assert.equal(again.actual.subpackages[0].pass, true);
    const inspection = inspectWxPackageDir(outDir);
    assert.ok(inspection.stats.air1Files.length === 0, '.bin is ir-binary, not .air1 (expected: package.bin keeps .bin)');
  });
});

test('--ir build copies a real AIR1 file into its subpackage', () => {
  withTempDir('audit-wx-build-ir-', (tmp) => {
    const srcDir = path.join(tmp, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    const air1Path = path.join(srcDir, 'my-game.air1');
    fs.writeFileSync(air1Path, buildMinimalAir1BytesForTest({ strings: ['hello-entry'] }));
    const { buildInfo, gate } = buildWxPackage({
      cwd: tmp,
      ir: [air1Path],
      outDir: 'out/wx2',
      probeOnly: true,
    });
    assert.equal(gate.pass, true);
    assert.equal(buildInfo.air1[0].gameId, 'my-game');
    const bin = fs.readFileSync(path.join(tmp, 'out', 'wx2', 'games', 'my-game', 'package.bin'));
    assert.equal(bin.byteLength, buildInfo.air1[0].bytes);
  });
});

test('invalid AIR1 input is rejected before writing (outDir stays absent)', () => {
  withTempDir('audit-wx-build-bad-', (tmp) => {
    const badPath = path.join(tmp, 'bad.air1');
    fs.writeFileSync(badPath, Uint8Array.from([0x00, 0x01, 0x02, 0x03]));
    assert.throws(
      () => buildWxPackage({ cwd: tmp, ir: [badPath], outDir: 'out/bad', probeOnly: true }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_AIR1',
    );
    const outDir = path.join(tmp, 'out', 'bad');
    assert.equal(fs.existsSync(outDir), false, 'no partial artifacts may be written on invalid AIR1');
    const code = runCli(['--ir', badPath, '--probe-only', '--out', 'out/bad'], {
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
      cwd: tmp,
    });
    assert.equal(code, 2);
    assert.equal(fs.existsSync(outDir), false);
  });
});

test('rebuild into same outDir clears stale subpackages', () => {
  withTempDir('audit-wx-build-rebuild-', (tmp) => {
    buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'first-game', outDir: 'out/re', probeOnly: true });
    assert.ok(fs.existsSync(path.join(tmp, 'out', 're', 'games', 'first-game', 'package.bin')));
    const second = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'second-game', outDir: 'out/re', probeOnly: true });
    assert.equal(second.gate.pass, true);
    assert.equal(fs.existsSync(path.join(tmp, 'out', 're', 'games', 'first-game')), false, 'stale subpackage must be removed');
    assert.ok(fs.existsSync(path.join(tmp, 'out', 're', 'games', 'second-game', 'package.bin')));
    const again = runPackageGate({ dir: path.join(tmp, 'out', 're') });
    assert.equal(again.pass, true);
    assert.equal(again.actual.subpackages.length, 1);
  });
});

test('launcher runs in a wx-only vm sandbox without ReferenceError and triggers loadSubpackage', () => {
  withTempDir('audit-wx-build-launcher-', (tmp) => {
    buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/vm', probeOnly: true });
    const src = fs.readFileSync(path.join(tmp, 'out', 'vm', 'game.js'), 'utf8');
    const calls = [];
    const sandbox = {
      console: { log: () => undefined, error: () => undefined },
      module: { exports: {} },
      exports: {},
      wx: {
        loadSubpackage(opts) {
          calls.push(opts.name);
          if (opts && typeof opts.success === 'function') opts.success({});
          return undefined;
        },
      },
    };
    vm.createContext(sandbox);
    assert.doesNotThrow(() => vm.runInContext(src, sandbox));
    assert.deepEqual(calls, ['audit-smoke']);
    // 无 wx 宿主时仅 console/module/exports：也不应抛 ReferenceError。
    const bare = { console: sandbox.console, module: { exports: {} }, exports: {} };
    vm.createContext(bare);
    assert.doesNotThrow(() => vm.runInContext(src, bare));
  });
});

test('P2-1 negative controls: dangerous --out values are refused and nothing is deleted', () => {
  withTempDir('audit-wx-build-guard-', (tmp) => {
    const keepFile = path.join(tmp, 'keep-me.txt');
    const subDir = path.join(tmp, 'sub');
    const keepSub = path.join(subDir, 'important.txt');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(keepFile, 'keep');
    fs.writeFileSync(keepSub, 'important');
    const isInvalidOutDir = (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_OUT_DIR';

    assert.throws(
      () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'probe', outDir: '.', probeOnly: true }),
      isInvalidOutDir,
    );
    assert.throws(
      () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'probe', outDir: '..', probeOnly: true }),
      isInvalidOutDir,
    );
    assert.throws(
      () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'probe', outDir: path.parse(tmp).root, probeOnly: true }),
      isInvalidOutDir,
    );
    assert.equal(fs.readFileSync(keepFile, 'utf8'), 'keep', 'keep-me.txt must survive refused --out .');
    assert.equal(fs.readFileSync(keepSub, 'utf8'), 'important', 'sub/important.txt must survive refused --out .');
    assert.equal(fs.existsSync(path.join(tmp, 'game.json')), false, 'no build artifacts may be written into cwd on refusal');

    // outDir 含有模板输入（自身或祖先）时整单拒绝，源文件不被删。
    const air1Path = path.join(tmp, 'tpl', 'guarded-game.air1');
    fs.mkdirSync(path.dirname(air1Path), { recursive: true });
    fs.writeFileSync(air1Path, buildMinimalAir1BytesForTest());
    assert.throws(
      () => buildWxPackage({ cwd: tmp, ir: [air1Path], outDir: path.dirname(air1Path), probeOnly: true }),
      isInvalidOutDir,
    );
    assert.ok(fs.existsSync(air1Path), 'template input must survive refused --out at its directory');

    const silent = {
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
      cwd: tmp,
    };
    assert.equal(runCli(['--synthetic', '--game', 'probe', '--probe-only', '--out', '.'], silent), 2);
    assert.equal(runCli(['--synthetic', '--game', 'probe', '--probe-only', '--out', '..'], silent), 2);
    assert.equal(fs.readFileSync(keepFile, 'utf8'), 'keep', 'CLI refused --out must not delete files either');
  });
});

test('non-empty unmarked outDir is refused; --force reuses it but preserves unknown files', () => {
  withTempDir('audit-wx-build-force-', (tmp) => {
    const outRel = 'out/reused';
    const outAbs = path.join(tmp, 'out', 'reused');
    fs.mkdirSync(outAbs, { recursive: true });
    fs.writeFileSync(path.join(outAbs, 'user-data.txt'), 'do-not-delete');
    const isInvalidOutDir = (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_OUT_DIR';

    assert.throws(
      () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, probeOnly: true }),
      isInvalidOutDir,
    );
    assert.equal(fs.readFileSync(path.join(outAbs, 'user-data.txt'), 'utf8'), 'do-not-delete', 'refused non-empty dir must keep user files');
    assert.equal(fs.existsSync(path.join(outAbs, 'game.json')), false, 'refused build must not write into the directory');

    const forced = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, force: true, probeOnly: true });
    assert.equal(forced.gate.pass, true);
    assert.equal(fs.readFileSync(path.join(outAbs, 'user-data.txt'), 'utf8'), 'do-not-delete', '--force must preserve unknown files (only known generated entries refresh)');
    assert.ok(fs.existsSync(path.join(outAbs, WX_BUILD_MARKER_FILE)), '--force build must write the marker');

    // 标记后普通重建直接放行，且仍不删未知文件。
    const again = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'second-game', outDir: outRel, probeOnly: true });
    assert.equal(again.gate.pass, true);
    assert.equal(fs.readFileSync(path.join(outAbs, 'user-data.txt'), 'utf8'), 'do-not-delete', 'marked rebuild must still preserve unknown files');
  });
});

test('empty ir array counts as not provided (direct API callers)', () => {
  withTempDir('audit-wx-build-emptyir-', (tmp) => {
    const { gate } = buildWxPackage({ cwd: tmp, ir: [], synthetic: true, gameId: 'audit-smoke', outDir: 'out/empty-ir', probeOnly: true });
    assert.equal(gate.pass, true);
    assert.throws(
      () => buildWxPackage({ cwd: tmp, ir: ['x.air1'], synthetic: true }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_INPUT_MODE',
    );
  });
});

test('mutually exclusive input modes and missing templates dir are usage errors', () => {
  assert.throws(
    () => buildWxPackage({ synthetic: true, ir: ['x.air1'] }),
    (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_INPUT_MODE',
  );
  const silent = { stdout: { write: () => undefined }, stderr: { write: () => undefined } };
  assert.equal(runCli(['--ir', 'x.air1', '--synthetic'], silent), 2);
  assert.equal(runCli(['--ir', 'x.air1', '--templates', 'tpl'], silent), 2);
  assert.equal(runCli(['--templates', 'no-such-dir-xyz'], silent), 2);
});

test('plan rejects empty input and duplicate game ids', () => {
  assert.throws(() => planWxBuild({}), (e) => e.code === 'WX_BUILD_NO_INPUT');
  assert.throws(() => slugFromAir1Path('!!!.air1'), WxBuildError);
  withTempDir('audit-wx-build-dup-', (tmp) => {
    const a = path.join(tmp, 'same.air1');
    const b = path.join(tmp, 'same.air1');
    fs.writeFileSync(a, buildMinimalAir1BytesForTest());
    assert.throws(
      () => planWxBuild({ cwd: tmp, ir: [a, b] }),
      (e) => e.code === 'WX_BUILD_DUPLICATE_GAME_ID',
    );
  });
});

test('CLI default build is the real engine-bundle + canonical core build; unknown option exits 2', () => {
  withTempDir('audit-wx-build-cli-', (tmp) => {
    const chunks = [];
    const streams = {
      stdout: { write: (s) => chunks.push(String(s)) },
      stderr: { write: (s) => chunks.push(String(s)) },
    };
    const code = runCli(['--synthetic', '--game', 'audit-smoke', '--out', 'out/cli'], { ...streams, cwd: tmp });
    assert.equal(code, 0);
    const out = chunks.join('');
    assert.match(out, /PASS/);
    assert.ok(out.includes('build mode: engine-bundle (engine bundle + canonical core)'), out);
    const outDir = path.join(tmp, 'out', 'cli');
    assert.ok(fs.existsSync(path.join(outDir, 'games', 'audit-smoke', 'package.bin')));
    assert.ok(fs.existsSync(path.join(outDir, 'audit-engine', 'game.js')), 'default CLI build bundles the engine');
    assert.equal(fs.existsSync(path.join(outDir, 'audit-wasm', 'audit_core.wasm')), true, 'default CLI build stages the canonical core');
    assert.equal(fs.existsSync(path.join(outDir, 'audit-wasm', 'audit_core.wasm.br')), true, 'default CLI build stages the canonical core brotli twin');
    const bad = runCli(['--nonsense'], { ...streams, cwd: tmp });
    assert.equal(bad, 2);
  });
});

test('CLI --probe-only runs an explicit evidence/test probe build without engine bundle or wasm staging', () => {
  withTempDir('audit-wx-build-cli-probe-', (tmp) => {
    const chunks = [];
    const streams = {
      stdout: { write: (s) => chunks.push(String(s)) },
      stderr: { write: (s) => chunks.push(String(s)) },
    };
    const code = runCli(['--synthetic', '--game', 'audit-smoke', '--probe-only', '--out', 'out/cli-probe'], { ...streams, cwd: tmp });
    assert.equal(code, 0);
    const out = chunks.join('');
    assert.match(out, /PASS/);
    assert.ok(out.includes('build mode: probe-only (explicit evidence/test probe-only build: no engine bundle)'), out);
    const outDir = path.join(tmp, 'out', 'cli-probe');
    assert.equal(fs.existsSync(path.join(outDir, 'audit-engine')), false, 'probe-only build stages no audit-engine subpackage');
    assert.equal(fs.existsSync(path.join(outDir, 'audit-wasm')), false, 'probe-only build stages no audit-wasm subpackage by default');
    assert.ok(fs.existsSync(path.join(outDir, 'games', 'audit-smoke', 'package.bin')));
  });
});

test('parseBuildWxArgs handles = forms and repeated singleton rejection', () => {
  const opts = parseBuildWxArgs(['--ir=foo.air1', '--out=out/x', '--synthetic']);
  assert.equal(opts.outDir, 'out/x');
  assert.throws(() => parseBuildWxArgs(['--out', 'a', '--out', 'b']), /only once/);
  assert.throws(() => parseBuildWxArgs(['--bogus']), /unknown option/);
  // M341: only the array fields wasmSources/wasmUrls remain; the M288
  // single-value wasmSource/wasmUrl compat aliases are retired.
  const dualWasm = parseBuildWxArgs(['--wasm', 'audit_core.wasm', '--wasm', 'audit_core.wasm.br']);
  assert.deepEqual(dualWasm.wasmSources, ['audit_core.wasm', 'audit_core.wasm.br']);
  const singleWasm = parseBuildWxArgs(['--wasm', 'audit_core.wasm', '--wasm-out', 'audit-wasm/audit_core.wasm']);
  assert.deepEqual(singleWasm.wasmSources, ['audit_core.wasm']);
  assert.deepEqual(singleWasm.wasmUrls, ['audit-wasm/audit_core.wasm']);
  for (const gone of ['wasmSource', 'wasmUrl']) {
    assert.equal(Object.prototype.hasOwnProperty.call(singleWasm, gone), false, `M288 compat field ${gone} must be retired`);
  }
  // M341: explicit evidence/test probe-only flag parses to probeOnly:true;
  // default stays false (real engine-bundle + canonical core build) and the
  // flag cannot be combined with engine bundle options.
  assert.equal(parseBuildWxArgs(['--synthetic']).probeOnly, false);
  assert.equal(parseBuildWxArgs(['--synthetic', '--probe-only']).probeOnly, true);
  assert.throws(() => parseBuildWxArgs(['--synthetic', '--probe-only', '--engine-bundle']), /--probe-only.*cannot be combined/);
  assert.throws(() => parseBuildWxArgs(['--synthetic', '--probe-only', '--engine-entry', 'a.mjs']), /--probe-only.*cannot be combined/);
});

test('M326 strict canonical wasm staging allowlist and help text (no legacy two-wasm machinery)', () => {
  assert.deepEqual(WX_BUILD_AUDIT_CORE_WASM_PATHS, {
    core: 'audit-wasm/audit_core.wasm',
    coreBr: 'audit-wasm/audit_core.wasm.br',
  });
  assert.equal(validateWasmUrl('audit-wasm/audit_core.wasm'), 'audit-wasm/audit_core.wasm');
  assert.equal(validateWasmUrl('audit-wasm/audit_core.wasm.br'), 'audit-wasm/audit_core.wasm.br');
  const isCode = (code) => (e) => e instanceof WxBuildError && e.code === code;
  for (const bad of [
    'layout_kernel.wasm',
    'layout_kernel.wasm.br',
    'audit-wasm/audit_layout_kernel.wasm',
    'audit-wasm/audit_font_shaper.wasm',
    'kernel.wasm.br',
    'native/kernel.wasm',
  ]) {
    assert.throws(() => validateWasmUrl(bad), isCode('WX_BUILD_INVALID_WASM_URL'), bad);
  }
  // --legacy-two-wasm is no longer a known CLI option (unknown option usage error).
  assert.throws(() => parseBuildWxArgs(['--synthetic', '--legacy-two-wasm']), /unknown option: --legacy-two-wasm/);

  const usage = usageText();
  assert.ok(usage.includes('audit-wasm/audit_core.wasm'));
  assert.ok(usage.includes('audit-wasm/audit_core.wasm.br'));
  assert.ok(usage.includes('WX_BUILD_INVALID_WASM_URL'));
  assert.ok(usage.includes('strict allowlist'));
  assert.ok(usage.includes('--probe-only'));
  for (const gone of ['--legacy-two-wasm', 'audit_layout_kernel.wasm', 'audit_font_shaper.wasm', 'layout_kernel.wasm']) {
    assert.equal(usage.includes(gone), false, `usage must not mention retired wasm machinery: ${gone}`);
  }

  withTempDir('m326-canonical-wasm-', (tmp) => {
    const legacy = path.join(tmp, 'layout_kernel.wasm');
    fs.writeFileSync(legacy, Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    assert.throws(
      () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/x', probeOnly: true, wasmSources: [legacy] }),
      isCode('WX_BUILD_INVALID_WASM_URL'),
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'x')), false, 'rejected non-canonical wasm source must not create output');
    // M341: retired single-value M288 compat fields are rejected as unknown wasm options.
    for (const legacyOpts of [{ wasmSource: legacy }, { wasmUrl: 'kernel.wasm.br' }]) {
      assert.throws(
        () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/x', ...legacyOpts }),
        isCode('WX_BUILD_INVALID_AUDIT_WASM'),
        JSON.stringify(Object.keys(legacyOpts)),
      );
    }
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'x')), false, 'rejected wasm options must not create output');
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/canonical',
      probeOnly: true,
      stageAuditWasm: true,
    });
    assert.equal(built.gate.pass, true, JSON.stringify(built.gate.failures));
    assert.deepEqual(
      built.buildInfo.wasmFiles.map((f) => f.packagePath).sort(),
      ['audit-wasm/audit_core.wasm', 'audit-wasm/audit_core.wasm.br'],
    );
    assert.equal(built.buildInfo.auditWasm.stagingMode, 'core');
    assert.equal(built.buildInfo.buildMode, 'probe-only');
    assert.deepEqual(Object.keys(built.buildInfo.auditWasm).sort(), ['corePaths', 'stageAuditWasm', 'stagingMode']);
    assert.equal(fs.existsSync(path.join(built.outDir, 'layout_kernel.wasm')), false);
  });
});

test('M326 P2-1: generated subpackage factory strips factory-only engine key before bootGame/createWxEntry', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm326-factory-'));
  try {
    fs.mkdirSync(path.join(tmp, 'engine'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'engine', 'main.mjs'), "export const marker = 'm326-factory';\n");
    const { outDir } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/factory',
      engineEntry: path.join(tmp, 'engine', 'main.mjs'),
    });
    const subSrc = fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', 'game.js'), 'utf8');
    const sandbox = { module: { exports: {} }, exports: {} };
    const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
    vm.runInContext(subSrc, ctx, { filename: 'games/audit-smoke/game.js' });
    const factory = sandbox.module.exports;
    assert.equal(typeof factory, 'function');
    const entryCalls = [];
    const bootCalls = [];
    const fakeEngine = {
      createWxEntry(entryOptions) {
        entryCalls.push(entryOptions);
        return {
          loadSubpackage: (name) => Promise.resolve({ name }),
          bootGame: (name, bootOptions) => {
            bootCalls.push({ name, options: bootOptions });
            return Promise.resolve({ controller: true });
          },
        };
      },
    };
    const wxHost = { marker: 'wx-host' };
    const started = factory({ engine: fakeEngine, wx: wxHost, fontFamily: 'BaseFamily' });
    assert.equal(started.engine, fakeEngine);
    await started.boot({ fontFamily: 'CallFamily', fontAssetPath: 'font.faf1' });
    assert.equal(bootCalls.length, 1);
    assert.equal(bootCalls[0].name, 'audit-smoke');
    assert.equal(bootCalls[0].options.wx, wxHost);
    assert.equal(bootCalls[0].options.fontFamily, 'CallFamily');
    assert.equal(bootCalls[0].options.fontAssetPath, 'font.faf1');
    assert.equal(
      Object.prototype.hasOwnProperty.call(bootCalls[0].options, 'engine'),
      false,
      'factory-only engine key must be stripped before entry.bootGame (M323 strict allowlist)',
    );
    await started.createGame({}).boot({});
    assert.equal(bootCalls.length, 2);
    assert.equal(Object.prototype.hasOwnProperty.call(bootCalls[1].options, 'engine'), false);
    const direct = started.createEntry({ wx: wxHost });
    assert.ok(direct.entry);
    assert.equal(
      Object.prototype.hasOwnProperty.call(entryCalls[0], 'engine'),
      false,
      'factory-only engine key must not leak into createWxEntry options',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test('M437/M341: probe-only evidence build (--probe-only) keeps probe-only behavior (no engine boot/require wiring)', () => {
  withTempDir('audit-wx-build-no-engine-', (tmp) => {
    buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/no-engine', probeOnly: true });
    const outDir = path.join(tmp, 'out', 'no-engine');
    const launcherSrc = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    assert.ok(!launcherSrc.includes('shared/audit-engine.js'), 'no engine bundle path may be referenced');
    assert.ok(!launcherSrc.includes('audit-wx-engine'), 'no engine boot log wiring in probe-only builds');
    assert.ok(!launcherSrc.includes('bootWxAuditEngine'));
    assert.ok(!launcherSrc.includes('require('), 'launcher must not require anything without engine bundle');
    assert.ok(!launcherSrc.includes('globalThis'), 'generated launcher must not reference ES2020 globalThis');
    assert.equal(/\bWebAssembly\b/.test(launcherSrc), false, 'launcher probe must not fall back to the WebAssembly global');
    assert.ok(launcherSrc.includes('WXWebAssembly'), 'launcher probe uses the WeChat WXWebAssembly host only');
    assert.equal(fs.existsSync(path.join(outDir, 'audit-engine')), false, 'probe-only build ships no audit-engine subpackage');
    assert.equal(fs.existsSync(path.join(outDir, 'audit-wasm')), false, 'probe-only build stages no audit-wasm subpackage by default');
    const requireCalls = [];
    const loadCalls = [];
    const sandbox = {
      console: { log: () => undefined, error: () => undefined },
      module: { exports: {} },
      exports: {},
      require(id) { requireCalls.push(id); return {}; },
      wx: {
        loadSubpackage(opts) {
          loadCalls.push(opts.name);
          if (opts && typeof opts.success === 'function') opts.success({});
        },
      },
    };
    vm.createContext(sandbox);
    assert.doesNotThrow(() => vm.runInContext(launcherSrc, sandbox));
    assert.deepEqual(requireCalls, [], 'no engine bundle must not call require even when host exposes require');
    assert.deepEqual(loadCalls, ['audit-smoke']);
  });
});

test('M341: default build is the only real build — engine bundle + canonical core (probe-only retired as production default)', () => {
  withTempDir('audit-wx-build-default-real-', (tmp) => {
    const built = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/real' });
    assert.equal(built.gate.pass, true, JSON.stringify(built.gate.failures));
    assert.equal(built.buildInfo.buildMode, 'engine-bundle');
    assert.equal(built.buildInfo.probeOnly, false);
    assert.equal(built.buildInfo.engineBundle.dest, 'audit-engine/game.js');
    assert.deepEqual(built.buildInfo.subpackages.map((s) => s.name), ['audit-smoke', 'audit-engine', 'audit-wasm']);
    assert.equal(built.buildInfo.auditWasm.stageAuditWasm, true);
    assert.equal(built.buildInfo.auditWasm.stagingMode, 'core');
    assert.deepEqual(
      built.buildInfo.wasmFiles.map((f) => f.packagePath).sort(),
      ['audit-wasm/audit_core.wasm', 'audit-wasm/audit_core.wasm.br'],
    );
    assert.equal(built.buildInfo.auditCore.validated, true);
    const launcherSrc = fs.readFileSync(path.join(built.outDir, 'game.js'), 'utf8');
    assert.ok(launcherSrc.includes('audit-engine'));
    assert.ok(launcherSrc.includes('bootWxAuditEngine'));
    assert.ok(launcherSrc.includes('[audit-wx-build]'), 'L3 evidence probe lines remain in the default launcher');
    assert.equal(launcherSrc.includes('globalThis'), false, 'launcher must stay ES2018 without globalThis');
    assert.equal(/\bWebAssembly\b/.test(launcherSrc), false, 'launcher probe must use WXWebAssembly only');
    const subSrc = fs.readFileSync(path.join(built.outDir, 'games', 'audit-smoke', 'game.js'), 'utf8');
    assert.ok(subSrc.includes('__AUDIT_WX_AIR_ENGINE__'));
    assert.equal(subSrc.includes('globalThis'), false, 'subpackage factory must stay ES2018 without globalThis');
    assert.ok(fs.existsSync(path.join(built.outDir, 'audit-engine', 'game.js')));
  });
});

test('M341 build mode guards: probe-only is explicit only; incompatible options fail closed before writing', () => {
  withTempDir('audit-wx-build-mode-guards-', (tmp) => {
    const isMode = (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_BUILD_MODE';
    const isWasm = (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_AUDIT_WASM';
    for (const [extra, check] of [
      [{ probeOnly: true, engineBundle: true }, isMode],
      [{ probeOnly: true, engineEntry: 'engine/main.mjs' }, isMode],
      [{ engineBundle: false }, isMode],
      [{ probeOnly: 'yes' }, isMode],
      [{ stageAuditWasm: false }, isWasm],
      [{ stageAuditWasm: 'never' }, isWasm],
      [{ engineBundle: true, stageAuditWasm: false }, isWasm],
      [{ wasmSource: 'host/audit_core.wasm' }, isWasm],
      [{ wasmUrl: 'audit-wasm/audit_core.wasm' }, isWasm],
    ]) {
      assert.throws(
        () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/guarded', ...extra }),
        check,
        JSON.stringify(extra),
      );
      assert.equal(fs.existsSync(path.join(tmp, 'out', 'guarded')), false, `rejected options ${JSON.stringify(extra)} must not create output`);
    }
    const streams = { stdout: { write: () => undefined }, stderr: { write: () => undefined } };
    assert.equal(runCli(['--synthetic', '--probe-only', '--engine-bundle'], { ...streams, cwd: tmp }), 2);
    assert.equal(fs.existsSync(path.join(tmp, 'out')), false);
  });
});

test('package budget: normal subpackage is uncapped (5 MiB passes) and total >30 MiB fails the gate (ADR-029)', () => {
  withTempDir('audit-wx-build-big-', (tmp) => {
    const { outDir } = (() => {
      const r = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/big', probeOnly: true });
      return { outDir: r.outDir };
    })();
    const pad = path.join(outDir, 'games', 'audit-smoke', 'pad.bin');
    fs.writeFileSync(pad, Buffer.alloc(5 * 1024 * 1024, 0x61));
    const okGate = runPackageGate({ dir: outDir });
    assert.equal(okGate.pass, true, '5 MiB normal subpackage must pass (no per-package cap)');
    assert.equal(okGate.failures.some((f) => f.code === 'SUBPACKAGE_BUDGET_OVER_LIMIT'), false);

    fs.writeFileSync(pad, Buffer.alloc(31 * 1024 * 1024, 0x61));
    const gate = runPackageGate({ dir: outDir });
    assert.equal(gate.pass, false, 'total >30 MiB must FAIL the official total cap');
    assert.equal(gate.exitCode, 1);
    assert.ok(gate.failures.some((f) => f.code === 'TOTAL_PACKAGE_OVER_LIMIT'));
  });
});
