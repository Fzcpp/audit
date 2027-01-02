import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL, fileURLToPath } from 'node:url';

import {
  DEFAULT_FONT_WEIGHT,
  bakeGameFontAssetStack,
  bakeGamePrebake,
  normalizeFontWeight,
  parseArgs,
} from '../../tools/browser-adapter/build-game-adapter.mjs';
import { resolveAdapterPrebakeBootOptions } from '../../tools/browser-adapter/runtime/air-adapter.mjs';
import { buildTestTtf } from '../air-assembly/helpers.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const SOURCE_PATH = path.join(AUDIT_ROOT, 'tools', 'browser-adapter', 'runtime', 'air-adapter.mjs');

function writeText(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, 'utf8');
}

function makeAsciiSite(t, html = '<!doctype html><html><body><div>A V 1 2 3 Hello</div></body></html>\n') {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'm830-fw-stack-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const siteDir = path.join(tmp, 'site');
  writeText(path.join(siteDir, 'index.html'), html);
  const cps = Array.from({ length: 0x7f - 0x20 }, (_, i) => 0x20 + i);
  const regularPath = path.join(tmp, 'regular.ttf');
  const boldPath = path.join(tmp, 'bold.ttf');
  writeFileSync(regularPath, buildTestTtf({ codePoints: cps, advances: cps.map(() => 600) }));
  writeFileSync(boldPath, buildTestTtf({ codePoints: cps, advances: cps.map(() => 640) }));
  return { tmp, siteDir, regularPath, boldPath };
}

function makeAdapterStubBootCopy(t) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'm830-fw-adapter-stub-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const fileUrl = (p) => pathToFileURL(p).href;
  const bootResourcesUrl = fileUrl(path.join(AUDIT_ROOT, 'src', 'air-web-boot', 'resources.mjs'));
  const stubPath = path.join(tmp, 'boot-stub.mjs');
  writeFileSync(
    stubPath,
    [
      `export { decompressWasmBr, wasmBrUrl } from '${bootResourcesUrl}';`,
      'export const __bootCalls = [];',
      'export function createAirGameBoot(input) {',
      '  __bootCalls.push(input);',
      '  return {',
      '    init: async () => {},',
      '    start: async () => {},',
      '    lastFrame: { rendered: true },',
      '    errors: [],',
      '    runtimeHandle: { diagnostics: () => ({ renderedRuns: [] }) },',
      '  };',
      '}',
      '',
    ].join('\n'),
  );
  let src = readFileSync(SOURCE_PATH, 'utf8');
  const rewrites = [
    ["from '../../../src/air-web-boot/boot.mjs'", `from '${fileUrl(stubPath)}'`],
    ["from '../../../src/air-web-boot/resources.mjs'", `from '${fileUrl(stubPath)}'`],
    ["from '../../../src/air-kernel-core/core-loader.mjs'", `from '${fileUrl(path.join(AUDIT_ROOT, 'src', 'air-kernel-core', 'core-loader.mjs'))}'`],
    ["from '../../../src/air-platform/browser-host.mjs'", `from '${fileUrl(path.join(AUDIT_ROOT, 'src', 'air-platform', 'browser-host.mjs'))}'`],
    ["from '../../air-sample-runner/browser-boot.mjs'", `from '${fileUrl(path.join(AUDIT_ROOT, 'tools', 'air-sample-runner', 'browser-boot.mjs'))}'`],
  ];
  for (const [from, to] of rewrites) {
    assert.equal(src.includes(from), true, `air-adapter 导入行已变更：${from}`);
    src = src.split(from).join(to);
  }
  const copyPath = path.join(tmp, 'air-adapter-copy.mjs');
  writeFileSync(copyPath, src);
  return { copyPath, stubUrl: fileUrl(stubPath) };
}

function makeKhrMockGl() {
  const COMPLETION = 0x91b1;
  let id = 1;
  return {
    VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, LINK_STATUS: 0x8b82,
    createShader: (type) => ({ id: id++, type }),
    shaderSource() {}, compileShader() {},
    createProgram: () => ({ id: id++, shaders: [] }),
    attachShader(p, s) { p.shaders.push(s); }, linkProgram() {},
    getExtension: (name) => (name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR: COMPLETION } : null),
    getProgramParameter: () => true,
    getShaderParameter: () => true,
    getUniformLocation: () => ({}), useProgram() {}, uniform1i() {},
    deleteShader() {}, deleteProgram() {},
  };
}

function makeStubAdapterDoc() {
  const appended = [];
  const gl = makeKhrMockGl();
  const el = { id: '', textContent: '', style: {}, setAttribute(name, value) { this[name] = value; } };
  const doc = {
    documentElement: { dataset: {} },
    body: {
      children: [],
      appendChild(node) { appended.push(node); this.children.push(node); return node; },
    },
    createElement(tag) {
      if (tag === 'canvas') {
        return {
          width: 0, height: 0,
          getContext: (kind) => (kind === 'webgl2' ? gl : null),
          addEventListener() {}, removeEventListener() {},
          getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
        };
      }
      if (tag === 'div') return el;
      return { tagName: String(tag).toUpperCase(), addEventListener() {}, removeEventListener() {} };
    },
    getElementById(id) { return id === 'air-adapter-error' && appended.includes(el) ? el : null; },
  };
  return { doc };
}

function makeStubWin(doc, fetchImpl) {
  const win = {
    location: { href: 'https://example.github.io/lowpoly-game/audit/fw-game/index.html' },
    document: doc,
    performance: { now: () => 0 },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    fetch: fetchImpl,
  };
  win.window = win;
  return win;
}

function makeFetchForPrebake(fbCount) {
  const wasmPath = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');
  return async (url) => {
    const href = String(url);
    if (href.endsWith('/audit_core.wasm')) {
      const buf = readFileSync(wasmPath);
      return { ok: true, status: 200, async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); } };
    }
    if (href.endsWith('/fw-game/game/index.html')) {
      return { ok: true, status: 200, async text() { return '<!doctype html><html><body><div>x</div></body></html>'; } };
    }
    const primaryMatch = href.endsWith('/fw-game/font.faf1');
    const fbMatch = /\/font-fallback-(\d+)\.faf1$/.exec(href);
    if (primaryMatch || fbMatch) {
      const tag = primaryMatch ? 0 : Number(fbMatch[1]);
      if (!primaryMatch && tag > fbCount) return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
      return { ok: true, status: 200, async arrayBuffer() { return new Uint8Array([1, tag, 3, 4]).buffer; } };
    }
    return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); }, async text() { return ''; } };
  };
}

test('normalizeFontWeight 与 CLI --font-weight / --font-fallback-weight 解析及 1..1000 整数边界', () => {
  assert.equal(DEFAULT_FONT_WEIGHT, 400);
  assert.equal(normalizeFontWeight(undefined), 400);
  assert.equal(normalizeFontWeight(null), 400);
  assert.equal(normalizeFontWeight(1), 1);
  assert.equal(normalizeFontWeight(700), 700);
  assert.equal(normalizeFontWeight('600'), 600);
  assert.equal(normalizeFontWeight(1000), 1000);

  for (const bad of [0, -1, 1001, 700.5, NaN, Infinity, -Infinity, 'abc', '12.5', '700px', '', '  ', '-1', '0', '1001']) {
    assert.throws(() => normalizeFontWeight(bad), /1\.\.1000/, `bad weight ${String(bad)}`);
  }

  const def = parseArgs(['--font', '/tmp/a.ttf']);
  assert.equal(def.fontWeight, 400);
  assert.deepEqual(def.fontFallbackWeights, []);

  const parsed = parseArgs([
    '--font', '/tmp/a.ttf', '--font-weight', '700',
    '--font-fallback', '/tmp/b.ttf', '--font-fallback-family', 'DengXian',
    '--font-fallback-weight', '700',
    '--font-fallback', '/tmp/c.ttf',
    '--font-fallback-weight=600',
  ]);
  assert.equal(parsed.fontWeight, 700);
  assert.deepEqual(parsed.fontFallbackWeights, [700, 600]);
  assert.deepEqual(parsed.fontFallbackPaths, ['/tmp/b.ttf', '/tmp/c.ttf']);
  assert.deepEqual(parsed.fontFallbackFamilies, ['DengXian', null]);

  assert.deepEqual(parseArgs(['--font-weight=400']).fontWeight, 400);
  for (const args of [
    ['--font-weight', '0'], ['--font-weight', '-1'], ['--font-weight', '1001'],
    ['--font-weight', '700.5'], ['--font-weight', 'bold'], ['--font-weight', ''], ['--font-weight'],
    ['--font-fallback', '/tmp/b.ttf', '--font-fallback-weight', '0'],
    ['--font-fallback', '/tmp/b.ttf', '--font-fallback-weight', '1001'],
    ['--font-fallback', '/tmp/b.ttf', '--font-fallback-weight', '7.5'],
    ['--font-fallback-weight', '700'],
    ['--font-fallback', '/tmp/b.ttf', '--font-fallback-weight', '600', '--font-fallback-weight', '700'],
  ]) {
    assert.throws(() => parseArgs(args), /font-fallback-weight|font-weight|1\.\.1000/, JSON.stringify(args));
  }
});

test('bakeGameFontAssetStack / bakeGamePrebake：非 400 weight 写入 scene 条目，默认 400 scene 形状逐字段不变', (t) => {
  const { siteDir, regularPath, boldPath } = makeAsciiSite(t);

  const plain = bakeGameFontAssetStack({ siteDir, fontPath: regularPath });
  assert.equal('weight' in plain.fontAsset.scene, false);

  const explicit400 = bakeGameFontAssetStack({ siteDir, fontPath: regularPath, fontWeight: 400, fontFallbackPaths: [boldPath], fontFallbackWeights: [400] });
  assert.equal('weight' in explicit400.fontAsset.scene, false);
  assert.equal('weight' in explicit400.fallbackFontAssets[0].scene, false);

  const stack = bakeGameFontAssetStack({
    siteDir,
    fontPath: regularPath,
    fontWeight: 400,
    fontAssetFamily: 'DengXian',
    fontFallbackPaths: [boldPath, regularPath],
    fontFallbackFamilies: ['DengXian', 'FallbackTwo'],
    fontFallbackWeights: [700, 500],
  });
  assert.equal('weight' in stack.fontAsset.scene, false);
  assert.equal(stack.fallbackFontAssets[0].scene.weight, 700);
  assert.equal(stack.fallbackFontAssets[1].scene.weight, 500);
  assert.equal(stack.fallbackFontAssets[0].scene.family, 'DengXian');

  const primary700 = bakeGameFontAssetStack({ siteDir, fontPath: boldPath, fontWeight: 700, fontAssetFamily: 'DengXian' });
  assert.equal(primary700.fontAsset.scene.weight, 700);

  assert.throws(
    () => bakeGameFontAssetStack({ siteDir, fontPath: regularPath, fontFallbackPaths: [boldPath], fontFallbackWeights: [700, 600] }),
    /fontFallbackWeights 长度/,
  );
  assert.throws(() => bakeGameFontAssetStack({ siteDir, fontPath: regularPath, fontWeight: 0 }), /1\.\.1000/);

  const prebakeDefault = bakeGamePrebake({ siteDir, entry: 'index.html', fontPath: regularPath, fontFallbackPaths: [boldPath], fontFallbackFamilies: ['DengXian'], fontAssetFamily: 'DengXian' });
  const prebakeMulti = bakeGamePrebake({
    siteDir, entry: 'index.html', fontPath: regularPath,
    fontWeight: 400,
    fontFallbackPaths: [boldPath], fontFallbackFamilies: ['DengXian'], fontFallbackWeights: [700],
    fontAssetFamily: 'DengXian', noMonoFallback: true,
  });
  assert.equal('weight' in prebakeDefault.prebake.fontAsset, false);
  assert.equal('weight' in prebakeDefault.prebake.fallbackFontAssets[0], false);
  assert.equal('weight' in prebakeMulti.prebake.fontAsset, false);
  assert.equal(prebakeMulti.prebake.fallbackFontAssets[0].weight, 700);
});

test('resolveAdapterPrebakeBootOptions：weight 解析、400 缺省不加字段、非法 weight 抛 ADAPTER_INVALID_PREBAKE', () => {
  const page = 'https://example.github.io/lowpoly-game/audit/fw-game/index.html';
  const basePrebake = { rules: 'rules.apr1', keyframes: 'keyframes.json', fontAsset: { file: 'font.faf1', family: 'DengXian' } };

  const plain = resolveAdapterPrebakeBootOptions({ prebake: basePrebake }, {}, page);
  assert.equal('fontAssetWeight' in plain, false);

  const explicit400 = resolveAdapterPrebakeBootOptions({
    prebake: { ...basePrebake, fontAsset: { ...basePrebake.fontAsset, weight: 400 } },
  }, {}, page);
  assert.equal('fontAssetWeight' in explicit400, false);

  const weighted = resolveAdapterPrebakeBootOptions({
    prebake: {
      ...basePrebake,
      fontAsset: { ...basePrebake.fontAsset, weight: 600 },
      fallbackFontAssets: [
        { file: 'font-fallback-1.faf1', family: 'DengXian', weight: 700 },
        { file: 'font-fallback-2.faf1', family: 'DengXian', weight: 400 },
        { file: 'font-fallback-3.faf1', family: null },
      ],
    },
  }, {}, page);
  assert.equal(weighted.fontAssetWeight, 600);
  assert.equal(weighted.fallbackFontAssetBindings[0].weight, 700);
  assert.equal('weight' in weighted.fallbackFontAssetBindings[1], false);
  assert.equal('weight' in weighted.fallbackFontAssetBindings[2], false);

  for (const badWeight of [0, -1, 1001, 700.5, NaN, Infinity, '700', 'bold', true, {}]) {
    assert.throws(
      () => resolveAdapterPrebakeBootOptions({ prebake: { ...basePrebake, fontAsset: { file: 'font.faf1', weight: badWeight } } }, {}, page),
      (err) => err && err.code === 'ADAPTER_INVALID_PREBAKE' && err.name === 'AirAdapterError',
      `primary bad weight ${String(badWeight)}`,
    );
    assert.throws(
      () => resolveAdapterPrebakeBootOptions({ prebake: { ...basePrebake, fallbackFontAssets: [{ file: 'font-fallback-1.faf1', weight: badWeight }] } }, {}, page),
      (err) => err && err.code === 'ADAPTER_INVALID_PREBAKE' && err.name === 'AirAdapterError',
      `fallback bad weight ${String(badWeight)}`,
    );
  }
});

test('bootAirAdapter：非 400 weight 以 descriptor 透传给 bootOptions，默认 400 路径与原 bootOptions 完全一致', async (t) => {
  const { copyPath, stubUrl } = makeAdapterStubBootCopy(t);
  const adapterMod = await import(pathToFileURL(copyPath).href);
  const bootMod = await import(stubUrl);

  // 1) 默认 400（无 weight 字段或显式 400）：bootOptions 逐字段与旧形状一致。
  {
    const { doc } = makeStubAdapterDoc();
    const win = makeStubWin(doc, makeFetchForPrebake(2));
    const adapter = await adapterMod.bootAirAdapter({
      gameId: 'fw-game', entry: 'index.html', engineBase: '../__engine/', gameBase: './game/',
      prebake: {
        rules: 'rules.apr1', keyframes: 'keyframes.json',
        fontAsset: { file: 'font.faf1', family: 'DengXian', weight: 400 },
        fallbackFontAssets: [
          { file: 'font-fallback-1.faf1', family: 'DengXian', weight: 400 },
          { file: 'font-fallback-2.faf1', family: null },
        ],
      },
    }, { window: win, document: doc });
    assert.equal(adapter.error, null, JSON.stringify(adapter.error));
    const opts = bootMod.__bootCalls[0].options;
    assert.equal(opts.fontAsset instanceof Uint8Array, true);
    assert.deepEqual(Array.from(opts.fontAsset), [1, 0, 3, 4]);
    assert.equal(opts.fontAssetFamily, 'DengXian');
    assert.deepEqual(opts.fontAssets[0], { bytes: opts.fontAssets[0].bytes, family: 'DengXian' });
    assert.deepEqual(Array.from(opts.fontAssets[1]), [1, 2, 3, 4]);
  }

  // 2) 多字重：主字体 400 + 同 family 700 粗体回退 + 600 次粗体回退。
  {
    const { doc } = makeStubAdapterDoc();
    const win = makeStubWin(doc, makeFetchForPrebake(2));
    const adapter = await adapterMod.bootAirAdapter({
      gameId: 'fw-game', entry: 'index.html', engineBase: '../__engine/', gameBase: './game/',
      prebake: {
        rules: 'rules.apr1', keyframes: 'keyframes.json',
        fontAsset: { file: 'font.faf1', family: 'DengXian' },
        fallbackFontAssets: [
          { file: 'font-fallback-1.faf1', family: 'DengXian', weight: 700 },
          { file: 'font-fallback-2.faf1', family: 'DengXian', weight: 600 },
        ],
      },
    }, { window: win, document: doc });
    assert.equal(adapter.error, null, JSON.stringify(adapter.error));
    const opts = bootMod.__bootCalls[1].options;
    assert.equal(opts.fontAsset instanceof Uint8Array, true);
    assert.equal(opts.fontAssetFamily, 'DengXian');
    assert.deepEqual(opts.fontAssets.map((d) => ({ family: d.family, weight: d.weight, bytes: Array.from(d.bytes) })), [
      { family: 'DengXian', weight: 700, bytes: [1, 1, 3, 4] },
      { family: 'DengXian', weight: 600, bytes: [1, 2, 3, 4] },
    ]);
  }

  // 3) 主字体本身非 400 weight：以 { bytes, family, weight } descriptor 透传。
  {
    const { doc } = makeStubAdapterDoc();
    const win = makeStubWin(doc, makeFetchForPrebake(0));
    const adapter = await adapterMod.bootAirAdapter({
      gameId: 'fw-game', entry: 'index.html', engineBase: '../__engine/', gameBase: './game/',
      prebake: {
        rules: 'rules.apr1', keyframes: 'keyframes.json',
        fontAsset: { file: 'font.faf1', family: 'DengXian', weight: 700 },
      },
    }, { window: win, document: doc });
    assert.equal(adapter.error, null, JSON.stringify(adapter.error));
    const opts = bootMod.__bootCalls[2].options;
    assert.deepEqual(opts.fontAsset, { bytes: opts.fontAsset.bytes, weight: 700, family: 'DengXian' });
    assert.deepEqual(Array.from(opts.fontAsset.bytes), [1, 0, 3, 4]);
    assert.equal('fontAssets' in opts, false);
  }

  // 4) 非法 prebake weight：adapter fail-closed（ADAPTER_INVALID_PREBAKE），不进入 boot。
  {
    const { doc } = makeStubAdapterDoc();
    const win = makeStubWin(doc, makeFetchForPrebake(1));
    const adapter = await adapterMod.bootAirAdapter({
      gameId: 'fw-game', entry: 'index.html', engineBase: '../__engine/', gameBase: './game/',
      prebake: {
        rules: 'rules.apr1', keyframes: 'keyframes.json',
        fontAsset: { file: 'font.faf1', family: 'DengXian' },
        fallbackFontAssets: [{ file: 'font-fallback-1.faf1', weight: 0 }],
      },
    }, { window: win, document: doc });
    assert.equal(adapter.ready, false);
    assert.equal(adapter.error && adapter.error.code, 'ADAPTER_INVALID_PREBAKE');
    assert.equal(bootMod.__bootCalls.length, 3);
  }
});
