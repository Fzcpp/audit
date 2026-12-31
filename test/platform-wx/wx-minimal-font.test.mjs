// M478: build-wx 构建期生成式探针字体（--probe-font minimal）。
// 纯 Node（L1-static-file-bytes-only / L1-static-host-shim）：
// - tools/wx-build/minimal-font.mjs 生成确定性 400 B 最小合法 TTF（与
//   test/air-font/fixture.mjs 逐字节相同），自有 FontShaper wasm
//   openFont/getAdvance 实测可解析；
// - build-wx --probe-font minimal 写入 fonts/minimal.ttf，走既有 fontAsset
//   目标路径守卫与 copiedAssets {kind:'font'} 记录，launcher FONT_PATH /
//   probe loadFont 行保持原格式；
// - 默认关闭（--font 语义/FONT_PATH/探针行不变）、与 --font 冲突报错、非法
//   variant/路径在 plan 阶段拒绝且旧产物不动。
// 边界：launcher vm 沙箱只证明启动器把 fonts/minimal.ttf 传给 wx.loadFont 并原样
// 打印宿主返回的非空 family；微信 wx.loadFont（L3 模拟器 / L4 真机）是否接受该
// 最小 TTF 未证实，不在本测试断言范围内。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { createFontShaperAsync } from '../../src/air-font/font-shaper.mjs';
import { buildMinimalTtf as buildFixtureMinimalTtf } from '../air-font/fixture.mjs';
import { PROBE_FONT_VARIANTS, buildMinimalTtf, buildProbeFont } from '../../tools/wx-build/minimal-font.mjs';
import {
  WX_BUILD_MARKER_FILE,
  WxBuildError,
  buildWxPackage,
  parseBuildWxArgs,
  runCli,
  usageText,
  validateProbeFontOption,
} from '../../tools/wx-build/build-wx.mjs';
import {
  inspectWxPackageDir,
  runPackageGate,
} from '../../tools/wx-package-gate/package-gate.mjs';
import { WX_ENTRY_AUDIT_CORE_WASM_PATHS } from '../../src/platform/wx/wx-entry.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FONT_SHAPER_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');
const CORE_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const CORE_BR_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm.br');
const ARIAL_FONT_BYTES = 1045956;
const MAIN_PACKAGE_WARNING_BYTES = Math.floor(3.8 * 1024 * 1024);

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function closeTo(actual, expected, eps = 1e-4) {
  assert.ok(Math.abs(actual - expected) < eps, `expected ${actual} to be close to ${expected} (eps ${eps})`);
}

function runLauncherSandbox(outDir, { loadFontImpl }) {
  const src = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
  const air1 = fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', 'package.bin'));
  const logs = [];
  const fontCalls = [];
  const sandbox = {
    console: { log: (m) => logs.push(String(m)), error: (m) => logs.push(`ERR ${String(m)}`) },
    module: { exports: {} },
    exports: {},
    wx: {
      loadSubpackage(opts) {
        if (opts && typeof opts.success === 'function') opts.success({});
      },
      getFileSystemManager() {
        return {
          readFileSync(p) {
            if (p === 'games/audit-smoke/package.bin') return new Uint8Array(air1);
            throw new Error(`no such file ${p}`);
          },
        };
      },
      loadFont(p) {
        fontCalls.push(p);
        return loadFontImpl(p);
      },
      createCanvas() {
        return { getContext: () => ({ measureText: (t) => ({ width: String(t).length * 8 }) }) };
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return { logs, fontCalls, src };
}

test('M478 minimal probe font: pure-JS deterministic 400 B sfnt byte-identical to the font-shaper fixture', () => {
  const a = buildMinimalTtf();
  const b = buildMinimalTtf();
  const c = buildProbeFont('minimal');
  assert.ok(a instanceof Uint8Array);
  assert.ok(a.byteLength >= 400 && a.byteLength <= 600, `generated minimal TTF must stay in the 400-600 B band, got ${a.byteLength}`);
  assert.equal(a.byteLength, 400);
  assert.deepEqual(Buffer.from(a), Buffer.from(b), 'two generations must be byte-identical');
  assert.equal(sha256(a), sha256(b), 'two generations must produce the same sha256');
  assert.deepEqual(Buffer.from(c), Buffer.from(a), "buildProbeFont('minimal') must equal buildMinimalTtf()");
  assert.deepEqual(
    Buffer.from(a),
    Buffer.from(buildFixtureMinimalTtf()),
    'tools/wx-build/minimal-font.mjs must stay byte-identical to test/air-font/fixture.mjs',
  );

  // sfnt 目录：0x00010000 + 8 表（cmap/glyf/head/hhea/hmtx/kern/loca/maxp，按 tag 排序）。
  const dv = new DataView(a.buffer, a.byteOffset, a.byteLength);
  assert.equal(dv.getUint32(0), 0x00010000);
  const numTables = dv.getUint16(4);
  assert.equal(numTables, 8);
  const tags = [];
  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;
    const tag = String.fromCharCode(a[rec], a[rec + 1], a[rec + 2], a[rec + 3]);
    const off = dv.getUint32(rec + 8);
    const len = dv.getUint32(rec + 12);
    assert.ok(off + len <= a.byteLength, `table ${tag} must stay inside the generated bytes`);
    tags.push(tag);
  }
  assert.deepEqual(tags, ['cmap', 'glyf', 'head', 'hhea', 'hmtx', 'kern', 'loca', 'maxp']);

  assert.deepEqual(PROBE_FONT_VARIANTS, ['minimal']);
  assert.equal(validateProbeFontOption(undefined), null, 'default off');
  assert.equal(validateProbeFontOption(null), null, 'default off');
  assert.equal(validateProbeFontOption('minimal'), 'minimal');
  assert.throws(() => validateProbeFontOption('huge'), (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_PROBE_FONT');
  assert.throws(() => validateProbeFontOption(''), (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_PROBE_FONT');
  assert.throws(() => buildProbeFont('huge'), /unknown probe font variant/);
});

test('M478 minimal probe font is accepted by FontShaper openFont/getAdvance (audit_font_shaper.wasm)', async () => {
  const wasmBytes = fs.readFileSync(FONT_SHAPER_WASM_PATH);
  assert.ok(wasmBytes.byteLength > 1000, 'committed audit_font_shaper.wasm must exist');
  const shaper = await createFontShaperAsync({ wasmBytes: new Uint8Array(wasmBytes) });
  const meta = shaper.openFont(buildProbeFont('minimal'), { fontSizePx: 16 });
  assert.equal(meta.unitsPerEm, 1000);
  assert.equal(meta.fontSizePx, 16);
  assert.ok(Number.isInteger(meta.fontHash) && meta.fontHash >= 0 && meta.fontHash <= 0xffffffff);
  closeTo(shaper.getAdvance('A'), 9.6);
  closeTo(shaper.getAdvance(86), 9.92);
  closeTo(shaper.getAdvance(0x4e00), 16.0);
  closeTo(shaper.getAdvance(0x1f600), 8.0);
});

test('M478 --probe-font minimal writes the generated TTF, records copiedAssets kind=font, keeps launcher probe line', () => {
  withTempDir('audit-wx-probe-minimal-font-', (tmp) => {
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/probe-font',
      probeOnly: true,
      probeFont: 'minimal',
    });
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    const outDir = path.join(tmp, 'out', 'probe-font');
    const generated = buildMinimalTtf();
    const written = fs.readFileSync(path.join(outDir, 'fonts', 'minimal.ttf'));
    assert.deepEqual(written, Buffer.from(generated), 'packaged font bytes must be the deterministic generated TTF');
    assert.equal(written.byteLength, 400);
    assert.ok(built.buildInfo.files.includes('fonts/minimal.ttf'));

    assert.deepEqual(built.buildInfo.assets, [{
      kind: 'font',
      source: '(generated:minimal)',
      dest: 'fonts/minimal.ttf',
      bytes: 400,
    }]);
    assert.deepEqual(built.buildInfo.probeFont, {
      variant: 'minimal',
      dest: 'fonts/minimal.ttf',
      bytes: 400,
      sha256: sha256(generated),
    });
    assert.deepEqual(built.buildInfo.assets.filter((a) => a.kind === 'font').map((a) => a.bytes), [400]);

    const launcher = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    assert.ok(launcher.includes('var FONT_PATH = "fonts/minimal.ttf";'), 'launcher must embed the generated font package path');

    // vm 沙箱：启动器以包内路径调用 wx.loadFont 并打印返回的 family。
    // 注意：family 是假宿主返回的固定串——只证明启动器接线与日志格式，
    // 不证明真实微信 wx.loadFont（L3/L4）会接受该最小 TTF。
    const { logs, fontCalls } = runLauncherSandbox(outDir, { loadFontImpl: () => 'minimal-host-family' });
    assert.deepEqual(fontCalls, ['fonts/minimal.ttf'], 'launcher must pass the packaged generated font path to wx.loadFont');
    assert.ok(logs.some((l) => l === '[audit-wx-build] probe loadFont family=minimal-host-family'),
      `probe loadFont family line missing: ${logs.join(' | ')}`);

    // --font-out 覆盖目标路径仍走同一路径守卫与 copiedAssets 记录。
    const over = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/probe-font-custom',
      probeOnly: true,
      probeFont: 'minimal',
      fontPath: 'fonts/custom.ttf',
    });
    assert.equal(over.gate.pass, true);
    assert.ok(fs.existsSync(path.join(tmp, 'out', 'probe-font-custom', 'fonts', 'custom.ttf')));
    assert.deepEqual(over.buildInfo.assets.map((a) => ({ kind: a.kind, dest: a.dest, bytes: a.bytes })), [
      { kind: 'font', dest: 'fonts/custom.ttf', bytes: 400 },
    ]);
    assert.ok(fs.readFileSync(path.join(tmp, 'out', 'probe-font-custom', 'game.js'), 'utf8').includes('var FONT_PATH = "fonts/custom.ttf";'));
  });
});

test('M478 default off regression (explicit probe-only build): no generated font without --probe-font; --font host copy semantics unchanged', () => {
  assert.equal(parseBuildWxArgs(['--synthetic']).probeFont, null, 'default off');
  const parsed = parseBuildWxArgs(['--synthetic', '--probe-font', 'minimal']);
  assert.equal(parsed.probeFont, 'minimal');
  assert.equal(parseBuildWxArgs(['--synthetic', '--probe-font=minimal', '--font-out', 'fonts/custom.ttf']).fontPath, 'fonts/custom.ttf');
  assert.throws(() => parseBuildWxArgs(['--synthetic', '--probe-font', 'minimal', '--probe-font', 'minimal']), /only once/);
  assert.match(usageText(), /--probe-font minimal/);

  withTempDir('audit-wx-probe-minimal-font-default-', (tmp) => {
    const def = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/default', probeOnly: true });
    assert.equal(def.gate.pass, true);
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'default', 'fonts')), false, 'default build must not create any font asset');
    assert.deepEqual(def.buildInfo.assets, []);
    assert.equal(def.buildInfo.probeFont, undefined);
    const launcher = fs.readFileSync(path.join(tmp, 'out', 'default', 'game.js'), 'utf8');
    assert.ok(launcher.includes('var FONT_PATH = null;'), 'default launcher keeps FONT_PATH = null');
    const { logs, fontCalls } = runLauncherSandbox(path.join(tmp, 'out', 'default'), { loadFontImpl: () => 'unused' });
    assert.equal(fontCalls.length, 0, 'default build must not call wx.loadFont');
    assert.ok(logs.some((l) => l.includes('probe loadFont skipped: no font asset in package')));

    // 既有 --font 宿主拷入语义不变：FONT_PATH=包内路径、copiedAssets 记相对宿主路径。
    const host = path.join(tmp, 'probe.ttf');
    fs.writeFileSync(host, Uint8Array.from([0x00, 0x01, 0x00, 0x00, 0x42]));
    const withHost = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/host-font', probeOnly: true, fontSource: host });
    assert.equal(withHost.gate.pass, true);
    assert.deepEqual(withHost.buildInfo.assets, [{ kind: 'font', source: 'probe.ttf', dest: 'fonts/probe.ttf', bytes: 5 }]);
    assert.equal(withHost.buildInfo.probeFont, undefined);
    assert.ok(fs.readFileSync(path.join(tmp, 'out', 'host-font', 'game.js'), 'utf8').includes('var FONT_PATH = "fonts/probe.ttf";'));
  });
});

test('M478 --probe-font conflicts with --font, rejects unknown variants and path-guarded destinations before clean', () => {
  const isCode = (code) => (e) => e instanceof WxBuildError && e.code === code;

  assert.throws(() => parseBuildWxArgs(['--synthetic', '--probe-font', 'minimal', '--font', 'f.ttf']), /--probe-font cannot be combined with --font/);
  assert.throws(() => parseBuildWxArgs(['--synthetic', '--font', 'f.ttf', '--probe-font', 'minimal']), /--probe-font cannot be combined with --font/);
  assert.throws(() => parseBuildWxArgs(['--synthetic', '--probe-font=minimal', '--font=f.ttf']), /--probe-font cannot be combined with --font/);

  withTempDir('audit-wx-probe-minimal-font-guards-', (tmp) => {
    const outRel = 'out/keep';
    const outAbs = path.join(tmp, 'out', 'keep');
    const first = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, probeOnly: true });
    assert.equal(first.gate.pass, true);
    const snap = {
      'game.js': fs.readFileSync(path.join(outAbs, 'game.js'), 'utf8'),
      'game.json': fs.readFileSync(path.join(outAbs, 'game.json'), 'utf8'),
      [WX_BUILD_MARKER_FILE]: fs.readFileSync(path.join(outAbs, WX_BUILD_MARKER_FILE), 'utf8'),
    };
    const beforeBin = fs.readFileSync(path.join(outAbs, 'games', 'audit-smoke', 'package.bin'));
    const assertUnchanged = (label) => {
      for (const [name, bytes] of Object.entries(snap)) {
        assert.equal(fs.readFileSync(path.join(outAbs, name), 'utf8'), bytes, `${name} changed after ${label}`);
      }
      assert.deepEqual(fs.readFileSync(path.join(outAbs, 'games', 'audit-smoke', 'package.bin')), beforeBin, `package.bin changed after ${label}`);
      assert.equal(fs.existsSync(path.join(outAbs, 'fonts')), false, `generated font leaked into previous build after ${label}`);
    };

    const host = path.join(tmp, 'probe.ttf');
    fs.writeFileSync(host, Uint8Array.from([0x00, 0x01, 0x00, 0x00, 0x42]));
    const cases = [
      [{ probeFont: 'huge' }, 'WX_BUILD_INVALID_PROBE_FONT'],
      [{ probeFont: 42 }, 'WX_BUILD_INVALID_PROBE_FONT'],
      [{ probeFont: 'minimal', fontSource: host }, 'WX_BUILD_INVALID_PROBE_FONT_CONFLICT'],
      [{ probeFont: 'minimal', fontPath: '../secret.ttf' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ probeFont: 'minimal', fontPath: '/fonts/ui.ttf' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ probeFont: 'minimal', fontPath: 'game.js' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ probeFont: 'minimal', fontPath: 'game.json' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ probeFont: 'minimal', fontPath: 'project.config.json' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ probeFont: 'minimal', fontPath: WX_BUILD_MARKER_FILE }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ probeFont: 'minimal', fontPath: 'games/audit-smoke/package.bin' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ probeFont: 'minimal', fontPath: 'shared/ui.ttf' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ probeFont: 'minimal', fontPath: 'fonts/.. ./x.ttf' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ probeFont: 'minimal', fontPath: 'fonts/x.ttf ' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ probeFont: 'minimal', fontPath: 'fonts/con.ttf' }, 'WX_BUILD_INVALID_FONT_PATH'],
    ];
    for (const [extra, code] of cases) {
      assert.throws(
        () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, ...extra }),
        isCode(code),
        `expected ${code} for ${JSON.stringify(extra)}`,
      );
      assertUnchanged(code);
    }

    // CLI：冲突与未知 variant 都以 usage error（exit 2）结束，不创建输出目录。
    const run = (argv) => {
      const chunks = [];
      const code = runCli(argv, {
        cwd: tmp,
        stdout: { write: (s) => chunks.push(String(s)) },
        stderr: { write: (s) => chunks.push(String(s)) },
      });
      return { code, output: chunks.join('') };
    };
    const conflictCli = run(['--synthetic', '--probe-font', 'minimal', '--font', host, '--out', 'out/cli-conflict']);
    assert.equal(conflictCli.code, 2, conflictCli.output);
    assert.match(conflictCli.output, /--probe-font cannot be combined with --font/);
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'cli-conflict')), false);
    const badVariantCli = run(['--synthetic', '--probe-font', 'huge', '--out', 'out/cli-bad-variant']);
    assert.equal(badVariantCli.code, 2, badVariantCli.output);
    assert.match(badVariantCli.output, /WX_BUILD_INVALID_PROBE_FONT/);
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'cli-bad-variant')), false);
  });
});

test('M478/M1491/M186 CLI --probe-font minimal: synthetic single-core engine-bundle package gate PASS, tiny main launcher, ~1.046 MB below host arial.ttf', () => {
  withTempDir('audit-wx-probe-minimal-font-budget-', (tmp) => {
    const outAbs = path.join(tmp, 'out', 'cli-probe');
    const chunks = [];
    const code = runCli(
      [
        '--synthetic', '--game', 'audit-smoke',
        '--probe-font', 'minimal',
        '--engine-bundle',
        '--out', outAbs,
      ],
      {
        cwd: AUDIT_ROOT,
        stdout: { write: (s) => chunks.push(String(s)) },
        stderr: { write: (s) => chunks.push(String(s)) },
      },
    );
    const output = chunks.join('');
    assert.equal(code, 0, output);
    assert.match(output, /\[wx-build\] package gate: PASS \(exitCode=0\)/);
    const m = output.match(/main=(\d+) B total=(\d+) B/);
    assert.ok(m, `gate summary missing in CLI output: ${output}`);
    const mainBytes = Number(m[1]);
    const totalBytes = Number(m[2]);
    assert.ok(mainBytes > 0 && totalBytes > mainBytes);
    assert.ok(mainBytes < MAIN_PACKAGE_WARNING_BYTES, `probe-font package main ${mainBytes} B must stay under the 3.8 MiB warning line`);
    // M1491 Phase E canonical layout: the main package ships only the tiny
    // launcher + game.json/project.config.json/marker + the 400 B probe font
    // (measured main ≈ 18 KB); the shared engine bundle lives in the
    // `audit-engine` subpackage and the unified core (+ .wasm.br twin) in
    // `audit-wasm`. The tight <200 KB bound catches any multi-MB engine bundle
    // regressing into main.
    assert.ok(mainBytes < 200_000, `probe-font package main ${mainBytes} B must stay tiny (<200 KB launcher-only main package)`);
    assert.equal(fs.readFileSync(path.join(outAbs, 'fonts', 'minimal.ttf')).byteLength, 400);
    assert.ok(fs.readFileSync(path.join(outAbs, 'game.js'), 'utf8').includes('var FONT_PATH = "fonts/minimal.ttf";'));
    assert.equal(fs.existsSync(path.join(outAbs, 'shared', 'audit-engine.js')), false, 'legacy shared/audit-engine.js must not exist');
    assert.equal(fs.existsSync(path.join(outAbs, 'audit_layout_kernel.wasm')), false, 'wasm must not be staged in main');
    assert.equal(fs.existsSync(path.join(outAbs, 'audit_font_shaper.wasm')), false, 'wasm must not be staged in main');
    assert.equal(fs.existsSync(path.join(outAbs, 'audit_core.wasm')), false, 'core wasm must not be staged in main');
    assert.ok(fs.existsSync(path.join(outAbs, 'audit-engine', 'game.js')), 'engine bundle must live in audit-engine subpackage');
    const coreBytes = fs.readFileSync(CORE_WASM_PATH);
    const coreBrBytes = fs.readFileSync(CORE_BR_WASM_PATH);
    for (const [canonical, distBytes] of [
      [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, coreBytes],
      [WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr, coreBrBytes],
    ]) {
      const disk = fs.readFileSync(path.join(outAbs, canonical));
      assert.equal(disk.byteLength, distBytes.byteLength, `${canonical} bytes must match dist`);
      assert.equal(sha256(disk), sha256(distBytes), `${canonical} sha256 must match dist`);
    }
    assert.equal(fs.existsSync(path.join(outAbs, 'audit-wasm', 'audit_layout_kernel.wasm')), false, 'retired layout kernel must not be staged');
    assert.equal(fs.existsSync(path.join(outAbs, 'audit-wasm', 'audit_font_shaper.wasm')), false, 'retired font shaper must not be staged');
    // Independent directory inspection: gate PASS + per-package budgets green
    // (main / audit-engine / audit-wasm all within their real limits). The
    // legacy gate audit-placement check only knows layout/font canonical paths,
    // so the core-only package leaves it disabled; build-wx validates the
    // unified core pair fail-closed itself (tracked out-of-scope via finding).
    const inspected = inspectWxPackageDir(outAbs);
    const gate = runPackageGate({ dir: outAbs });
    assert.equal(gate.pass, true, JSON.stringify(gate.failures));
    assert.equal(gate.auditWasmPlacement.enabled, false);
    assert.equal(inspected.manifest.subpackageCount, 3);
    const engineSub = gate.actual.allSubpackages.find((s) => s.root === 'audit-engine');
    const wasmSub = gate.actual.allSubpackages.find((s) => s.root === 'audit-wasm');
    const gameSub = gate.actual.allSubpackages.find((s) => s.root === 'games/audit-smoke');
    for (const sub of [engineSub, wasmSub, gameSub]) {
      assert.ok(sub, 'missing subpackage in gate accounting');
      assert.equal(sub.pass, true, `normal subpackage ${sub.root} is uncapped and must pass (${sub.bytes})`);
      assert.equal(sub.limitBytes, null, 'normal subpackage has no per-package cap after ADR-029');
      assert.equal(sub.overBy, 0);
    }
    assert.equal(engineSub.bytes, fs.statSync(path.join(outAbs, 'audit-engine', 'game.js')).size);
    assert.ok(wasmSub.bytes >= coreBytes.byteLength + coreBrBytes.byteLength);
    assert.equal(gate.actual.mainBytes, mainBytes);
    assert.equal(gate.actual.totalBytes, totalBytes);
    assert.ok(gate.actual.mainBytes <= gate.limits.mainBytes);

    // 同口径 A/B：仅字体换成 1,045,956 B 的宿主 arial.ttf（与 M460/M472 探针 pack 同尺寸），
    // 其余输入相同（host 臂同样走 M475 默认 minify），差值应约等于字体字节差（±2 B 来自 FONT_PATH 字符串长度）。
    const arialHost = path.join(tmp, 'arial.ttf');
    fs.writeFileSync(arialHost, Buffer.alloc(ARIAL_FONT_BYTES));
    const hostBuilt = buildWxPackage({
      cwd: AUDIT_ROOT,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: path.join(tmp, 'out', 'host-arial'),
      fontSource: arialHost,
      engineEntry: 'tools/wx-build/engine-entry.mjs',
    });
    assert.equal(hostBuilt.gate.pass, true, `host-font package gate must pass: ${JSON.stringify(hostBuilt.gate.failures)}`);
    assert.equal(hostBuilt.buildInfo.engineBundle.dest, 'audit-engine/game.js');
    assert.deepEqual(
      hostBuilt.buildInfo.wasmFiles.map((f) => f.packagePath),
      [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr],
    );
    for (const entry of hostBuilt.buildInfo.wasmFiles) {
      const disk = fs.readFileSync(path.join(hostBuilt.outDir, entry.packagePath));
      assert.equal(disk.byteLength, entry.bytes);
      assert.equal(sha256(disk), entry.sha256);
    }
    const hostMain = hostBuilt.gate.actual.mainBytes;
    const saved = hostMain - mainBytes;
    assert.ok(
      saved > 1_000_000 && saved < 1_100_000,
      `generated probe font should save ~1.046 MB of main package bytes; measured ${saved} B (host ${hostMain} B vs probe ${mainBytes} B)`,
    );
    assert.ok(hostMain < 2_000_000, `host arial main package ${hostMain} B must stay far below the 4 MiB limit`);
  });
});
