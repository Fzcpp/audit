// M275: the generated wx launcher wasm probe must run at most once per launch
// (at engine boot for engine-bundle builds; on the first game subpackage
// success for explicit --probe-only builds) and never re-instantiate the
// canonical core pair on every game subpackage load. The exported CLI help
// texts must report the live ABI 5 322-export surface instead of stale
// ABI v3 176/178 or 298/295/104 prose.
// Pure Node (L1-static-file-bytes-only / L1-static-host-shim); no Chrome, no
// WeChat DevTools.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import {
  WX_BUILD_ENGINE_GLOBAL_KEY,
  buildWxPackage,
  launcherGameJs,
  runCli as runBuildCli,
  usageText as buildUsageText,
} from '../../tools/wx-build/build-wx.mjs';
import { runCli as runGateCli, usageText as gateUsageText } from '../../tools/wx-package-gate/check-wx-package.mjs';
import { WX_ENTRY_AUDIT_CORE_WASM_PATHS } from '../../src/platform/wx/wx-entry.mjs';
import { AUDIT_CORE_EXPORTS, AUDIT_CORE_REQUIRED_EXPORTS } from '../../src/platform/wx/wx-wasm-loader.mjs';
import { buildMinimalAir1BytesForTest } from './helpers.mjs';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function writeTemplates(root, ids) {
  const dir = path.join(root, 'templates');
  fs.mkdirSync(dir, { recursive: true });
  const air1 = buildMinimalAir1BytesForTest();
  for (const id of ids) fs.writeFileSync(path.join(dir, `${id}.air1`), air1);
  return dir;
}

function tick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function countOccurrences(text, needle) {
  let count = 0;
  let index = 0;
  for (;;) {
    const found = text.indexOf(needle, index);
    if (found < 0) return count;
    count += 1;
    index = found + needle.length;
  }
}

function functionBody(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `missing generated function ${signature}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`unterminated generated function ${signature}`);
}

function enginePlan() {
  return {
    templates: [{ gameId: 'game-a' }, { gameId: 'game-b' }],
    wasmUrls: [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr],
    fontPath: null,
    subpackages: [
      { name: 'game-a', root: 'games/game-a' },
      { name: 'game-b', root: 'games/game-b' },
      { name: 'audit-engine', root: 'audit-engine' },
      { name: 'audit-wasm', root: 'audit-wasm' },
    ],
    engineBundle: { dest: 'audit-engine/game.js', subpackage: { name: 'audit-engine', root: 'audit-engine' } },
  };
}

test('M275 generated launcher probes wasm once: guarded probeWasm, never inside runProbe or per-subpackage success', () => {
  const engineSrc = launcherGameJs(enginePlan());
  const probeOnlySrc = launcherGameJs({
    templates: [{ gameId: 'game-a' }, { gameId: 'game-b' }],
    wasmUrls: [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr],
    fontPath: null,
  });

  for (const [label, src] of [['engine', engineSrc], ['probe-only', probeOnlySrc]]) {
    assert.ok(src.includes('var WASM_PROBE_DONE = false;'), `${label}: launcher must carry the once guard`);
    const probeBody = functionBody(src, 'function probeWasm() {');
    assert.ok(probeBody.includes('if (WASM_PROBE_DONE) return;'), `${label}: probeWasm must early-return when already probed`);
    assert.ok(probeBody.includes('WASM_PROBE_DONE = true;'), `${label}: probeWasm must set the once guard`);
    const runProbeBody = functionBody(src, 'function runProbe(name) {');
    assert.equal(runProbeBody.includes('probeWasm'), false, `${label}: runProbe must not re-run the wasm probe per subpackage`);
    assert.equal(countOccurrences(src, 'probeWasm();'), 1, `${label}: probeWasm must have exactly one call site`);
  }

  // Engine-bundle launcher: the single probe call runs in onBootOk (engine
  // boot) before game subpackages load, never in onGameSubpackageLoaded.
  const onBootOk = functionBody(engineSrc, 'var onBootOk = function (result) {');
  assert.ok(onBootOk.includes('probeWasm();'), 'engine launcher: probeWasm must run at engine boot');
  assert.ok(
    onBootOk.indexOf('ENGINE_BOOT_RESULT = result;') < onBootOk.indexOf('probeWasm();')
      && onBootOk.indexOf('probeWasm();') < onBootOk.indexOf('loadGameSubpackages();'),
    'engine launcher: probeWasm runs after prewarm ok and before game subpackage loading',
  );
  const onGameLoaded = functionBody(engineSrc, 'function onGameSubpackageLoaded(name) {');
  assert.equal(onGameLoaded.includes('probeWasm'), false, 'engine launcher: game subpackage load must not re-probe wasm');

  // Probe-only launcher: one guarded probe call inside the loadSubpackage
  // success callback (first game subpackage wins; later ones are no-ops).
  const successStart = probeOnlySrc.indexOf('success: function () {');
  assert.ok(successStart >= 0);
  const successBlock = probeOnlySrc.slice(successStart, probeOnlySrc.indexOf('fail: function (error) {', successStart));
  assert.equal(countOccurrences(successBlock, 'probeWasm();'), 1, 'probe-only launcher: single guarded probe call in success');
  assert.equal(countOccurrences(probeOnlySrc, 'for (var i = 0; i < WASM_URLS.length; i += 1)'), 1);
});

test('M275 probe-only launcher instantiates the canonical core pair once across multiple game subpackages', () => {
  withTempDir('m275-probe-once-', (tmp) => {
    writeTemplates(tmp, ['game-a', 'game-b']);
    const built = buildWxPackage({
      cwd: tmp,
      templatesDir: 'templates',
      outDir: 'out/multi',
      probeOnly: true,
      stageAuditWasm: true,
    });
    assert.equal(built.gate.pass, true, JSON.stringify(built.gate.failures));
    assert.deepEqual(built.buildInfo.subpackages.map((s) => s.name), ['game-a', 'game-b', 'audit-wasm']);
    const src = fs.readFileSync(path.join(built.outDir, 'game.js'), 'utf8');
    assert.ok(src.includes(`var WASM_URLS = ${JSON.stringify([
      WX_ENTRY_AUDIT_CORE_WASM_PATHS.core,
      WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr,
    ])};`));

    const air1 = buildMinimalAir1BytesForTest();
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
              if (p === 'games/game-a/package.bin' || p === 'games/game-b/package.bin') return new Uint8Array(air1);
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
          return { instance: { exports: { audit_step: () => 0 } } };
        },
      },
    };
    vm.createContext(sandbox);
    assert.doesNotThrow(() => vm.runInContext(src, sandbox));

    assert.equal(instCalls.length, 2, 'one probe pass (core + br) for the whole launch, not 2 per game subpackage');
    assert.equal(instCalls[0][0], WX_ENTRY_AUDIT_CORE_WASM_PATHS.core);
    assert.equal(instCalls[1][0], WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr);

    const coreLine = `probe wasm instantiate ok: ${WX_ENTRY_AUDIT_CORE_WASM_PATHS.core} exports=audit_step`;
    const brLine = `probe wasm instantiate ok: ${WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr} exports=audit_step`;
    assert.equal(logs.filter((l) => l.includes(coreLine)).length, 1, `core probe line must appear once: ${logs.join(' | ')}`);
    assert.equal(logs.filter((l) => l.includes(brLine)).length, 1, `br probe line must appear once: ${logs.join(' | ')}`);
    assert.ok(logs.includes('[audit-wx-build] subpackage loaded: game-a'));
    assert.ok(logs.includes('[audit-wx-build] subpackage loaded: game-b'));
  });
});

test('M275 engine launcher probes wasm once at engine boot across multiple game subpackages (vm runtime)', async () => {
  const src = launcherGameJs(enginePlan());
  const air1 = buildMinimalAir1BytesForTest();
  const files = new Map([
    ['games/game-a/package.bin', new Uint8Array(air1)],
    ['games/game-b/package.bin', new Uint8Array(air1)],
  ]);
  const pending = [];
  const logs = [];
  const instCalls = [];
  const engineGlobal = {
    bootWxAuditEngine: () => ({ ok: true }),
    createWxEntry: () => ({
      start: () => ({ stopped: false, generation: 1 }),
      loadSubpackage: (name) => Promise.resolve({ name }),
      bootGame: () => Promise.resolve({
        renderFrame: () => ({ rendered: true, drawCalls: 1, instanceCount: 1, drawnGlyphs: 0 }),
        dispose: () => ({ disposed: true }),
      }),
    }),
  };
  const sandbox = {
    console: {
      log: (...args) => logs.push({ level: 'log', text: args.map(String).join(' ') }),
      error: (...args) => logs.push({ level: 'error', text: args.map(String).join(' ') }),
    },
    module: { exports: {} },
    exports: {},
    GameGlobal: { [WX_BUILD_ENGINE_GLOBAL_KEY]: engineGlobal },
    wx: {
      loadSubpackage(opts) {
        pending.push(opts);
      },
      getFileSystemManager() {
        return {
          readFileSync(p) {
            if (!files.has(p)) throw new Error(`missing file ${p}`);
            return files.get(p);
          },
        };
      },
      loadFont: () => null,
      createCanvas: () => ({ getContext: () => ({ measureText: (t) => ({ width: String(t).length * 8 }) }) }),
    },
    WXWebAssembly: {
      instantiate(p, imports) {
        instCalls.push([p, imports]);
        return { instance: { exports: { audit_step: () => 0 } } };
      },
    },
  };
  const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
  vm.runInContext(src, ctx, { filename: 'game.js' });

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    while (pending.length > 0) {
      const req = pending.shift();
      if (typeof req.success === 'function') req.success({});
    }
    const loaded = logs.filter((l) => l.text.includes('[audit-wx-build] subpackage loaded: game-'));
    const airOk = logs.filter((l) => l.text.includes('[audit-wx-engine] air boot ok game='));
    if (loaded.length === 2 && airOk.length === 2) break;
    await tick(5);
  }

  const text = logs.map((l) => l.text).join('\n');
  assert.deepEqual(logs.filter((l) => l.level === 'error'), [], text);
  assert.ok(text.includes('[audit-wx-build] subpackage loaded: game-a'));
  assert.ok(text.includes('[audit-wx-build] subpackage loaded: game-b'));
  assert.equal(text.includes('[audit-wx-engine] air boot ok game=game-a'), true);
  assert.equal(text.includes('[audit-wx-engine] air boot ok game=game-b'), true);
  assert.equal(instCalls.length, 2, 'engine-boot probe instantiates core + br once total, never per game subpackage');
  assert.equal(instCalls[0][0], WX_ENTRY_AUDIT_CORE_WASM_PATHS.core);
  assert.equal(instCalls[1][0], WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr);
  assert.equal(countOccurrences(text, `probe wasm instantiate ok: ${WX_ENTRY_AUDIT_CORE_WASM_PATHS.core} `), 1, text);
  assert.equal(countOccurrences(text, `probe wasm instantiate ok: ${WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr} `), 1, text);
});

test('M275 CLI help texts report the live ABI 5 322-export surface (no stale ABI v3 176/178 or 298/295/104 prose)', () => {
  assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.length, 322);
  assert.equal(AUDIT_CORE_EXPORTS.length, 322);

  const buildUsage = buildUsageText();
  assert.ok(buildUsage.includes('ABI v5'), 'build usage names ABI v5');
  assert.ok(buildUsage.includes('322 required'), 'build usage states 322 required exports');
  assert.ok(buildUsage.includes('322 allowed'), 'build usage states 322 allowed exports');
  assert.ok(buildUsage.includes('321 functions + 1 memory'), 'build usage states 321 functions + memory');
  assert.ok(buildUsage.includes('0x7ffffffe'), 'build usage states the ABI 5 capability mask');
  for (const stale of ['ABI v3', '176 required', '178 allowed', '298 exports', '295 namespace', '104 additive']) {
    assert.equal(buildUsage.includes(stale), false, `build usage must not carry stale prose: ${stale}`);
  }

  const gateUsage = gateUsageText();
  assert.ok(gateUsage.includes('audit-core ABI v5 surface'), 'gate usage names the ABI v5 surface');
  assert.ok(gateUsage.includes('322 required exports, 322 allowed'), 'gate usage states 322 required / 322 allowed');
  assert.ok(gateUsage.includes('321 functions + memory'), 'gate usage states 321 functions + memory');
  assert.ok(gateUsage.includes('0x7ffffffe'), 'gate usage states the ABI 5 capability mask');
  for (const stale of ['ABI v3', '176 required', '178 allowed', '298', '295', '2 linker']) {
    assert.equal(gateUsage.includes(stale), false, `gate usage must not carry stale prose: ${stale}`);
  }

  const buildOut = [];
  const gateOut = [];
  assert.equal(runBuildCli(['--help'], { stdout: { write: (s) => buildOut.push(String(s)) }, stderr: { write: () => {} } }), 0);
  assert.equal(runGateCli(['--help'], { stdout: { write: (s) => gateOut.push(String(s)) }, stderr: { write: () => {} } }), 0);
  assert.ok(buildOut.join('').includes('ABI v5'));
  assert.ok(gateOut.join('').includes('audit-core ABI v5 surface'));
});
