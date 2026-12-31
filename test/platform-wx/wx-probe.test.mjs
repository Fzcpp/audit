// M288: L3 探针（wx-entry runL3Probe + tools/wx-build 生成启动器内联探针）
// 纯 Node 单测（L1-static-host-shim 口径）：只断言日志格式/报告结构/AIR1
// 读取与能力触达形态，不证明微信模拟器（L3）或真机（L4）结论。
// R2 增补：workers/wasmUrl/font 校验前置（非法值不清空旧产物）、--wasm/--font
// 宿主文件拷入包并校验存在、loadFont 无资产时 skipped（不再无条件 ENOENT）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { PROBE_LOG_PREFIX, WX_ENTRY_AUDIT_CORE_WASM_PATHS, createWxEntry } from '../../src/platform/wx/wx-entry.mjs';
import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';
import {
  WX_BUILD_MARKER_FILE,
  WxBuildError,
  buildWxPackage,
  parseBuildWxArgs,
  validateFontPath,
  validateWasmUrl,
  validateWorkersOption,
} from '../../tools/wx-build/build-wx.mjs';
import { buildMinimalAir1BytesForTest } from './helpers.mjs';
import { CORE_WASM_RELATIVE_PATH } from '../../src/air-kernel-core/core-loader.mjs';

const AIR1_LOG_RE = /^\[audit-wx-build\] air1 sections=\d+ bytes=\d+ pool=ok poolCount=\d+ name=\S+$/m;
const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CORE_WASM_PATH = path.join(AUDIT_ROOT, ...CORE_WASM_RELATIVE_PATH.split('/'));
const CORE_BR_WASM_PATH = `${CORE_WASM_PATH}.br`;

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function makeProbeEnv(extra = {}) {
  const air1 = buildMinimalAir1BytesForTest();
  const { wx } = createWxEnv({
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    files: {
      'games/audit-smoke/package.bin': air1,
      'fonts/ui.ttf': Uint8Array.from([0, 1, 0, 0]),
      ...extra.files,
    },
  });
  const entry = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
  });
  return { wx, entry, air1 };
}

test('runL3Probe logs air1 section/bytes/pool and reports structured fields', async () => {
  const { entry } = makeProbeEnv();
  await entry.loadSubpackage('audit-smoke');
  const seen = [];
  const report = entry.runL3Probe('audit-smoke', { log: (l) => seen.push(l) });
  assert.equal(report.air1.status, 'ok');
  assert.equal(report.air1.sections, 2);
  assert.ok(report.air1.bytes > 0);
  assert.equal(report.air1.pool, 'ok');
  assert.equal(report.air1.poolCount, 1);
  assert.ok(seen.some((l) => AIR1_LOG_RE.test(l)), `air1 log line missing: ${seen.join(' | ')}`);
  // wasm/loadFont 无资产 → skipped（不伪造 ok，更不凭空路径调用 loadFont，
  // R2 P2-3）；canvas2d 走 shim getContext('2d') + measureText → ok。
  assert.equal(report.wasm.status, 'skipped');
  assert.equal(report.loadFont.status, 'skipped');
  assert.equal(report.canvas2d.status, 'ok');
  assert.ok(seen.some((l) => l.includes('probe wasm skipped')));
  assert.ok(seen.some((l) => l.includes('probe loadFont skipped: no font asset in package')));
  assert.ok(seen.some((l) => l.includes('probe canvas2d ok measure=')));
});

test('runL3Probe loadFont is gated on explicit fontPath (null on missing file, invalid on .. path)', async () => {
  const { entry } = makeProbeEnv();
  await entry.loadSubpackage('audit-smoke');

  const missing = entry.runL3Probe('audit-smoke', { log: () => undefined, fontPath: 'fonts/no-such.ttf' });
  assert.equal(missing.loadFont.status, 'null', 'explicit fontPath with no file in host fs → null (wx.loadFont real call)');

  const bad = entry.runL3Probe('audit-smoke', { log: () => undefined, fontPath: '../secret.ttf' });
  assert.equal(bad.loadFont.status, 'invalid', '.. font path must be rejected without calling wx.loadFont');
});

test('runL3Probe with seeded font reports ok family and stable log format', async () => {
  const { entry } = makeProbeEnv();
  await entry.loadSubpackage('audit-smoke');
  const seen = [];
  const report = entry.runL3Probe('audit-smoke', { log: (l) => seen.push(l), fontPath: 'fonts/ui.ttf' });
  assert.equal(report.loadFont.status, 'ok');
  assert.ok(typeof report.loadFont.family === 'string' && report.loadFont.family.length > 0);
  assert.ok(seen.some((l) => new RegExp(`^\\[audit-wx-build\\] probe loadFont family=${report.loadFont.family}$`).test(l)));
});

test('runL3Probe never throws when subpackage is not loaded or host lacks APIs', () => {
  const { entry } = makeProbeEnv();
  // 未 load：AIR1 读取应失败但探针整体不抛错，其余能力项照常触达。
  const report = entry.runL3Probe('audit-smoke', { log: () => undefined });
  assert.equal(report.air1.status, 'error');
  assert.equal(report.canvas2d.status, 'ok');

  // 空 wx 宿主：loadFont/canvas2d unavailable，AIR1 error，仍不抛错。
  // wasm 项：wx-entry 优先读全局 WXWebAssembly/WebAssembly（Node 下后者存在），
  // 本机无 wasmUrl 时诚实报 skipped 而非伪造 unavailable。
  const bare = createWxEntry({ wx: {}, subpackages: [{ name: 's', root: 'games/s' }] });
  const r2 = bare.runL3Probe('s', { log: () => undefined, wasmUrl: 'kernel.wasm', wxWebAssembly: {} });
  assert.equal(r2.wasm.status, 'unavailable');
  assert.equal(r2.loadFont.status, 'unavailable');
  assert.equal(r2.canvas2d.status, 'unavailable');
});

test('runL3Probe wasm path: invalid suffix and fake host ok/error branches', async () => {
  const { entry } = makeProbeEnv();
  await entry.loadSubpackage('audit-smoke');
  const silent = () => undefined;

  const bad = entry.runL3Probe('audit-smoke', { log: silent, wasmUrl: 'layout_kernel.wasm?v=1' });
  assert.equal(bad.wasm.status, 'invalid');

  const okHost = { instantiate: (p) => Promise.resolve({ instance: { exports: { audit_step: () => 0 } } }) };
  const ok = entry.runL3Probe('audit-smoke', { log: silent, wasmUrl: 'kernel.wasm.br', wxWebAssembly: okHost });
  assert.equal(ok.wasm.status, 'pending');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ok.wasm.status, 'ok');
  assert.deepEqual(ok.wasm.exports, ['audit_step']);
  assert.ok(ok.lines.some((l) => l.includes('probe wasm instantiate ok: kernel.wasm.br')));

  const errHost = { instantiate: () => Promise.reject(new Error('only support file type .wasm or .wasm.br')) };
  const failed = entry.runL3Probe('audit-smoke', { log: silent, wasmUrl: 'kernel.wasm', wxWebAssembly: errHost });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(failed.wasm.status, 'error');
  assert.match(failed.wasm.message, /only support file type/);

  const traversal = entry.runL3Probe('audit-smoke', { log: silent, wasmUrl: '../kernel.wasm' });
  assert.equal(traversal.wasm.status, 'invalid', '.. wasm path must be invalid, not instantiated');
});

test('generated probe-only launcher probe logs air1/loadFont/canvas2d in a full wx host, wasm+font skipped without assets', () => {
  withTempDir('audit-wx-probe-launcher-', (tmp) => {
    buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/probe', probeOnly: true });
    const outDir = path.join(tmp, 'out', 'probe');
    const src = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    const air1 = fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', 'package.bin'));
    const logs = [];
    let loadFontCalls = 0;
    const files = new Map([['games/audit-smoke/package.bin', new Uint8Array(air1)]]);
    const sandbox = {
      console: { log: (m) => logs.push(String(m)), error: (m) => logs.push(`ERR ${String(m)}`) },
      module: { exports: {} },
      exports: {},
      wx: {
        loadSubpackage(opts) {
          if (opts && typeof opts.success === 'function') opts.success({});
          return undefined;
        },
        getFileSystemManager() {
          return {
            readFileSync(p) {
              if (!files.has(p)) throw new Error(`no such file ${p}`);
              return files.get(p);
            },
          };
        },
        loadFont() { loadFontCalls += 1; return null; },
        createCanvas() {
          return { getContext: () => ({ measureText: (t) => ({ width: String(t).length * 8 }) }) };
        },
      },
      WXWebAssembly: {
        instantiate: () => ({ instance: { exports: {} } }),
      },
    };
    vm.createContext(sandbox);
    assert.doesNotThrow(() => vm.runInContext(src, sandbox));
    const joined = logs.join('\n');
    assert.ok(logs.some((l) => l.includes('[audit-wx-build] subpackage loaded: audit-smoke')));
    assert.ok(AIR1_LOG_RE.test(joined), `launcher air1 line missing: ${joined}`);
    assert.ok(joined.includes('probe wasm skipped: no wasm asset in package'));
    // R2 P2-3：无字体资产时只打 skipped 且绝不调用 wx.loadFont（不再产生
    // 模拟器 [error] ENOENT 行）。
    assert.ok(joined.includes('probe loadFont skipped: no font asset in package'));
    assert.equal(loadFontCalls, 0, 'launcher must not call wx.loadFont without a packaged font asset');
    assert.ok(joined.includes('probe canvas2d ok measure=16'));
  });
});

test('generated launcher with canonical core wasm assets probes WXWebAssembly.instantiate by package path', () => {
  withTempDir('audit-wx-probe-wasm-', (tmp) => {
    // M341/M326：probe-only 证据构建显式暂存规范统一核心对（audit-wasm/audit_core.wasm[.br]）。
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/probe-wasm',
      probeOnly: true,
      stageAuditWasm: true,
    });
    assert.equal(built.gate.pass, true);
    assert.deepEqual(built.buildInfo.assets.map((a) => a.dest), [
      WX_ENTRY_AUDIT_CORE_WASM_PATHS.core,
      WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr,
    ]);
    const outDir = path.join(tmp, 'out', 'probe-wasm');
    assert.ok(fs.existsSync(path.join(outDir, WX_ENTRY_AUDIT_CORE_WASM_PATHS.core)), 'canonical core wasm must be staged into the package');
    assert.ok(fs.existsSync(path.join(outDir, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr)), 'canonical core brotli twin must be staged into the package');
    const src = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    const air1 = fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', 'package.bin'));
    const logs = [];
    const instCalls = [];
    const sandbox = {
      console: { log: (m) => logs.push(String(m)), error: (m) => logs.push(`ERR ${String(m)}`) },
      module: { exports: {} },
      exports: {},
      wx: {
        loadSubpackage(opts) {
          if (opts && typeof opts.success === 'function') opts.success({});
          return undefined;
        },
        getFileSystemManager() {
          return {
            readFileSync(p) {
              if (p === 'games/audit-smoke/package.bin') return new Uint8Array(air1);
              throw new Error(`no such file ${p}`);
            },
          };
        },
        loadFont: () => undefined,
        createCanvas: () => ({ getContext: () => null }),
      },
      WXWebAssembly: {
        instantiate(p, imports) {
          instCalls.push([p, imports]);
          // 同步返回 instance 形态（探针同时兼容 Promise 与同步两种宿主形状，
          // 同步形态可让本单测在 vm.runInContext 后立刻断言日志行）。
          return { instance: { exports: { audit_step: () => 0 } } };
        },
      },
    };
    vm.createContext(sandbox);
    assert.doesNotThrow(() => vm.runInContext(src, sandbox));
    assert.equal(instCalls.length, 2, 'launcher must probe both canonical core wasm paths');
    assert.equal(instCalls[0][0], WX_ENTRY_AUDIT_CORE_WASM_PATHS.core);
    assert.equal(instCalls[1][0], WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr);
    assert.deepEqual({ ...instCalls[0][1] }, {});
    assert.deepEqual({ ...instCalls[1][1] }, {});
    assert.ok(logs.some((l) => l.includes(`probe wasm instantiate ok: ${WX_ENTRY_AUDIT_CORE_WASM_PATHS.core} exports=audit_step`)),
      `wasm ok line missing: ${logs.join(' | ')}`);
    assert.ok(logs.some((l) => l.includes(`probe wasm instantiate ok: ${WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr} exports=audit_step`)),
      `wasm ok line missing: ${logs.join(' | ')}`);
  });
});

test('build defaults: game.json omits empty workers, --appid injects verbatim, package gate PASS', () => {
  withTempDir('audit-wx-probe-defaults-', (tmp) => {
    const def = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/def' });
    assert.equal(def.gate.pass, true);
    // M341：默认真实构建只暂存规范统一核心对；M478 默认关闭生成式探针字体——
    // 无 font 资产、无 probeFont 记录、FONT_PATH=null。
    assert.equal(def.buildInfo.buildMode, 'engine-bundle');
    assert.deepEqual(def.buildInfo.assets.map((a) => a.dest), [
      WX_ENTRY_AUDIT_CORE_WASM_PATHS.core,
      WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr,
    ]);
    assert.equal(def.buildInfo.assets.every((a) => a.kind === 'wasm'), true);
    assert.equal(def.buildInfo.probeFont, undefined);
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'def', 'fonts')), false);
    assert.ok(fs.readFileSync(path.join(tmp, 'out', 'def', 'game.js'), 'utf8').includes('var FONT_PATH = null;'));
    const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'out', 'def', 'game.json'), 'utf8'));
    assert.equal('workers' in manifest, false, 'default game.json must not carry workers key');
    const project = JSON.parse(fs.readFileSync(path.join(tmp, 'out', 'def', 'project.config.json'), 'utf8'));
    assert.equal(project.appid, 'audit-wx-build', 'default appid stays the placeholder (never forged)');

    const injected = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/inj',
      appId: 'wx0000000000000000',
    });
    assert.equal(injected.gate.pass, true);
    const project2 = JSON.parse(fs.readFileSync(path.join(tmp, 'out', 'inj', 'project.config.json'), 'utf8'));
    assert.equal(project2.appid, 'wx0000000000000000');

    // 显式非空 workers 才写入；空字符串继续省略（模拟器 10009 防回归）。
    const withWorkers = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/wk',
      workers: 'workers',
    });
    const manifest3 = JSON.parse(fs.readFileSync(path.join(tmp, 'out', 'wk', 'game.json'), 'utf8'));
    assert.equal(manifest3.workers, 'workers');
  });
});

test('R2 P2-1: invalid workers/wasmUrl/font/asset opts are rejected before clean (previous build survives, no half-built out)', () => {
  withTempDir('audit-wx-probe-r2-early-', (tmp) => {
    const outRel = 'out/keep';
    const outAbs = path.join(tmp, 'out', 'keep');
    const first = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, probeOnly: true });
    assert.equal(first.gate.pass, true);
    const beforeGameJs = fs.readFileSync(path.join(outAbs, 'game.js'), 'utf8');
    const beforeManifest = fs.readFileSync(path.join(outAbs, 'game.json'), 'utf8');
    const beforeMarker = fs.readFileSync(path.join(outAbs, WX_BUILD_MARKER_FILE), 'utf8');
    const beforePackageBin = fs.readFileSync(path.join(outAbs, 'games', 'audit-smoke', 'package.bin'));
    const isCode = (code) => (e) => e instanceof WxBuildError && e.code === code;

    const cases = [
      [{ workers: [] }, 'WX_BUILD_INVALID_WORKERS'],
      [{ workers: '  ' }, 'WX_BUILD_INVALID_WORKERS'],
      [{ workers: ['workers', ''] }, 'WX_BUILD_INVALID_WORKERS'],
      // M341/M326：单值 wasmSource/wasmUrl 别名已退役（未知 wasm 选项 fail-closed），
      // 规范数组形式才进入 canonical 源/目标校验。
      [{ wasmSource: path.join(tmp, 'kernel.wasm.br'), wasmUrl: 'audit-wasm/audit_core.wasm' }, 'WX_BUILD_INVALID_AUDIT_WASM'],
      [{ wasmSources: [path.join(tmp, 'kernel.wasm.br')], wasmUrls: ['audit-wasm/audit_core.wasm'] }, 'WX_BUILD_INVALID_WASM_URL'],
      [{ wasmUrls: ['../kernel.wasm.br'] }, 'WX_BUILD_INVALID_WASM_URL'],
      [{ wasmUrls: ['kernel.wasm.br'] }, 'WX_BUILD_INVALID_WASM_URL'],
      [{ fontPath: '../secret.ttf' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ fontSource: path.join(tmp, 'missing.ttf'), fontPath: 'fonts/missing.ttf' }, 'WX_BUILD_ASSET_NOT_FOUND'],
    ];
    // wasmSource 宿主文件须真实存在，才能走进 wasm-out 校验分支。
    fs.writeFileSync(path.join(tmp, 'kernel.wasm.br'), Uint8Array.from([0x00, 0x61, 0x73, 0x6d]));
    for (const [extra, code] of cases) {
      assert.throws(
        () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, ...extra }),
        isCode(code),
        `expected ${code} for ${JSON.stringify(extra)}`,
      );
      assert.equal(fs.readFileSync(path.join(outAbs, 'game.js'), 'utf8'), beforeGameJs, `previous game.js destroyed by ${code}`);
      assert.equal(fs.readFileSync(path.join(outAbs, 'game.json'), 'utf8'), beforeManifest, `previous game.json destroyed by ${code}`);
      assert.equal(fs.readFileSync(path.join(outAbs, WX_BUILD_MARKER_FILE), 'utf8'), beforeMarker, `marker bytes changed after ${code}`);
      assert.deepEqual(fs.readFileSync(path.join(outAbs, 'games', 'audit-smoke', 'package.bin')), beforePackageBin, `package.bin bytes changed after ${code}`);
    }

    // 无既有产物的目录：非法值同样不留下半成品。
    const freshRel = 'out/fresh-bad';
    assert.throws(
      () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: freshRel, wasmUrls: ['kernel.wasm?v=1'] }),
      isCode('WX_BUILD_INVALID_WASM_URL'),
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'fresh-bad', 'game.json')), false);
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'fresh-bad', 'game.js')), false);
  });
});

test('R2 P2-2: canonical core --wasm host files and --font host files are copied to package paths (defaults + overrides), declared-only paths must pre-exist', () => {
  withTempDir('audit-wx-probe-r2-assets-', (tmp) => {
    const coreHost = path.join(tmp, 'audit_core.wasm');
    const coreBrHost = path.join(tmp, 'audit_core.wasm.br');
    fs.writeFileSync(coreHost, fs.readFileSync(CORE_WASM_PATH));
    fs.writeFileSync(coreBrHost, fs.readFileSync(CORE_BR_WASM_PATH));
    const fontHost = path.join(tmp, 'probe.ttf');
    fs.writeFileSync(fontHost, Uint8Array.from([0x00, 0x01, 0x00, 0x00, 0x42]));

    const def = buildWxPackage({
      cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/assets-def',
      probeOnly: true,
      wasmSources: [coreHost, coreBrHost], fontSource: fontHost,
    });
    assert.equal(def.gate.pass, true);
    assert.deepEqual(def.buildInfo.assets.map((a) => a.dest), [
      WX_ENTRY_AUDIT_CORE_WASM_PATHS.core,
      WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr,
      'fonts/probe.ttf',
    ]);
    assert.ok(fs.existsSync(path.join(tmp, 'out', 'assets-def', WX_ENTRY_AUDIT_CORE_WASM_PATHS.core)));
    assert.ok(fs.existsSync(path.join(tmp, 'out', 'assets-def', WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr)));
    assert.ok(fs.existsSync(path.join(tmp, 'out', 'assets-def', 'fonts', 'probe.ttf')));
    const launcherDef = fs.readFileSync(path.join(tmp, 'out', 'assets-def', 'game.js'), 'utf8');
    assert.ok(launcherDef.includes('var FONT_PATH = "fonts/probe.ttf";'), 'launcher must embed the packaged font path');

    const over = buildWxPackage({
      cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/assets-over',
      probeOnly: true,
      wasmSources: [coreHost, coreBrHost],
      wasmUrls: [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr],
      fontSource: fontHost, fontPath: 'fonts/custom.ttf',
    });
    assert.equal(over.gate.pass, true);
    assert.ok(fs.existsSync(path.join(tmp, 'out', 'assets-over', WX_ENTRY_AUDIT_CORE_WASM_PATHS.core)));
    assert.ok(fs.existsSync(path.join(tmp, 'out', 'assets-over', WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr)));
    assert.ok(fs.existsSync(path.join(tmp, 'out', 'assets-over', 'fonts', 'custom.ttf')));

    // 仅声明包内路径（无宿主源）且 outDir 无该文件：显式拒绝，不生成缺资产的包。
    assert.throws(
      () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/assets-preseed', probeOnly: true, fontPath: 'fonts/probe.ttf' }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_ASSET_NOT_IN_PACKAGE',
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'assets-preseed', 'game.js')), false);
    // M326/M341：declared-only wasm 已退役，规范目标路径没有宿主源时 fail-closed。
    assert.throws(
      () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/assets-wasm-decl', probeOnly: true, wasmUrls: [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core] }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_WASM_URL',
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'assets-wasm-decl')), false);
  });

  withTempDir('audit-wx-probe-r2-preseed-', (tmp) => {
    const outAbs = path.join(tmp, 'out', 'pre');
    fs.mkdirSync(outAbs, { recursive: true });
    fs.writeFileSync(path.join(outAbs, 'keep.bin'), Uint8Array.from([0x00, 0x61, 0x73, 0x6d]));
    fs.writeFileSync(path.join(outAbs, WX_BUILD_MARKER_FILE), '{}\n');
    const r = buildWxPackage({
      cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/pre', probeOnly: true,
    });
    assert.equal(r.gate.pass, true);
    assert.ok(fs.existsSync(path.join(outAbs, 'keep.bin')), 'pre-existing package asset must be kept (only known generated entries refresh)');
  });
});

test('R2 P2-3: launcher with packaged font calls wx.loadFont(FONT_PATH); validators reject traversal/bad suffix', () => {
  withTempDir('audit-wx-probe-r2-font-', (tmp) => {
    const fontHost = path.join(tmp, 'probe.ttf');
    fs.writeFileSync(fontHost, Uint8Array.from([0x00, 0x01, 0x00, 0x00, 0x42]));
    buildWxPackage({
      cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/fontprobe',
      probeOnly: true,
      fontSource: fontHost,
    });
    const outDir = path.join(tmp, 'out', 'fontprobe');
    const src = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    const air1 = fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', 'package.bin'));
    const logs = [];
    const fontCalls = [];
    const sandbox = {
      console: { log: (m) => logs.push(String(m)), error: (m) => logs.push(`ERR ${String(m)}`) },
      module: { exports: {} },
      exports: {},
      wx: {
        loadSubpackage(opts) { if (opts && typeof opts.success === 'function') opts.success({}); },
        getFileSystemManager() {
          return {
            readFileSync(p) {
              if (p === 'games/audit-smoke/package.bin') return new Uint8Array(air1);
              throw new Error(`no such file ${p}`);
            },
          };
        },
        loadFont(p) { fontCalls.push(p); return 'audit-probe'; },
        createCanvas: () => ({ getContext: () => null }),
      },
    };
    vm.createContext(sandbox);
    assert.doesNotThrow(() => vm.runInContext(src, sandbox));
    assert.deepEqual(fontCalls, ['fonts/probe.ttf'], 'explicit packaged font must be really loaded via wx.loadFont');
    assert.ok(logs.some((l) => l.includes('probe loadFont family=audit-probe')), `font ok line missing: ${logs.join(' | ')}`);
  });

  // 纯校验器分支（R2 非阻塞项补测）。
  const isCode = (code) => (e) => e instanceof WxBuildError && e.code === code;
  assert.equal(validateWorkersOption(''), undefined, 'empty string workers omitted (not an error)');
  assert.equal(validateWorkersOption('workers'), 'workers');
  assert.throws(() => validateWorkersOption([]), isCode('WX_BUILD_INVALID_WORKERS'));
  assert.throws(() => validateWorkersOption('  '), isCode('WX_BUILD_INVALID_WORKERS'));
  assert.equal(validateWasmUrl(WX_ENTRY_AUDIT_CORE_WASM_PATHS.core), WX_ENTRY_AUDIT_CORE_WASM_PATHS.core);
  assert.equal(validateWasmUrl(WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr), WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr);
  assert.throws(() => validateWasmUrl('kernel.wasm.br'), isCode('WX_BUILD_INVALID_WASM_URL'));
  assert.throws(() => validateWasmUrl('../kernel.wasm'), isCode('WX_BUILD_INVALID_WASM_URL'));
  assert.throws(() => validateWasmUrl('kernel.wasm?v=1'), isCode('WX_BUILD_INVALID_WASM_URL'));
  assert.equal(validateFontPath('fonts/probe.ttf'), 'fonts/probe.ttf');
  assert.throws(() => validateFontPath('../secret.ttf'), isCode('WX_BUILD_INVALID_FONT_PATH'));
  const opts = parseBuildWxArgs(['--synthetic', '--wasm', 'h.wasm', '--wasm-out', 'audit-wasm/audit_core.wasm', '--font', 'f.ttf', '--font-out', 'fonts/f.ttf']);
  assert.deepEqual(opts.wasmSources, ['h.wasm']);
  assert.deepEqual(opts.wasmUrls, ['audit-wasm/audit_core.wasm']);
  for (const retired of ['wasmSource', 'wasmUrl']) {
    assert.equal(Object.prototype.hasOwnProperty.call(opts, retired), false, `M341: single-value ${retired} alias must be retired`);
  }
  assert.equal(opts.fontSource, 'f.ttf');
  assert.equal(opts.fontPath, 'fonts/f.ttf');
  // M478：--probe-font 默认关闭（null），显式 minimal 才启用。
  assert.equal(opts.probeFont, null, '--probe-font defaults off');
  assert.equal(parseBuildWxArgs(['--synthetic', '--probe-font', 'minimal']).probeFont, 'minimal');
  assert.equal(PROBE_LOG_PREFIX, '[audit-wx-build]');
});

test('R3 P2-1: asset destinations colliding with generated entries are rejected in planWxBuild (copy + declared-only), previous build untouched', () => {
  withTempDir('audit-wx-probe-r3-reserved-', (tmp) => {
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
    };
    const isCode = (code) => (e) => e instanceof WxBuildError && e.code === code;

    const fontHost = path.join(tmp, 'probe.ttf');
    fs.writeFileSync(fontHost, Uint8Array.from([0x00, 0x01, 0x00, 0x00, 0x42]));
    const wasmHost = path.join(tmp, 'k.wasm');
    fs.writeFileSync(wasmHost, Uint8Array.from([0x00, 0x61, 0x73, 0x6d]));

    // copy 模式：宿主文件存在，但目标是保留条目 → plan 阶段按对应码拒绝，
    // 绝不覆盖启动器/清单/marker/分包 AIR1（评审复现的 exit 0 PASS 损坏）。
    const copyCases = [
      [{ fontSource: fontHost, fontPath: 'game.js' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ fontSource: fontHost, fontPath: 'game.json' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ fontSource: fontHost, fontPath: 'project.config.json' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ fontSource: fontHost, fontPath: WX_BUILD_MARKER_FILE }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ fontSource: fontHost, fontPath: 'games/audit-smoke/package.bin' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ fontSource: fontHost, fontPath: 'games/audit-smoke/k.wasm' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ wasmSources: [wasmHost], wasmUrls: ['games/audit-smoke/kernel.wasm'] }, 'WX_BUILD_INVALID_WASM_URL'],
      [{ wasmSources: [wasmHost], wasmUrls: ['GAME.JS'] }, 'WX_BUILD_INVALID_WASM_URL'],
      [{ wasmSource: wasmHost, wasmUrl: 'games/audit-smoke/kernel.wasm' }, 'WX_BUILD_INVALID_AUDIT_WASM'],
    ];
    for (const [extra, code] of copyCases) {
      assert.throws(
        () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, ...extra }),
        isCode(code),
        `copy mode must reject reserved dest for code ${code}: ${JSON.stringify(Object.values(extra).at(-1))}`,
      );
      assertUnchanged(code);
    }

    // declared-only 模式：无宿主源、仅声明保留目标路径。即使该文件已在
    // outDir 预置（game.js 本就存在），也先被保留目标校验拒绝，不再被
    // clean 删除资产却报成功（评审复现的 declared-only 绕过）。
    const declaredCases = [
      [{ fontPath: 'game.js' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ fontPath: 'game.json' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ fontPath: 'games/audit-smoke/package.bin' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ fontPath: WX_BUILD_MARKER_FILE }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ wasmUrls: ['games/audit-smoke/k.wasm'] }, 'WX_BUILD_INVALID_WASM_URL'],
      [{ wasmUrl: 'games/audit-smoke/k.wasm' }, 'WX_BUILD_INVALID_AUDIT_WASM'],
    ];
    for (const [extra, code] of declaredCases) {
      assert.throws(
        () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, ...extra }),
        isCode(code),
        `declared-only mode must reject reserved dest for code ${code}`,
      );
      assertUnchanged(code);
    }

    // 正常预置（非 wasm 的未知包内资产）仍可达，保留目标拒绝未误伤合法路径。
    fs.writeFileSync(path.join(outAbs, 'extra.bin'), Uint8Array.from([0x00, 0x61, 0x73, 0x6d]));
    const ok = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, probeOnly: true });
    assert.equal(ok.gate.pass, true);
    assert.ok(fs.existsSync(path.join(outAbs, 'extra.bin')), 'pre-seeded non-generated asset must survive a rebuild');
  });
});

test('R3 parity: leading "/" and trailing-space/dot segments rejected in plan; workers [] message matches behavior; PROBE_FONT_PATH removed', async () => {
  const isCode = (code) => (e) => e instanceof WxBuildError && e.code === code;
  // 前导 '/' 显式拒绝（旧实现规范化吞掉，与「绝对前缀一律拒绝」表述矛盾）。
  assert.throws(() => validateWasmUrl('/kernel.wasm'), isCode('WX_BUILD_INVALID_WASM_URL'));
  assert.throws(() => validateFontPath('/fonts/ui.ttf'), isCode('WX_BUILD_INVALID_FONT_PATH'));
  assert.throws(() => validateFontPath('//fonts/ui.ttf'), isCode('WX_BUILD_INVALID_FONT_PATH'));
  // 既有口径：仅首个 './' 前缀被剥除（规范化），其后 '.'/'..' 段仍拒绝。
  assert.equal(validateFontPath('./fonts/ui.ttf'), 'fonts/ui.ttf');
  assert.throws(() => validateFontPath('fonts/./ui.ttf'), isCode('WX_BUILD_INVALID_FONT_PATH'));
  assert.throws(() => validateFontPath('fonts/../ui.ttf'), isCode('WX_BUILD_INVALID_FONT_PATH'));
  // 尾随空格/点段在 plan 阶段拒绝（此前只在包门 INVALID_FILE_PATH 晚期拒绝）。
  assert.throws(() => validateFontPath('fonts/.. ./x.ttf'), isCode('WX_BUILD_INVALID_FONT_PATH'));
  assert.throws(() => validateFontPath('fonts/x.ttf '), isCode('WX_BUILD_INVALID_FONT_PATH'));
  assert.throws(() => validateFontPath('fonts./x.ttf'), isCode('WX_BUILD_INVALID_FONT_PATH'));
  assert.throws(() => validateFontPath('fonts/ui.ttf.'), isCode('WX_BUILD_INVALID_FONT_PATH'));
  assert.throws(() => validateWasmUrl('native/kernel.wasm '), isCode('WX_BUILD_INVALID_WASM_URL'));
  // Windows 保留设备名段（normalizeSubpackageRoot 同口径）。
  assert.throws(() => validateFontPath('fonts/con.ttf'), isCode('WX_BUILD_INVALID_FONT_PATH'));
  assert.throws(() => validateFontPath('fonts/nul'), isCode('WX_BUILD_INVALID_FONT_PATH'));
  assert.equal(validateFontPath('fonts/custom.ttf'), 'fonts/custom.ttf');
  assert.equal(validateWasmUrl(WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr), WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr);
  assert.throws(() => validateWasmUrl('native/kernel.wasm.br'), isCode('WX_BUILD_INVALID_WASM_URL'));

  // workers 文案与行为一致：''/null 省略，[] 显式拒绝且报错文案说明之。
  assert.equal(validateWorkersOption(null), undefined);
  let workersErr = null;
  try { validateWorkersOption([]); } catch (e) { workersErr = e; }
  assert.ok(workersErr instanceof WxBuildError && workersErr.code === 'WX_BUILD_INVALID_WORKERS');
  assert.match(workersErr.message, /empty array \[\] is rejected/);
  assert.match(workersErr.message, /''\/null are omitted|'' is omitted/);

  // 构建级：尾随空格目标在写任何文件前拒绝，旧产物字节不变。
  withTempDir('audit-wx-probe-r3-parity-', (tmp) => {
    const outAbs = path.join(tmp, 'out', 'keep');
    buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/keep', probeOnly: true });
    const before = fs.readFileSync(path.join(outAbs, 'game.js'), 'utf8');
    const fontHost = path.join(tmp, 'probe.ttf');
    fs.writeFileSync(fontHost, Uint8Array.from([0x00, 0x01, 0x00, 0x00, 0x42]));
    assert.throws(
      () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/keep', fontSource: fontHost, fontPath: 'fonts/.. ./x.ttf' }),
      isCode('WX_BUILD_INVALID_FONT_PATH'),
    );
    assert.equal(fs.readFileSync(path.join(outAbs, 'game.js'), 'utf8'), before, 'trailing-segment refusal must not touch previous build');
  });

  // PROBE_FONT_PATH 已无引用：wx-entry/index 不再导出该名字。
  const wxEntry = await import('../../src/platform/wx/wx-entry.mjs');
  const wxIndex = await import('../../src/platform/wx/index.mjs');
  assert.equal('PROBE_FONT_PATH' in wxEntry, false);
  assert.equal('PROBE_FONT_PATH' in wxIndex, false);
});

test('M482: main-package --font-out games/** rejection (WX_BUILD_INVALID_FONT_PATH) stays intact beside subpackage font support', () => {
  withTempDir('audit-wx-probe-m482-main-guard-', (tmp) => {
    const isCode = (code) => (e) => e instanceof WxBuildError && e.code === code;
    // 主包字体路径校验仍把整个 games/** 视为保留区；分包字体只能走专用的
    // --subpackage-font 通道（wx-subpackage-font.test.mjs），既有负例零放宽。
    for (const bad of [
      'games/audit-smoke/fonts/ui.ttf',
      'GAMES/audit-smoke/fonts/ui.ttf',
      'games/Audit-Smoke/fonts/ui.ttf',
      './games/audit-smoke/fonts/ui.ttf',
      'games/audit-smoke/package.bin',
      'games/audit-smoke/game.js',
    ]) {
      assert.throws(() => validateFontPath(bad), isCode('WX_BUILD_INVALID_FONT_PATH'), `validateFontPath(${bad})`);
    }
    const defaults = parseBuildWxArgs(['--synthetic']);
    assert.equal(defaults.subpackageFontPath, null, '--subpackage-font defaults off');
    assert.equal(defaults.subpackageFontSource, null);
    assert.equal(defaults.subpackageProbeFont, null);

    const outRel = 'out/keep';
    const outAbs = path.join(tmp, outRel);
    const first = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, probeOnly: true });
    assert.equal(first.gate.pass, true);
    const beforeLauncher = fs.readFileSync(path.join(outAbs, 'game.js'), 'utf8');
    const beforeBin = fs.readFileSync(path.join(outAbs, 'games', 'audit-smoke', 'package.bin'));
    const fontHost = path.join(tmp, 'probe.ttf');
    fs.writeFileSync(fontHost, Uint8Array.from([0x00, 0x01, 0x00, 0x00, 0x42]));
    for (const extra of [
      { fontSource: fontHost, fontPath: 'games/audit-smoke/fonts/ui.ttf' },
      { fontSource: fontHost, fontPath: 'GAMES/audit-smoke/fonts/ui.ttf' },
      { fontPath: 'games/audit-smoke/fonts/ui.ttf' },
      { fontPath: 'games/audit-smoke/fonts/custom.ttf' },
    ]) {
      assert.throws(
        () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, ...extra }),
        isCode('WX_BUILD_INVALID_FONT_PATH'),
        `main --font/--font-out must still reject games/**: ${JSON.stringify(extra)}`,
      );
      assert.equal(fs.readFileSync(path.join(outAbs, 'game.js'), 'utf8'), beforeLauncher);
      assert.deepEqual(fs.readFileSync(path.join(outAbs, 'games', 'audit-smoke', 'package.bin')), beforeBin);
      assert.equal(fs.existsSync(path.join(outAbs, 'games', 'audit-smoke', 'fonts')), false);
    }
  });
});
