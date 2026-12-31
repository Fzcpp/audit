import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ADAPTER_RUNTIME_REL,
  CORE_WASM_BR_REL_PATH,
  CORE_WASM_REL_PATH,
  DEFAULT_ENGINE_ROOT,
  ENGINE_ASSET_FILES,
  ENGINE_BASE,
  ENGINE_DIR_NAME,
  GAME_BASE,
  PREBAKE_FONT_ASSET_FILENAME,
  PREBAKE_FONT_ASSET_FORMAT,
  PREBAKE_KEYFRAMES_FILENAME,
  PREBAKE_KEYFRAMES_FORMAT,
  PREBAKE_RULES_FILENAME,
  PREBAKE_RULES_FORMAT,
  SCENE_MODE,
  SCENE_SCHEMA,
  assertValidGameId,
  bakeGamePrebake,
  buildGameAdapter,
  buildSceneMetadata,
  copyEngineAssets,
  main,
  parseArgs,
  renderGameIndexHtml,
  renderSceneText,
  resolveGameEntry,
  toPosix,
} from '../../tools/browser-adapter/build-game-adapter.mjs';
import { bakeGameSiteRulesSync } from '../../tools/air-compiler/bake-rules.mjs';
import { decodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { decodeFontAsset } from '../../tools/font-asset-bake/font-asset-format.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const BUILDER = path.join(AUDIT_ROOT, 'tools', 'browser-adapter', 'build-game-adapter.mjs');
// Retired standalone per-kernel dist paths: fixtures still plant them so tests prove
// the single-core builder never copies or references them.
const LEGACY_LAYOUT_DIST = 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm';
const LEGACY_SHAPER_DIST = 'crates/audit-font-shaper/dist/audit_font_shaper.wasm';

// The prebake path (bakeGameSiteRulesSync) parses @keyframes through the bound
// value core adapter (no JS fallback after VALCUT); bind the real dist core
// like the offline compiler entry does.
const CORE_V5_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(
    path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm'),
  ))),
  {},
);
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const PRIOR_VALUE_CORE_PROVIDER = getValueCoreAdapterProvider();

before(() => {
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
});

after(() => {
  setValueCoreAdapterProvider(PRIOR_VALUE_CORE_PROVIDER ?? null);
});

function writeText(fileAbs, text) {
  fs.mkdirSync(path.dirname(fileAbs), { recursive: true });
  fs.writeFileSync(fileAbs, String(text).replace(/\r\n?/g, '\n'), 'utf8');
}

function readText(fileAbs) {
  return fs.readFileSync(fileAbs, 'utf8').replace(/\r\n?/g, '\n');
}

function collectRelFiles(dirAbs) {
  const out = [];
  const walk = (d, prefix) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(path.join(d, ent.name), rel);
      else out.push(rel);
    }
  };
  walk(dirAbs, '');
  return out;
}

function snapshotDir(root) {
  const map = new Map();
  for (const rel of collectRelFiles(root)) {
    map.set(rel, fs.readFileSync(path.join(root, ...rel.split('/'))));
  }
  return map;
}

function assertNoRuntimeMarker(text, label) {
  assert.equal(/20\d\d-\d\d-\d\dT/.test(text), false, `${label} 不得含运行期时间戳`);
  assert.equal(/generatedAt/i.test(text), false, `${label} 不得含 generatedAt`);
}

function assertNoMachineAbsPath(text, label) {
  assert.equal(/[A-Za-z]:\\/.test(text), false, `${label} 不得含 Windows 机器绝对路径`);
  assert.equal(/[A-Za-z]:\//.test(text), false, `${label} 不得含盘符绝对路径`);
  assert.equal(/file:\/\//i.test(text), false, `${label} 不得含 file://`);
  assert.equal(/\/Users\//.test(text), false, `${label} 不得含机器绝对路径`);
  assert.equal(/\/home\//.test(text), false, `${label} 不得含机器绝对路径`);
}

function assertNoAbsoluteSrc(text, label) {
  assert.equal(/(?:src|href)\s*=\s*["']\/src\//i.test(text), false, `${label} 不得引用绝对 /src`);
  assert.equal(/from\s+["']\/src\//i.test(text), false, `${label} 不得 import 绝对 /src`);
  assert.equal(/["']\/__engine\//.test(text), false, `${label} 不得引用绝对 /__engine`);
}

function assertNoOldOverlay(text, label) {
  for (const marker of [
    '__audit/overlay.mjs',
    'overlay.mjs',
    'overrides.json',
    'data-au-b',
    'data-au-t',
    'audit-webgl2-ui-overlay-project',
    'lowpoly:exit',
    '已回退原 DOM',
    'injectOverlayScript',
  ]) {
    assert.equal(text.includes(marker), false, `${label} 不得残留旧 overlay 标记 ${marker}`);
  }
}

function makeEngineFixture(tmp) {
  const engineRoot = path.join(tmp, 'engine');
  writeText(path.join(engineRoot, 'src', 'air-web-boot', 'index.mjs'), 'export const FAKE_BOOT = 1;\n');
  writeText(path.join(engineRoot, 'src', 'air-platform', 'browser-host.mjs'), 'export const FAKE_HOST = 1;\n');
  writeText(path.join(engineRoot, 'tools', 'air-sample-runner', 'browser-boot.mjs'), 'export const FAKE_BROWSER_BOOT = 1;\n');
  writeText(path.join(engineRoot, 'tools', 'air-sample-runner', 'step-clock.mjs'), 'export const FAKE_STEP_CLOCK = 1;\n');
  writeText(
    path.join(engineRoot, ...ADAPTER_RUNTIME_REL.split('/')),
    'export async function bootAirAdapter() { return null; }\n',
  );
  writeText(path.join(engineRoot, ...CORE_WASM_REL_PATH.split('/')), 'FAKE-CORE-WASM');
  writeText(path.join(engineRoot, ...CORE_WASM_BR_REL_PATH.split('/')), 'FAKE-CORE-WASM-BR');
  writeText(path.join(engineRoot, ...LEGACY_LAYOUT_DIST.split('/')), 'FAKE-LAYOUT-WASM');
  writeText(path.join(engineRoot, ...LEGACY_SHAPER_DIST.split('/')), 'FAKE-SHAPER-WASM');
  return engineRoot;
}

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// 最小合法 TTF 夹具（纯字节构造，不提交任何字体二进制）：cmap format 4 覆盖全部可打印
// ASCII 0x20..0x7E，各 95 个字形等宽 500 units，供应 FontAsset 烘焙测试。
function makeAsciiTtf() {
  const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
  const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
  const pushU32 = (arr, v) => {
    arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  };
  const bytesOf = (fn) => { const out = []; fn(out); return Uint8Array.from(out); };
  const first = 0x20;
  const last = 0x7e;
  const glyphCount = last - first + 2;
  const unitsPerEm = 1000;
  const cmap = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 2);
    pushU16(b, 0); pushU16(b, 3); pushU32(b, 20);
    pushU16(b, 3); pushU16(b, 1); pushU32(b, 20);
    pushU16(b, 4); pushU16(b, 32); pushU16(b, 0);
    pushU16(b, 4); pushU16(b, 4); pushU16(b, 1); pushU16(b, 0);
    for (const e of [last, 0xffff]) pushU16(b, e);
    pushU16(b, 0);
    for (const s of [first, 0xffff]) pushU16(b, s);
    for (const d of [1 - first, 1]) pushI16(b, d);
    for (let i = 0; i < 2; i += 1) pushU16(b, 0);
  });
  const head = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU32(b, 0x00010000); pushU32(b, 0); pushU32(b, 0x5f0f3cf5);
    pushU16(b, 0x0003); pushU16(b, unitsPerEm);
    pushU32(b, 0); pushU32(b, 0); pushU32(b, 0); pushU32(b, 0);
    pushI16(b, 0); pushI16(b, -200); pushI16(b, 1000); pushI16(b, 800);
    pushU16(b, 0); pushU16(b, 8); pushI16(b, 2); pushI16(b, 0); pushI16(b, 0);
  });
  const hhea = bytesOf((b) => {
    pushU32(b, 0x00010000);
    pushI16(b, 800); pushI16(b, -200); pushI16(b, 0);
    pushU16(b, 500); pushI16(b, 0); pushI16(b, 0); pushI16(b, 500);
    pushI16(b, 1); pushI16(b, 0); pushI16(b, 0);
    for (let i = 0; i < 4; i += 1) pushI16(b, 0);
    pushI16(b, 0); pushU16(b, glyphCount);
  });
  const maxp = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU16(b, glyphCount);
    for (let i = 0; i < 13; i += 1) pushU16(b, 0);
  });
  const hmtx = bytesOf((b) => {
    // glyph 0 (.notdef) 宽 1000，其余字形 500：FontAsset 覆盖探针按 advance != .notdef 判定。
    for (let i = 0; i < glyphCount; i += 1) { pushU16(b, i === 0 ? 1000 : 500); pushI16(b, 0); }
  });
  const loca = bytesOf((b) => {
    for (let i = 0; i <= glyphCount; i += 1) pushU16(b, 0);
  });
  const tables = [
    ['cmap', cmap],
    ['glyf', new Uint8Array(0)],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
  ].sort((a, c) => (a[0] < c[0] ? -1 : a[0] > c[0] ? 1 : 0));
  const numTables = tables.length;
  let entrySelector = 0;
  while ((1 << (entrySelector + 1)) <= numTables) entrySelector += 1;
  const searchRange = (1 << entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;
  const headerSize = 12 + numTables * 16;
  const out = new Uint8Array(headerSize + tables.reduce((sum, [, data]) => sum + ((data.length + 3) & ~3), 0));
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000);
  dv.setUint16(4, numTables);
  dv.setUint16(6, searchRange);
  dv.setUint16(8, entrySelector);
  dv.setUint16(10, rangeShift);
  let offset = headerSize;
  for (let i = 0; i < numTables; i += 1) {
    const [tag, data] = tables[i];
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k += 1) out[rec + k] = tag.charCodeAt(k);
    dv.setUint32(rec + 4, 0);
    dv.setUint32(rec + 8, offset);
    dv.setUint32(rec + 12, data.length);
    out.set(data, offset);
    offset += (data.length + 3) & ~3;
  }
  return out;
}

function makeGameWithSite(gamesRoot, id, title, entry) {
  const gameDir = path.join(gamesRoot, id);
  writeText(path.join(gameDir, 'lowpoly.json'), `${JSON.stringify({ id, title, entry }, null, 2)}\n`);
  const site = path.join(gameDir, 'site');
  const body = '<div id="app"></div><canvas id="stage"></canvas>';
  writeText(path.join(site, 'index.html'), `<!doctype html><html><head><title>${title}</title><link rel="stylesheet" href="./ui/style.css"></head><body>${body}<script src="./src/main.js"></script></body></html>\n`);
  writeText(path.join(site, 'game.html'), `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1><script src="./src/main.js"></script></body></html>\n`);
  writeText(path.join(site, 'ui', 'style.css'), `.card{background:rgba(10,20,40,.8)}\n`);
  writeText(path.join(site, 'src', 'main.js'), `window.__gameBooted = true;\n`);
  writeText(path.join(site, 'src', 'main.js.map'), `{"mappings":""}\n`);
  writeText(path.join(site, 'assets', 'tex.bin'), 'FAKE-TEX');
  // 旧 overlay 方案遗留物：新构建必须忽略，不写进 game/ 副本。
  writeText(path.join(site, '__audit', 'overlay.mjs'), '// OLD-OVERLAY\n');
  writeText(path.join(site, '__audit', 'overrides.json'), '{}\n');
  return gameDir;
}

function makeEnv(t, options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-air1-adapter-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const gamesRoot = path.join(tmp, 'games');
  makeGameWithSite(gamesRoot, 'alpha-game', '阿尔法游戏', 'game.html');
  makeGameWithSite(gamesRoot, 'beta-game', '贝塔游戏', 'index.html');
  const engineRoot = options.realEngine ? AUDIT_ROOT : makeEngineFixture(tmp);
  return {
    tmp,
    gamesRoot,
    engineRoot,
    outRoot: path.join(tmp, 'site', 'audit'),
  };
}

test('构建两款假游戏：AIR1 宿主页、game 副本、scene 元数据与确定性', (t) => {
  const { gamesRoot, engineRoot, outRoot } = makeEnv(t);
  const alpha = buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot, outRoot });
  const beta = buildGameAdapter({ gameId: 'beta-game', gamesRoot, engineRoot, outRoot });
  assert.equal(alpha.ok, true);
  assert.equal(beta.ok, true);
  assert.equal(alpha.scene.schema, SCENE_SCHEMA);
  assert.equal(alpha.scene.gameId, 'alpha-game');
  assert.equal(alpha.scene.title, '阿尔法游戏');
  assert.equal(alpha.scene.entry, 'game.html');
  assert.equal(alpha.scene.engineBase, ENGINE_BASE);
  assert.equal(alpha.scene.gameBase, GAME_BASE);
  assert.equal(alpha.scene.mode, SCENE_MODE);
  assert.equal(alpha.scene.prebake.rules, PREBAKE_RULES_FILENAME);
  assert.equal(alpha.scene.prebake.keyframes, PREBAKE_KEYFRAMES_FILENAME);
  assert.deepEqual(Object.keys(alpha.scene), [
    'schema', 'gameId', 'title', 'entry', 'engineBase', 'gameBase', 'mode', 'prebake',
  ]);

  for (const [id, entry] of [['alpha-game', 'game.html'], ['beta-game', 'index.html']]) {
    const gameOut = path.join(outRoot, id);
    const files = collectRelFiles(gameOut);
    assert.equal(files.includes('index.html'), true, `${id} 应有宿主 index.html`);
    assert.equal(files.includes('scene.json'), true, `${id} 应有 scene.json`);
    assert.equal(files.includes(PREBAKE_RULES_FILENAME), true, `${id} 应有预烘焙 rules.apr1`);
    assert.equal(files.includes(PREBAKE_KEYFRAMES_FILENAME), true, `${id} 应有 @keyframes sidecar`);
    assert.equal(files.includes(`game/${PREBAKE_RULES_FILENAME}`), false, `${id} 预烘焙产物不得混入 game/ 原站副本`);
    assert.equal(files.includes(`game/${entry}`), true, `${id} 应保留原入口文件 game/${entry}`);
    assert.equal(files.includes('game/src/main.js'), true, `${id} 应复制 game/src/main.js`);
    assert.equal(files.includes('game/ui/style.css'), true, `${id} 应复制 game/ui/style.css`);
    assert.equal(files.includes('game/assets/tex.bin'), true, `${id} 应复制 game/assets/tex.bin`);
    assert.equal(files.includes('game/src/main.js.map'), false, `${id} 不应复制 .map`);
    assert.equal(files.some((f) => f.startsWith('game/__audit')), false, `${id} 不应复制旧 __audit`);
    assert.equal(files.some((f) => f.includes('overlay.mjs') || f.includes('overrides.json')), false, `${id} 产物不得含旧 overlay/overrides`);
    assert.equal(fs.existsSync(path.join(gameOut, '__audit')), false, `${id} 不得生成 __audit`);

    const sceneRaw = readText(path.join(gameOut, 'scene.json'));
    const scene = JSON.parse(sceneRaw);
    assert.deepEqual(Object.keys(scene), [
      'schema', 'gameId', 'title', 'entry', 'engineBase', 'gameBase', 'mode', 'prebake',
    ]);
    assert.equal(scene.schema, 'audit-air1-project/2');
    assert.equal(scene.gameId, id);
    assert.equal(scene.entry, entry);
    assert.equal(scene.engineBase, '../__engine/');
    assert.equal(scene.gameBase, './game/');
    assert.equal(scene.mode, 'air1-webgl2');
    assertNoRuntimeMarker(sceneRaw, `${id} scene.json`);
    assertNoMachineAbsPath(sceneRaw, `${id} scene.json`);

    // 预烘焙 rules.apr1 + keyframes.json：字节/哈希与 scene 清单一致，APR1 头部有效。
    const rulesBytes = fs.readFileSync(path.join(gameOut, PREBAKE_RULES_FILENAME));
    const keyframesRaw = readText(path.join(gameOut, PREBAKE_KEYFRAMES_FILENAME));
    const keyframesDoc = JSON.parse(keyframesRaw);
    assert.equal(rulesBytes.subarray(0, 4).toString('latin1'), 'APR1');
    const decoded = decodePrecompiledRules(new Uint8Array(rulesBytes));
    assert.equal(scene.prebake.rulesFormat, PREBAKE_RULES_FORMAT);
    assert.equal(scene.prebake.rulesBytes, rulesBytes.byteLength);
    assert.equal(scene.prebake.rulesSha256, sha256Hex(rulesBytes));
    assert.equal(scene.prebake.ruleCount, decoded.rules.length);
    assert.equal(scene.prebake.keyframesFormat, PREBAKE_KEYFRAMES_FORMAT);
    assert.equal(scene.prebake.keyframesBytes, fs.statSync(path.join(gameOut, PREBAKE_KEYFRAMES_FILENAME)).size);
    assert.equal(scene.prebake.keyframesSha256, sha256Hex(fs.readFileSync(path.join(gameOut, PREBAKE_KEYFRAMES_FILENAME))));
    assert.equal(scene.prebake.keyframesCount, keyframesDoc.keyframes.length);
    assert.equal(keyframesDoc.format, PREBAKE_KEYFRAMES_FORMAT);
    assert.equal(keyframesDoc.version, 1);
    assert.equal(keyframesDoc.sourceCssSha256, scene.prebake.sourceCssSha256);
    assert.equal(scene.prebake.rulesVersion, 1);
    assert.equal(scene.prebake.keyframesVersion, 1);
    assert.equal(Number.isInteger(scene.prebake.diagnosticsCount), true);
    assert.equal(scene.prebake.rules, PREBAKE_RULES_FILENAME);
    assert.equal(scene.prebake.keyframes, PREBAKE_KEYFRAMES_FILENAME);
    assertNoRuntimeMarker(keyframesRaw, `${id} keyframes.json`);
    assertNoMachineAbsPath(keyframesRaw, `${id} keyframes.json`);

    const indexText = readText(path.join(gameOut, 'index.html'));
    assert.equal(indexText.includes(`../__engine/${ADAPTER_RUNTIME_REL}`), true, `${id} 宿主页应导入共享 AIR1 适配运行时`);
    assert.equal(indexText.includes('window.__auditAdapter = { schema: "audit-air1-adapter/1", kind: "air1-webgl2", ready: false, renderedText: [], error: null };'), true, `${id} 宿主页应初始化 __auditAdapter 契约`);
    assert.equal(indexText.includes('bootAirAdapter('), true, `${id} 宿主页应启动 bootAirAdapter`);
    assert.equal(indexText.includes('"schema":"audit-air1-project/2"'), true, `${id} 宿主页应内嵌 scene 配置`);
    assert.equal(indexText.includes('"engineBase":"../__engine/"'), true, `${id} 宿主页 engineBase 应相对`);
    assert.equal(indexText.includes('"gameBase":"./game/"'), true, `${id} 宿主页 gameBase 应相对`);
    assert.equal(indexText.includes('<div id="app">'), false, `${id} 宿主页不得包含原游戏 DOM UI`);
    assert.equal(indexText.includes('<canvas'), false, `${id} 宿主页不由静态 HTML 创建 canvas（由引擎创建 #air-canvas）`);
    assert.equal(/<base[\s>]/i.test(indexText), false, `${id} 不得写 base 标签`);
    assertNoAbsoluteSrc(indexText, `${id} index.html`);
    assertNoOldOverlay(indexText, `${id} index.html`);
    assertNoRuntimeMarker(indexText, `${id} index.html`);
    assertNoMachineAbsPath(indexText, `${id} index.html`);

    // 原 game 副本逐字节保留。
    const origMain = readText(path.join(gamesRoot, id, 'site', 'src', 'main.js'));
    assert.equal(readText(path.join(gameOut, 'game', 'src', 'main.js')), origMain);
    const origEntry = readText(path.join(gamesRoot, id, 'site', entry));
    assert.equal(readText(path.join(gameOut, 'game', entry)), origEntry, `${id} 原入口在 game/ 中应原样保留`);
  }

  // 共享 __engine 结构。
  const engineOut = path.join(outRoot, ENGINE_DIR_NAME);
  const engineFiles = collectRelFiles(engineOut);
  for (const required of [
    'src/air-web-boot/index.mjs',
    'src/air-platform/browser-host.mjs',
    'tools/air-sample-runner/browser-boot.mjs',
    'tools/air-sample-runner/step-clock.mjs',
    ADAPTER_RUNTIME_REL,
    CORE_WASM_REL_PATH,
    CORE_WASM_BR_REL_PATH,
  ]) {
    assert.equal(engineFiles.includes(required), true, `__engine 缺少 ${required}`);
  }
  for (const legacyRel of [LEGACY_LAYOUT_DIST, LEGACY_SHAPER_DIST]) {
    assert.equal(engineFiles.includes(legacyRel), false, `默认 __engine 不应复制独立 wasm ${legacyRel}`);
  }
  assert.equal(readText(path.join(engineOut, ...CORE_WASM_REL_PATH.split('/'))), 'FAKE-CORE-WASM');
  assert.equal(readText(path.join(engineOut, ...CORE_WASM_BR_REL_PATH.split('/'))), 'FAKE-CORE-WASM-BR');
  assert.equal(
    readText(path.join(engineOut, 'tools', 'air-sample-runner', 'step-clock.mjs')),
    'export const FAKE_STEP_CLOCK = 1;\n',
  );

  // 两次构建逐字节一致（含共享 __engine）。
  const before = snapshotDir(outRoot);
  buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot, outRoot });
  buildGameAdapter({ gameId: 'beta-game', gamesRoot, engineRoot, outRoot });
  const after = snapshotDir(outRoot);
  assert.deepEqual(Array.from(after.keys()).sort(), Array.from(before.keys()).sort(), '重建文件集应一致');
  for (const [rel, buf] of before) {
    assert.equal(Buffer.compare(buf, after.get(rel)), 0, `${rel} 两次构建应逐字节一致`);
  }
});

test('共享 __engine 幂等重生成且不删除其它游戏目录', (t) => {
  const { gamesRoot, engineRoot, outRoot } = makeEnv(t);
  buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot, outRoot });
  const otherGameKeep = path.join(outRoot, 'other-game', 'keep.txt');
  writeText(otherGameKeep, 'keep-me\n');
  const engineOut = path.join(outRoot, ENGINE_DIR_NAME);
  fs.rmSync(path.join(engineOut, 'src'), { recursive: true, force: true });
  writeText(path.join(engineOut, 'stale.txt'), 'stale');

  buildGameAdapter({ gameId: 'beta-game', gamesRoot, engineRoot, outRoot });
  assert.equal(readText(otherGameKeep), 'keep-me\n', '其它游戏目录不得被删除');
  assert.equal(fs.existsSync(path.join(outRoot, 'alpha-game', 'index.html')), true, '先前游戏产物应保留');
  assert.equal(fs.existsSync(path.join(engineOut, 'stale.txt')), false, '__engine 应整目录重生成，清除陈旧文件');
  assert.equal(fs.existsSync(path.join(engineOut, 'src', 'air-web-boot', 'index.mjs')), true, '__engine 应恢复完整资产');
});

test('旧 overlay 运行时与 overrides 已从构建链清除', () => {
  assert.equal(fs.existsSync(path.join(AUDIT_ROOT, 'tools', 'browser-adapter', 'runtime', 'overlay.mjs')), false);
  assert.equal(fs.existsSync(path.join(AUDIT_ROOT, 'tools', 'browser-adapter', 'overrides')), false);
  const adapterSrc = readText(path.join(AUDIT_ROOT, ...ADAPTER_RUNTIME_REL.split('/')));
  assert.equal(/from\s+['"]node:/.test(adapterSrc), false, 'air-adapter 不得导入 node: 模块');
  assert.equal(adapterSrc.includes('overlay.mjs'), false, 'air-adapter 不得引用旧 overlay');
  assert.equal(adapterSrc.includes('createAirGameBoot'), true, 'air-adapter 应使用 createAirGameBoot');
  assert.equal(adapterSrc.includes('createBrowserMetricsProvider'), false, 'air-adapter 不得回退 Canvas measureText 度量');
  assert.equal(adapterSrc.includes('browser-font-metrics'), false, 'air-adapter 不得引用已删除的 Canvas 度量提供器');
  assert.equal(adapterSrc.includes('ADAPTER_FONT_ASSET_REQUIRED'), true, 'air-adapter 缺 FontAsset 必须 fail-closed');
  assert.equal(adapterSrc.includes('bootOptions.fontAsset'), true, 'air-adapter 应把预烘焙 FontAsset 字节注入 boot');
  assert.equal(adapterSrc.includes('window.__auditAdapter'), true, 'air-adapter 应发布 __auditAdapter');
  assert.equal(adapterSrc.includes('auditAdapterState'), true, 'air-adapter 应设置 dataset 状态');
  assert.equal(adapterSrc.includes('resolveAdapterPrebakeBootOptions'), true, 'air-adapter 应解析 scene.prebake 并以预烘焙默认为 boot 输入');
  assert.equal(adapterSrc.includes('allowCssTextCompile'), true, 'air-adapter 应支持显式 allowCssTextCompile 回退');
  assert.equal(adapterSrc.includes('bootOptions.prebake'), true, 'air-adapter 应转发 prebake 描述符');
  assert.equal(adapterSrc.includes('CORE_WASM_REL_PATH'), true, 'air-adapter 默认读取统一核心 audit_core.wasm 路径');
  assert.equal(adapterSrc.includes('loadCoreWasmAsync'), true, 'air-adapter 应经 core-loader 校验统一核心');
  assert.equal(adapterSrc.includes('unifiedCore'), true, 'air-adapter 应向 boot 转发 unifiedCore handle');
  assert.equal(adapterSrc.includes('decompressWasmBr'), true, 'air-adapter 应支持 .wasm.br 回退解压');
  assert.equal(adapterSrc.includes('assertNoLegacyAdapterWasm'), true, 'air-adapter 应对退役 legacy 请求 fail-closed');
  assert.equal(adapterSrc.includes('crates/audit-font-shaper'), false, 'air-adapter 不得引用独立 shaper dist');
  assert.equal(adapterSrc.includes('crates/audit-layout-kernel'), false, 'air-adapter 不得引用独立 layout dist');
  assert.equal(adapterSrc.includes('bootInput.unifiedCore'), true, 'air-adapter 应向 boot 转发 unifiedCore handle，由 runtime 解析 render-plan core adapter');
});

test('真实引擎根构建：共享 __engine 复制统一核心 wasm(.br) 与运行时最小集合', (t) => {
  const { gamesRoot, engineRoot, outRoot } = makeEnv(t, { realEngine: true });
  const result = buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot, outRoot });
  assert.equal(result.ok, true);
  const engineOut = path.join(outRoot, ENGINE_DIR_NAME);
  const copied = [
    'src/air-web-boot/boot.mjs',
    'src/air-web-boot/index.mjs',
    'src/air-platform/browser-host.mjs',
    'tools/air-sample-runner/browser-boot.mjs',
    'tools/air-sample-runner/step-clock.mjs',
    ADAPTER_RUNTIME_REL,
  ];
  for (const rel of copied) {
    const srcAbs = path.join(engineRoot, ...rel.split('/'));
    const dstAbs = path.join(engineOut, ...rel.split('/'));
    assert.equal(fs.existsSync(dstAbs), true, `__engine 缺少 ${rel}`);
    assert.equal(Buffer.compare(fs.readFileSync(srcAbs), fs.readFileSync(dstAbs)), 0, `${rel} 应与引擎源逐字节一致`);
  }
  for (const wasmRel of [CORE_WASM_REL_PATH, CORE_WASM_BR_REL_PATH]) {
    const srcBuf = fs.readFileSync(path.join(engineRoot, ...wasmRel.split('/')));
    const dstBuf = fs.readFileSync(path.join(engineOut, ...wasmRel.split('/')));
    assert.ok(srcBuf.length > 1024, `${wasmRel} 源 wasm 应非空`);
    assert.equal(Buffer.compare(srcBuf, dstBuf), 0, `${wasmRel} 应逐字节复制`);
  }
  for (const legacyRel of [LEGACY_LAYOUT_DIST, LEGACY_SHAPER_DIST]) {
    assert.equal(fs.existsSync(path.join(engineOut, ...legacyRel.split('/'))), false, `默认构建不应复制独立 wasm ${legacyRel}`);
  }
  // 真实 README 里的绝对 /src 路径与旧 overlay 都不应出现在产物中。
  const indexText = readText(path.join(outRoot, 'alpha-game', 'index.html'));
  assertNoAbsoluteSrc(indexText, 'alpha index.html');
  assertNoOldOverlay(indexText, 'alpha index.html');
  assert.equal(fs.existsSync(path.join(outRoot, 'alpha-game', 'game', '__audit')), false);
});

test('legacy 显式路径（--legacy-wasm / options.legacyWasm）已退役并 fail-closed，scene 永不写 legacyWasm', (t) => {
  const { tmp, gamesRoot, outRoot } = makeEnv(t);
  const legacyOnlyEngine = path.join(tmp, 'legacy-only-engine');
  writeText(path.join(legacyOnlyEngine, 'src', 'air-web-boot', 'index.mjs'), 'export const FAKE_BOOT = 1;\n');
  writeText(path.join(legacyOnlyEngine, 'src', 'air-platform', 'browser-host.mjs'), 'export const FAKE_HOST = 1;\n');
  writeText(path.join(legacyOnlyEngine, 'tools', 'air-sample-runner', 'browser-boot.mjs'), 'export const FAKE_BROWSER_BOOT = 1;\n');
  writeText(path.join(legacyOnlyEngine, 'tools', 'air-sample-runner', 'step-clock.mjs'), 'export const FAKE_STEP_CLOCK = 1;\n');
  writeText(path.join(legacyOnlyEngine, ...ADAPTER_RUNTIME_REL.split('/')), 'export async function bootAirAdapter() { return null; }\n');
  writeText(path.join(legacyOnlyEngine, ...LEGACY_LAYOUT_DIST.split('/')), 'FAKE-LAYOUT-WASM');
  writeText(path.join(legacyOnlyEngine, ...LEGACY_SHAPER_DIST.split('/')), 'FAKE-SHAPER-WASM');

  // 只有独立 legacy wasm、缺统一核心的引擎对默认模式 fail-closed（缺 audit_core.wasm）。
  assert.throws(
    () => buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot: legacyOnlyEngine, outRoot }),
    /Audit 引擎资产缺失.*audit_core\.wasm/,
  );
  // 显式 legacy 选项不再复活独立双 wasm：一律 fail-closed。
  for (const legacyWasm of [true, 'yes', 1]) {
    assert.throws(
      () => buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot: legacyOnlyEngine, outRoot, legacyWasm }),
      /legacyWasm.*已退役/,
      String(legacyWasm),
    );
  }
  assert.throws(
    () => copyEngineAssets({ engineRoot: legacyOnlyEngine, outRoot, legacyWasm: true }),
    /legacyWasm.*已退役/,
  );
  assert.throws(
    () => buildSceneMetadata({ gameId: 'alpha-game', title: 't', entry: 'index.html', legacyWasm: true }),
    /legacyWasm.*已退役/,
  );
  // 显式 false 保持单核心：缺核心仍 fail-closed。
  assert.throws(
    () => buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot: legacyOnlyEngine, outRoot, legacyWasm: false }),
    /Audit 引擎资产缺失.*audit_core\.wasm/,
  );
  assert.equal(fs.existsSync(path.join(outRoot, 'alpha-game')), false, 'legacy 拒绝不得产出半成品');

  // 统一核心引擎：产物只带核心 wasm(.br)，scene 不含 legacyWasm。
  const coreOnlyEngine = makeEngineFixture(path.join(tmp, 'core-only'));
  const built = buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot: coreOnlyEngine, outRoot });
  assert.equal('legacyWasm' in built, false);
  assert.equal('legacyWasm' in built.scene, false);
  const scene = JSON.parse(readText(path.join(outRoot, 'alpha-game', 'scene.json')));
  assert.equal('legacyWasm' in scene, false);
  const files = collectRelFiles(path.join(outRoot, ENGINE_DIR_NAME));
  assert.equal(files.includes(CORE_WASM_REL_PATH), true);
  assert.equal(files.includes(CORE_WASM_BR_REL_PATH), true);
  assert.equal(files.includes(LEGACY_LAYOUT_DIST), false);
  assert.equal(files.includes(LEGACY_SHAPER_DIST), false);

  // 资产清单只含统一核心 wasm(.br)，不含任何独立内核 dist。
  assert.equal(ENGINE_ASSET_FILES.some((a) => a.dest === CORE_WASM_REL_PATH), true);
  assert.equal(ENGINE_ASSET_FILES.some((a) => a.dest === CORE_WASM_BR_REL_PATH), true);
  assert.equal(ENGINE_ASSET_FILES.some((a) => a.dest === LEGACY_LAYOUT_DIST || a.dest === LEGACY_SHAPER_DIST), false);

  // CLI --legacy-wasm 退役：非零退出且不产出目录。
  const cli = spawnSync(process.execPath, [BUILDER, '--game', 'alpha-game', '--games-root', gamesRoot, '--engine-root', coreOnlyEngine, '--out-root', path.join(tmp, 'cli', 'audit'), '--legacy-wasm'], { encoding: 'utf8' });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /--legacy-wasm 已退役/);
  assert.equal(fs.existsSync(path.join(tmp, 'cli', 'audit', 'alpha-game')), false);
});

test('entry 读取顺序：--entry 优先级高于 lowpoly.json', (t) => {
  const { gamesRoot, engineRoot, outRoot } = makeEnv(t);
  assert.equal(resolveGameEntry({ gameId: 'alpha-game', gamesRoot }).entry, 'game.html');
  assert.equal(resolveGameEntry({ gameId: 'alpha-game', gamesRoot, entryArg: 'index.html' }).entry, 'index.html');
  const res = buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot, outRoot, entryArg: 'index.html' });
  assert.equal(res.scene.entry, 'index.html');
  const scene = JSON.parse(readText(path.join(outRoot, 'alpha-game', 'scene.json')));
  assert.equal(scene.entry, 'index.html');
  const indexText = readText(path.join(outRoot, 'alpha-game', 'index.html'));
  assert.equal(indexText.includes('"entry":"index.html"'), true);
});

test('缺少原站目录、缺少引擎资产与非法 id/entry 构建失败', (t) => {
  const { tmp, gamesRoot, engineRoot, outRoot } = makeEnv(t);
  const ghostDir = path.join(gamesRoot, 'ghost-game');
  writeText(path.join(ghostDir, 'lowpoly.json'), `${JSON.stringify({ id: 'ghost-game', entry: 'index.html' })}\n`);
  assert.throws(
    () => buildGameAdapter({ gameId: 'ghost-game', gamesRoot, engineRoot, outRoot }),
    /原站目录不存在/,
  );
  assert.throws(() => assertValidGameId('../evil'), /非法游戏 id/);
  assert.throws(() => assertValidGameId('a/b'), /非法游戏 id/);
  assert.throws(() => resolveGameEntry({ gameId: 'alpha-game', gamesRoot, entryArg: '../index.html' }), /entry 非法/);
  assert.equal(fs.existsSync(path.join(outRoot, 'ghost-game')), false, '失败时不得留下游戏目录');

  const brokenEngine = path.join(tmp, 'broken-engine');
  fs.mkdirSync(brokenEngine, { recursive: true });
  assert.throws(
    () => buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot: brokenEngine, outRoot }),
    /Audit 引擎资产缺失/,
  );
  assert.equal(fs.existsSync(path.join(outRoot, 'alpha-game')), false, '引擎缺失时不得产出半成品');
});

test('CLI 参数解析、必填校验、子进程输出与批量构建', (t) => {
  const { gamesRoot, engineRoot, outRoot } = makeEnv(t);
  const opts = parseArgs(['--game', 'alpha-game', '--games-root', '/tmp/games', '--out-root', '/tmp/out']);
  assert.equal(opts.game, 'alpha-game');
  assert.equal(opts.gamesRoot, '/tmp/games');
  assert.equal('legacyWasm' in opts, false);
  assert.throws(() => parseArgs(['--game', 'alpha-game', '--legacy-wasm']), /--legacy-wasm 已退役/);
  assert.throws(() => parseArgs(['--game', 'alpha-game', '--legacy-wasm=true']), /--legacy-wasm 已退役/);
  assert.throws(() => parseArgs(['--game', 'alpha-game', '--legacy-wasm=false']), /--legacy-wasm 已退役/);
  const batch = parseArgs(['--games', 'alpha-game, beta-game', '--games-root=/tmp/games', '--out-root=/tmp/out', '--engine-root=/tmp/engine']);
  assert.deepEqual(batch.games, ['alpha-game', 'beta-game']);
  assert.throws(() => main(['--game', 'x']), /--games-root/);
  assert.throws(() => main(['--game', 'x', '--games-root', '/tmp/games']), /--out-root/);
  assert.throws(() => main(['--games-root', '/tmp/games', '--out-root', '/tmp/out']), /--game 或 --games/);
  assert.throws(() => main(['--game', 'x', '--games', 'y', '--games-root', '/tmp/games', '--out-root', '/tmp/out']), /不能同时使用/);

  const run = spawnSync(process.execPath, [BUILDER, '--game', 'alpha-game', '--games-root', gamesRoot, '--engine-root', engineRoot, '--out-root', outRoot], { encoding: 'utf8' });
  assert.equal(run.status, 0, `单款构建应成功：${run.stderr}`);
  const lines = run.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 1);
  const last = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(last).sort(), ['game', 'ok', 'out']);
  assert.equal(last.game, 'alpha-game');
  assert.equal(last.ok, true);
  assert.equal(toPosix(last.out).endsWith('/alpha-game') || last.out === 'alpha-game', true, `out 应为相对路径：${last.out}`);

  const batchRun = spawnSync(process.execPath, [BUILDER, '--games', 'alpha-game,beta-game', '--games-root', gamesRoot, '--engine-root', engineRoot, '--out-root', outRoot], { encoding: 'utf8' });
  assert.equal(batchRun.status, 0, `批量构建应成功：${batchRun.stderr}`);
  const batchLines = batchRun.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(batchLines.map((x) => x.game), ['alpha-game', 'beta-game']);
  assert.deepEqual(batchLines.map((x) => x.ok), [true, true]);

  const bad = spawnSync(process.execPath, [BUILDER, '--game', 'alpha-game', '--out-root', outRoot], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--games-root/);
  const ghost = spawnSync(process.execPath, [BUILDER, '--game', 'no-such-game', '--games-root', gamesRoot, '--engine-root', engineRoot, '--out-root', path.join(outRoot, 'bad')], { encoding: 'utf8' });
  assert.notEqual(ghost.status, 0);
  assert.match(ghost.stderr, /游戏目录不存在/);
});

test('宿主页渲染纯函数：转义、相对 URL 与配置内嵌', () => {
  const scene = buildSceneMetadata({ gameId: 'g1', title: 'A <script> "x"', entry: 'index.html' });
  const html = renderGameIndexHtml({ title: scene.title, scene });
  assert.equal(html.includes('<title>A &lt;script&gt; &quot;x&quot;</title>'), true);
  assert.equal((html.match(/<script\b/g) || []).length, 2);
  assert.equal((html.match(/<\/script>/g) || []).length, 2);
  assert.equal(html.includes('bootAirAdapter({'), true);
  assert.equal(html.includes('<link rel="icon" href="data:,">'), true);
  assertNoAbsoluteSrc(html, 'rendered host page');
  assert.equal(html.includes('https://'), false, '宿主页不得含绝对 URL');
  const sceneText = renderSceneText(scene);
  assert.equal(sceneText.endsWith('\n'), true);
  assert.equal(sceneText.includes('\r'), false);
  assert.deepEqual(JSON.parse(sceneText), scene);
  assert.equal(ENGINE_ASSET_FILES.some((a) => a.dest === `tools/browser-adapter/runtime/air-adapter.mjs`), true);
  assert.equal(DEFAULT_ENGINE_ROOT, AUDIT_ROOT);
});

test('copyEngineAssets 可直接调用且校验引擎根', (t) => {
  const { tmp, engineRoot, outRoot } = makeEnv(t);
  const res = copyEngineAssets({ engineRoot, outRoot });
  assert.equal(res.copiedFiles >= 7, true);
  assert.equal(fs.existsSync(path.join(outRoot, ENGINE_DIR_NAME, 'src', 'air-web-boot', 'index.mjs')), true);
  assert.throws(() => copyEngineAssets({ engineRoot: path.join(tmp, 'missing'), outRoot }), /引擎根目录不存在/);
});

test('预烘焙默认：@keyframes 侧车、诊断计数与 bakeGameSiteRulesSync 字节等价', (t) => {
  const { tmp, gamesRoot, engineRoot, outRoot } = makeEnv(t);
  const id = 'keyframe-game';
  const gameDir = path.join(gamesRoot, id);
  writeText(path.join(gameDir, 'lowpoly.json'), `${JSON.stringify({ id, title: 'Keyframe Game', entry: 'index.html' })}\n`);
  const siteDir = path.join(gameDir, 'site');
  writeText(
    path.join(siteDir, 'index.html'),
    '<!doctype html><html><head><style>@keyframes pulse { from { opacity: 0; } to { opacity: 1; } } .card { animation: pulse 1s linear; width: 80px; color: #123456; }</style></head><body><div class="card">hi</div></body></html>\n',
  );
  const result = buildGameAdapter({ gameId: id, gamesRoot, engineRoot, outRoot });
  assert.equal(result.ok, true);
  const gameOut = path.join(outRoot, id);
  const rulesBytes = fs.readFileSync(path.join(gameOut, PREBAKE_RULES_FILENAME));
  const keyframesDoc = JSON.parse(readText(path.join(gameOut, PREBAKE_KEYFRAMES_FILENAME)));
  assert.equal(result.prebake.ruleCount, 1);
  assert.equal(result.prebake.keyframesCount, 1);
  assert.ok(result.prebake.diagnosticsCount >= 1, '@keyframes 诊断应计入 diagnosticsCount');
  assert.equal(result.scene.prebake.keyframesCount, 1);
  assert.equal(keyframesDoc.keyframes.length, 1);
  assert.equal(keyframesDoc.keyframes[0].name, 'pulse');
  assert.deepEqual(keyframesDoc.keyframes[0].frames.map((f) => f.offset), [0, 1]);
  assert.equal(keyframesDoc.keyframes[0].frames[0].declarations.opacity, '0');
  assert.equal(keyframesDoc.keyframes[0].frames[1].declarations.opacity, '1');
  // 与直接 bakeGameSiteRulesSync 逐字节一致（离线烘焙单一事实源）。
  const direct = bakeGameSiteRulesSync({ siteDir, entryHtml: 'index.html' });
  assert.equal(Buffer.compare(rulesBytes, Buffer.from(direct.bytes)), 0);
  assert.equal(direct.keyframes.length, 1);
  assert.equal(sha256Hex(rulesBytes), result.scene.prebake.rulesSha256);
  assert.equal(sha256Hex(fs.readFileSync(path.join(gameOut, PREBAKE_KEYFRAMES_FILENAME))), result.scene.prebake.keyframesSha256);
  assert.equal(keyframesDoc.sourceCssSha256, direct.sourceCssSha256);
  assert.equal(result.scene.prebake.sourceCssSha256, direct.sourceCssSha256);
});

test('预烘焙失败闭合：缺失本地外链样式表时构建失败且不留下游戏半成品', (t) => {
  const { gamesRoot, engineRoot, outRoot } = makeEnv(t);
  const id = 'broken-css-game';
  const gameDir = path.join(gamesRoot, id);
  writeText(path.join(gameDir, 'lowpoly.json'), `${JSON.stringify({ id, entry: 'index.html' })}\n`);
  writeText(
    path.join(gameDir, 'site', 'index.html'),
    '<!doctype html><html><head><link rel="stylesheet" href="./missing.css"></head><body><div>x</div></body></html>\n',
  );
  assert.throws(
    () => buildGameAdapter({ gameId: id, gamesRoot, engineRoot, outRoot }),
    /预烘焙规则失败/,
  );
  assert.equal(fs.existsSync(path.join(outRoot, id)), false, '构建失败不得留下游戏目录');
});

test('可选 FontAsset：显式 --font 烘焙 font.faf1，缺字形 fail-closed；无 --font 不产生 font.faf1', (t) => {
  const { tmp, gamesRoot, engineRoot, outRoot } = makeEnv(t);
  const ttfPath = path.join(tmp, 'ascii-fixture.ttf');
  fs.writeFileSync(ttfPath, makeAsciiTtf());

  // ASCII-only 站点：FontAsset 覆盖全部可打印 ASCII 字形。
  const id = 'ascii-game';
  const gameDir = path.join(gamesRoot, id);
  writeText(path.join(gameDir, 'lowpoly.json'), `${JSON.stringify({ id, title: 'Ascii Game', entry: 'index.html' })}\n`);
  writeText(
    path.join(gameDir, 'site', 'index.html'),
    '<!doctype html><html><head><style>.box { width: 24px; height: 12px; color: #ffffff; }</style></head><body><div class="box">A V 1 2 3</div></body></html>\n',
  );
  const built = buildGameAdapter({ gameId: id, gamesRoot, engineRoot, outRoot, fontPath: ttfPath, fontAssetFamily: 'TestSans' });
  const gameOut = path.join(outRoot, id);
  assert.equal(fs.existsSync(path.join(gameOut, PREBAKE_FONT_ASSET_FILENAME)), true, '应写出 font.faf1');
  const fontBytes = fs.readFileSync(path.join(gameOut, PREBAKE_FONT_ASSET_FILENAME));
  const decoded = decodeFontAsset(new Uint8Array(fontBytes));
  const manifest = built.scene.prebake.fontAsset;
  assert.equal(manifest.file, PREBAKE_FONT_ASSET_FILENAME);
  assert.equal(manifest.format, PREBAKE_FONT_ASSET_FORMAT);
  assert.equal(manifest.formatVersion, 2);
  assert.equal(manifest.family, 'TestSans');
  assert.equal(manifest.bytes, fontBytes.byteLength);
  assert.equal(manifest.sha256, sha256Hex(fontBytes));
  assert.equal(manifest.fontHash, decoded.fontHash);
  assert.equal(manifest.glyphCount, decoded.glyphCount);
  assert.equal(manifest.kernPairCount, decoded.kernPairs.length);
  assert.ok(manifest.codePointCount >= 95, '字符集至少包含可打印 ASCII');
  assertNoRuntimeMarker(JSON.stringify(manifest), 'scene.prebake.fontAsset');
  assertNoMachineAbsPath(JSON.stringify(manifest), 'scene.prebake.fontAsset');

  // 无 --font：不产生 font.faf1，scene.prebake 无 fontAsset 字段。
  const plain = buildGameAdapter({ gameId: 'beta-game', gamesRoot, engineRoot, outRoot });
  assert.equal(fs.existsSync(path.join(outRoot, 'beta-game', PREBAKE_FONT_ASSET_FILENAME)), false);
  assert.equal('fontAsset' in plain.scene.prebake, false);

  // 站点含非 ASCII 文本时 ASCII 字体缺字形 → 构建 fail-closed。
  assert.throws(
    () => buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot, outRoot, fontPath: ttfPath }),
    /缺少.*字形.*FontAsset 烘焙 fail-closed/,
  );
  assert.equal(fs.existsSync(path.join(outRoot, 'alpha-game')), false, 'FontAsset 缺字形失败不得留下半成品');
});

test('parseArgs 支持 --font 与 --font-family，CLI 构建携带可选 FontAsset', (t) => {
  const { tmp, gamesRoot, engineRoot, outRoot } = makeEnv(t);
  const parsed = parseArgs(['--game', 'g', '--games-root', '/g', '--out-root', '/o', '--font', '/tmp/x.ttf', '--font-family=TestSans']);
  assert.equal(parsed.font, '/tmp/x.ttf');
  assert.equal(parsed.fontFamily, 'TestSans');
  const ttfPath = path.join(tmp, 'cli.ttf');
  fs.writeFileSync(ttfPath, makeAsciiTtf());
  const id = 'cli-ascii';
  const gameDir = path.join(gamesRoot, id);
  writeText(path.join(gameDir, 'lowpoly.json'), `${JSON.stringify({ id, entry: 'index.html' })}\n`);
  writeText(path.join(gameDir, 'site', 'index.html'), '<!doctype html><html><body><div>ASCII 123</div></body></html>\n');
  const run = spawnSync(process.execPath, [BUILDER, '--game', id, '--games-root', gamesRoot, '--engine-root', engineRoot, '--out-root', outRoot, '--font', ttfPath, '--font-family', 'CliFont'], { encoding: 'utf8' });
  assert.equal(run.status, 0, `CLI 构建应成功：${run.stderr}`);
  assert.equal(fs.existsSync(path.join(outRoot, id, PREBAKE_FONT_ASSET_FILENAME)), true);
  const scene = JSON.parse(readText(path.join(outRoot, id, 'scene.json')));
  assert.equal(scene.prebake.fontAsset.family, 'CliFont');
});

test('offline baker self-binds value-core adapter when global provider is unbound (CLI standalone contract)', (t) => {
  const { gamesRoot, engineRoot, outRoot } = makeEnv(t);
  const id = 'unbound-keyframe-game';
  const gameDir = path.join(gamesRoot, id);
  writeText(path.join(gameDir, 'lowpoly.json'), `${JSON.stringify({ id, title: 'Unbound Keyframes', entry: 'index.html' })}\n`);
  const siteDir = path.join(gameDir, 'site');
  writeText(
    path.join(siteDir, 'index.html'),
    '<!doctype html><html><head><style>@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } } .box { animation: spin 1s linear infinite; }</style></head><body><div class="box">x</div></body></html>\n',
  );

  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(null);
  try {
    assert.equal(getValueCoreAdapterProvider(), null, 'provider must start unbound');
    const baked = bakeGameSiteRulesSync({ siteDir, entryHtml: 'index.html' });
    assert.equal(baked.keyframesCount, 1);
    assert.equal(baked.keyframes.length, 1);
    assert.equal(baked.keyframes[0].name, 'spin');
    assert.equal(baked.keyframes[0].frames.length, 2);
    assert.equal(baked.keyframes[0].frames[0].offset, 0);
    assert.equal(baked.keyframes[0].frames[1].offset, 1);
    assert.equal(baked.keyframes[0].frames[0].declarations.transform, 'rotate(0deg)');
    assert.equal(baked.keyframes[0].frames[1].declarations.transform, 'rotate(360deg)');
    assert.ok(baked.ruleCount >= 1, 'animation rule should be baked');
    assert.equal(getValueCoreAdapterProvider(), null, 'offline baker must restore unbound provider state');

    const built = buildGameAdapter({ gameId: id, gamesRoot, engineRoot, outRoot });
    assert.equal(built.ok, true);
    assert.equal(built.prebake.keyframesCount, 1);
    assert.equal(built.scene.prebake.keyframesCount, 1);
    assert.ok(built.scene.prebake.ruleCount >= 1, 'scene prebake should record baked rule count');
    assert.equal(getValueCoreAdapterProvider(), null, 'adapter build must restore unbound provider state');
    const keyframesDoc = JSON.parse(readText(path.join(outRoot, id, PREBAKE_KEYFRAMES_FILENAME)));
    assert.equal(keyframesDoc.keyframes.length, 1);
    assert.equal(keyframesDoc.keyframes[0].name, 'spin');
    assert.equal(keyframesDoc.keyframes[0].frames.length, 2);
    assert.equal(fs.existsSync(path.join(outRoot, id, PREBAKE_RULES_FILENAME)), true);
    assert.equal(fs.existsSync(path.join(outRoot, id, 'scene.json')), true);
  } finally {
    setValueCoreAdapterProvider(previous ?? null);
  }
});

test('CLI standalone child process self-binds value-core adapter with no external provider', (t) => {
  const { tmp, gamesRoot, engineRoot } = makeEnv(t);
  const id = 'cli-unbound-game';
  const gameDir = path.join(gamesRoot, id);
  writeText(path.join(gameDir, 'lowpoly.json'), `${JSON.stringify({ id, title: 'CLI Unbound', entry: 'index.html' })}\n`);
  writeText(
    path.join(gameDir, 'site', 'index.html'),
    '<!doctype html><html><head><style>@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } } .box { animation: spin 1s linear infinite; }</style></head><body><div class="box">x</div></body></html>\n',
  );
  const ttfPath = path.join(tmp, 'cli-unbound.ttf');
  fs.writeFileSync(ttfPath, makeAsciiTtf());
  const cliOutRoot = path.join(tmp, 'cli-out');
  const run = spawnSync(
    process.execPath,
    [BUILDER, '--game', id, '--games-root', gamesRoot, '--out-root', cliOutRoot, '--engine-root', engineRoot, '--font', ttfPath],
    { encoding: 'utf8', env: { ...process.env } },
  );
  assert.equal(run.status, 0, `CLI 子进程应成功：${run.stderr}`);
  const lines = run.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 1);
  const payload = JSON.parse(lines[0]);
  assert.equal(payload.game, id);
  assert.equal(payload.ok, true);
  const gameOut = path.join(cliOutRoot, id);
  assert.equal(fs.existsSync(path.join(gameOut, PREBAKE_RULES_FILENAME)), true);
  assert.equal(fs.existsSync(path.join(gameOut, 'scene.json')), true);
  const scene = JSON.parse(readText(path.join(gameOut, 'scene.json')));
  assert.notEqual(scene.prebake, null);
  assert.notEqual(scene.prebake, undefined);
  assert.equal(scene.prebake.keyframesCount, 1);
  assert.ok(scene.prebake.ruleCount >= 1, 'scene prebake should record baked rule count');
  const keyframesDoc = JSON.parse(readText(path.join(gameOut, PREBAKE_KEYFRAMES_FILENAME)));
  assert.equal(keyframesDoc.keyframes.length, 1);
  assert.equal(keyframesDoc.keyframes[0].name, 'spin');
  assert.equal(keyframesDoc.keyframes[0].frames.length, 2);
});
