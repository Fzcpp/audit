import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  ADAPTER_RUNTIME_REL,
  CORE_WASM_BR_REL_PATH,
  CORE_WASM_REL_PATH,
  ENGINE_ASSET_FILES,
  ENGINE_DIR_NAME,
  buildGameAdapter,
} from '../../tools/browser-adapter/build-game-adapter.mjs';
import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { resolveModuleSpecifier, transformModuleSource } from '../../src/air-webhost/modules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const BUILDER = path.join(AUDIT_ROOT, 'tools', 'browser-adapter', 'build-game-adapter.mjs');

function writeText(fileAbs, text) {
  fs.mkdirSync(path.dirname(fileAbs), { recursive: true });
  fs.writeFileSync(fileAbs, String(text).replace(/\r\n?/g, '\n'), 'utf8');
}

function makeEngineFixture(root) {
  const engineRoot = path.join(root, 'engine');
  writeText(path.join(engineRoot, 'src', 'air-web-boot', 'index.mjs'), 'export const FAKE_BOOT = 1;\n');
  writeText(path.join(engineRoot, 'src', 'air-platform', 'browser-host.mjs'), 'export const FAKE_HOST = 1;\n');
  writeText(path.join(engineRoot, 'tools', 'air-sample-runner', 'browser-boot.mjs'), 'export const FAKE_BROWSER_BOOT = 1;\n');
  writeText(path.join(engineRoot, 'tools', 'air-sample-runner', 'step-clock.mjs'), 'export const FAKE_STEP_CLOCK = 1;\n');
  writeText(path.join(engineRoot, ...ADAPTER_RUNTIME_REL.split('/')), 'export async function bootAirAdapter() { return null; }\n');
  writeText(path.join(engineRoot, ...CORE_WASM_REL_PATH.split('/')), 'FAKE-CORE-WASM');
  writeText(path.join(engineRoot, ...CORE_WASM_BR_REL_PATH.split('/')), 'FAKE-CORE-WASM-BR');
  return engineRoot;
}

function makeTempEnv(t, { id = 'sidecar-game', entry = 'game.html' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm847-prescripts-'));
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const gamesRoot = path.join(tmp, 'games');
  const siteDir = path.join(gamesRoot, id, 'site');
  const engineRoot = makeEngineFixture(tmp);
  const outRoot = path.join(tmp, 'out-site', 'audit');
  writeText(path.join(gamesRoot, id, 'lowpoly.json'), JSON.stringify({ id, title: 'Sidecar Fixture', entry }));
  return { tmp, id, entry, gamesRoot, siteDir, engineRoot, outRoot };
}

function countScriptTags(html) {
  return (String(html).match(/<script\b/gi) || []).length;
}

function readSidecar(outRoot, gameId) {
  const fileAbs = path.join(outRoot, ENGINE_DIR_NAME, 'prescripts', `${gameId}.json`);
  const raw = fs.readFileSync(fileAbs, 'utf8');
  return { fileAbs, raw, doc: JSON.parse(raw) };
}

test('buildGameAdapter emits __engine/prescripts/<gameId>.json for external type=module closure without touching HTML scripts', (t) => {
  const { id, entry, gamesRoot, siteDir, engineRoot, outRoot } = makeTempEnv(t);
  const html = [
    '<!doctype html>',
    '<html><head><link rel="stylesheet" href="./style.css"></head><body>',
    '<script>window.__classic = true;</script>',
    '<script type="module">window.__inlineMod = true;</script>',
    '<script type="module" src="src/main.js?v=3"></script>',
    '<script type="module" src="./src/broken.js"></script>',
    '<script type="module" src="./src/bare.js"></script>',
    '<script type="text/plain" src="src/ignored.txt"></script>',
    '</body></html>',
    '',
  ].join('\n');
  writeText(path.join(siteDir, entry), html);
  writeText(path.join(siteDir, 'style.css'), '.card { color: #123456; }\n');
  writeText(path.join(siteDir, 'src', 'main.js'), 'import { base } from "./sub/dep.js";\nexport const total = base + 1;\nglobalThis.__total = total;\n');
  writeText(path.join(siteDir, 'src', 'sub', 'dep.js'), 'export const base = 41;\n');
  writeText(path.join(siteDir, 'src', 'broken.js'), 'export const broken = `unterminated template literal\n');
  writeText(path.join(siteDir, 'src', 'bare.js'), 'import thing from "not-a-relative-bare-package";\nexport { thing };\n');

  const beforeSiteHtml = fs.readFileSync(path.join(siteDir, entry), 'utf8');
  const result = buildGameAdapter({ gameId: id, gamesRoot, engineRoot, outRoot });
  assert.equal(result.ok, true);

  const hostHtml = fs.readFileSync(path.join(result.outAbs, 'index.html'), 'utf8');
  assert.equal(countScriptTags(hostHtml), 2, 'host adapter index.html keeps exactly 2 script tags');
  assert.equal(hostHtml.includes('prescripts'), false, 'host HTML does not reference prescripts.json');

  const copiedGameHtml = fs.readFileSync(path.join(result.outAbs, 'game', entry), 'utf8');
  assert.equal(copiedGameHtml, beforeSiteHtml, 'game HTML copy byte-identical');
  assert.equal(countScriptTags(copiedGameHtml), countScriptTags(html));

  const { raw, doc } = readSidecar(outRoot, id);
  assert.equal(doc.version, 1);
  assert.equal(doc.gameId, id);
  assert.ok(Array.isArray(doc.entries));
  assert.equal(raw.includes(gamesRoot.replace(/\\/g, '/')), false, 'sidecar contains no temp filesystem paths');
  assert.equal(fs.existsSync(path.join(outRoot, ENGINE_DIR_NAME, 'prescripts.json')), false, 'legacy monolithic sidecar is not written');

  const entryUrls = doc.entries.map((e) => e.url);
  const mainUrl = `http://audit.local/${id}/game/src/main.js?v=3`;
  const depUrl = `http://audit.local/${id}/game/src/sub/dep.js`;
  assert.ok(entryUrls.includes(mainUrl), `external module src pretransformed, got ${JSON.stringify(entryUrls)}`);
  assert.ok(entryUrls.includes(depUrl), 'relative static import closure pretransformed');

  for (const e of doc.entries) {
    assert.equal(e.allowDynamicImport, true, 'only allowDynamicImport=true entries are written');
    assert.equal(typeof e.sourceHash, 'number');
    assert.equal(typeof e.sourceLength, 'number');
    assert.equal(typeof e.rel, 'string');
    assert.ok(e.sourceLength >= 0 && e.byteLength >= e.sourceLength);
    const u = new URL(e.url);
    assert.equal(u.origin, 'http://audit.local');
    const rel = decodeURIComponent(u.pathname).replace(`/${id}/game/`, '');
    assert.equal(e.rel, rel);
    const source = fs.readFileSync(path.join(result.outAbs, 'game', ...rel.split('/')), 'utf8');
    assert.equal(e.sourceLength, source.length);
    assert.equal(e.byteLength, Buffer.byteLength(source, 'utf8'));
    const expected = transformModuleSource(source, {
      url: e.url,
      resolveSpecifier: (specifier, importerUrl) => resolveModuleSpecifier(specifier, importerUrl),
      allowDynamicImport: true,
    });
    assert.deepEqual(e.parsed, expected, `parsed deep-equals transformModuleSource for ${e.url}`);
    let expectedParsedHash = 0x811c9dc5;
    const parsedHashText = JSON.stringify([
      e.url, e.parsed.code, e.parsed.imports, e.parsed.dependencies, e.parsed.localExports,
      e.parsed.exportSpecs, e.parsed.staticExportNames, e.parsed.passthrough,
    ]);
    for (let i = 0; i < parsedHashText.length; i += 1) {
      expectedParsedHash ^= parsedHashText.charCodeAt(i);
      expectedParsedHash = Math.imul(expectedParsedHash, 0x01000193);
    }
    expectedParsedHash >>>= 0;
    assert.equal(e.parsedHash, expectedParsedHash, `parsedHash matches runtime FNV-1a of parsed fields for ${e.url}`);
  }

  assert.equal(entryUrls.some((u) => u.includes('broken.js')), false, 'syntax-error script skipped from sidecar');
  assert.equal(entryUrls.some((u) => u.includes('bare.js')), false, 'unresolvable bare-import script skipped from sidecar');
  assert.equal(entryUrls.some((u) => u.endsWith('style.css')), false, 'non-module assets excluded');
  assert.equal(ENGINE_ASSET_FILES.some((a) => a.dest === 'prescripts.json' || a.dest.startsWith('prescripts')), false, 'prescripts files are not in ENGINE_ASSET_FILES');
});

test('prescripts.json output is deterministic and safe when game has zero module scripts', (t) => {
  const env = makeTempEnv(t, { id: 'classic-only', entry: 'index.html' });
  writeText(path.join(env.siteDir, 'index.html'), '<!doctype html><html><body><script src="./classic.js"></script></body></html>\n');
  writeText(path.join(env.siteDir, 'classic.js'), 'globalThis.__classicOnly = 1;\n');
  buildGameAdapter({ gameId: env.id, gamesRoot: env.gamesRoot, engineRoot: env.engineRoot, outRoot: env.outRoot });
  const first = readSidecar(env.outRoot, env.id);
  assert.equal(first.doc.version, 1);
  assert.deepEqual(first.doc.entries, []);

  const outRoot2 = path.join(env.tmp, 'out-site-2', 'audit');
  fs.mkdirSync(path.join(outRoot2, ENGINE_DIR_NAME, 'prescripts'), { recursive: true });
  fs.writeFileSync(path.join(outRoot2, ENGINE_DIR_NAME, 'prescripts', 'stale.json'), '{"stale":true}\n', 'utf8');
  buildGameAdapter({ gameId: env.id, gamesRoot: env.gamesRoot, engineRoot: env.engineRoot, outRoot: outRoot2 });
  const second = readSidecar(outRoot2, env.id);
  assert.equal(first.raw, second.raw, 'prescripts/<gameId>.json is deterministic across output roots');
  assert.equal(fs.existsSync(path.join(outRoot2, ENGINE_DIR_NAME, 'stale.json')), false, 'copyEngineAssets still clears stale engine files');
});

test('multi-game builds share one outRoot without clearing each other and runtime hits each game sidecar over real HTTP', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm847-multigame-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const gamesRoot = path.join(tmp, 'games');
  const engineRoot = makeEngineFixture(tmp);
  const outRoot = path.join(tmp, 'site', 'audit');

  const games = {
    gameA: {
      entry: 'index.html',
      source: 'import { n } from "./shared.js";\nglobalThis.__aValue = n + 1;\n',
      shared: 'export const n = 10;\n',
    },
    gameB: {
      entry: 'index.html',
      source: 'import { n } from "./shared.js";\nglobalThis.__bValue = n + 2;\n',
      shared: 'export const n = 20;\n',
    },
  };
  for (const [id, g] of Object.entries(games)) {
    const siteDir = path.join(gamesRoot, id, 'site');
    writeText(path.join(gamesRoot, id, 'lowpoly.json'), JSON.stringify({ id, title: id, entry: g.entry }));
    writeText(path.join(siteDir, g.entry), '<!doctype html><html><body><script type="module" src="game.js"></script></body></html>\n');
    writeText(path.join(siteDir, 'game.js'), g.source);
    writeText(path.join(siteDir, 'shared.js'), g.shared);
  }

  buildGameAdapter({ gameId: 'gameA', gamesRoot, engineRoot, outRoot });
  buildGameAdapter({ gameId: 'gameB', gamesRoot, engineRoot, outRoot });

  const sidecarA = readSidecar(outRoot, 'gameA');
  const sidecarB = readSidecar(outRoot, 'gameB');
  assert.equal(sidecarA.doc.gameId, 'gameA');
  assert.equal(sidecarB.doc.gameId, 'gameB');
  assert.ok(sidecarA.doc.entries.some((e) => e.url.includes('/gameA/game/game.js')), 'gameA entries preserved after gameB build');
  assert.ok(sidecarB.doc.entries.some((e) => e.url.includes('/gameB/game/game.js')), 'gameB entries present');

  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(String(req.url).split('?')[0]);
    const abs = path.join(outRoot, ...rel.replace(/^\/+/, '').split('/'));
    if (!abs.startsWith(outRoot) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(fs.readFileSync(abs));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const hits = [];
  for (const [id, g, expectedKey, expectedValue] of [
    ['gameA', games.gameA, '__aValue', 11],
    ['gameB', games.gameB, '__bValue', 22],
  ]) {
    const base = `${origin}/${id}/game/`;
    const doc = buildDocumentFromHtml(fs.readFileSync(path.join(outRoot, id, 'game', 'index.html'), 'utf8'));
    const host = createAirWebHost({
      doc,
      viewport: { width: 800, height: 300, dpr: 1 },
      baseUrl: base,
      fetch: (url) => {
        hits.push(String(url));
        return globalThis.fetch(url);
      },
    });
    const context = vm.createContext(host.window);
    const summary = await host.runScripts({
      evaluator: (code) => vm.runInContext(code, context),
      loadBytes: (url) => {
        if (url === `${base}game.js`) return g.source;
        if (url === `${base}shared.js`) return g.shared;
        throw new Error(`unexpected load ${url}`);
      },
    });
    assert.equal(summary.failed, 0, `${id}: ${JSON.stringify(summary.errors)}`);
    assert.equal(host.window[expectedKey], expectedValue, `${id} executed its own module graph`);
    host.dispose();
  }
  const sidecarFetches = hits.filter((h) => h.includes('__engine/prescripts/'));
  assert.deepEqual(sidecarFetches, [
    `${origin}/__engine/prescripts/gameA.json`,
    `${origin}/__engine/prescripts/gameB.json`,
  ], 'each game fetches its own sidecar file over real HTTP');
});

test('CLI build writes __engine/prescripts/<gameId>.json and runtime consumes the real built sidecar', async (t) => {
  const env = makeTempEnv(t, { id: 'metro-fixture', entry: 'index.html' });
  const gameJs = [
    'import { bump } from "./lib/counter.js";',
    'export const bootCount = bump(20);',
    'globalThis.__metroBootCount = bootCount;',
    'globalThis.__fromSidecarMarker = false;',
    '',
  ].join('\n');
  writeText(path.join(env.siteDir, 'index.html'), '<!doctype html><html><head></head><body><script type="module" src="game.js?v=25"></script></body></html>\n');
  writeText(path.join(env.siteDir, 'game.js'), gameJs);
  writeText(path.join(env.siteDir, 'lib', 'counter.js'), 'export function bump(n) { return n + 2; }\n');

  const outRoot = path.join(env.tmp, 'cli-out', 'site', 'air');
  const proc = spawnSync(process.execPath, [
    BUILDER,
    '--game', env.id,
    '--games-root', env.gamesRoot,
    '--engine-root', env.engineRoot,
    '--out-root', outRoot,
  ], { encoding: 'utf8' });
  assert.equal(proc.status, 0, `CLI failed: ${proc.stderr}\n${proc.stdout}`);
  const jsonLine = JSON.parse(proc.stdout.trim().split(/\r?\n/).filter(Boolean).pop());
  assert.equal(jsonLine.ok, true);

  const { doc } = readSidecar(outRoot, env.id);
  assert.ok(doc.entries.some((e) => e.url.endsWith('/game/game.js?v=25')));
  assert.ok(doc.entries.some((e) => e.url.endsWith('/game/lib/counter.js')));
  assert.ok(doc.entries.every((e) => e.allowDynamicImport === true), 'single allowDynamicImport=true entry per module');

  const deployOrigin = 'https://pages.example.com';
  const deployBaseUrl = `${deployOrigin}/lowpoly-game/audit/${env.id}/game/`;
  const sidecarFetchUrls = [];
  const sidecarFetch = async (url) => {
    sidecarFetchUrls.push(url);
    return { ok: true, status: 200, json: async () => doc };
  };

  const runtimeGameUrl = `${deployBaseUrl}game.js?v=25`;
  const runtimeCounterUrl = `${deployBaseUrl}lib/counter.js`;
  const docDom = buildDocumentFromHtml(fs.readFileSync(path.join(outRoot, env.id, 'game', 'index.html'), 'utf8'));
  const host = createAirWebHost({
    doc: docDom,
    viewport: { width: 800, height: 600, dpr: 1 },
    baseUrl: deployBaseUrl,
  });
  const context = vm.createContext(host.window);
  const summary = await host.runScripts({
    evaluator: (code) => vm.runInContext(code, context),
    loadBytes: (url) => {
      if (url === runtimeGameUrl) return gameJs;
      if (url === runtimeCounterUrl) return 'export function bump(n) { return n + 2; }\n';
      throw new Error(`unexpected runtime load ${url}`);
    },
    prescriptsFetch: sidecarFetch,
  });
  assert.equal(summary.failed, 0, JSON.stringify(summary.errors));
  assert.equal(summary.executed, 1);
  assert.equal(host.window.__metroBootCount, 22);
  assert.deepEqual(sidecarFetchUrls, [`${deployOrigin}/lowpoly-game/audit/__engine/prescripts/${env.id}.json`]);
  assert.deepEqual(summary.entries[0].dependencies, [runtimeCounterUrl]);
  host.dispose();

  // Prove runtime actually executes sidecar parsed output rather than tokenizer output on built entries:
  // the built sidecar carries a correct parsedHash, so mutating parsed without rehashing is rejected as
  // untrusted and must fall back to the real transform (no marker). A properly rehashed mutation is
  // accepted and executed (marker), proving the hit path really runs sidecar parsed.code.
  const mutated = JSON.parse(JSON.stringify(doc));
  for (const e of mutated.entries) {
    if (e.url.endsWith('/game/game.js?v=25')) {
      e.parsed.code += '\n;globalThis.__fromSidecarMarker = true;\n';
    }
  }
  const hostTampered = createAirWebHost({
    doc: buildDocumentFromHtml('<script type="module" src="game.js?v=25"></script>'),
    viewport: { width: 800, height: 600, dpr: 1 },
    baseUrl: deployBaseUrl,
  });
  const contextTampered = vm.createContext(hostTampered.window);
  const summaryTampered = await hostTampered.runScripts({
    evaluator: (code) => vm.runInContext(code, contextTampered),
    loadBytes: (url) => (url === runtimeCounterUrl ? 'export function bump(n) { return n + 2; }\n' : gameJs),
    prescriptsFetch: async () => ({ ok: true, status: 200, json: async () => mutated }),
  });
  assert.equal(summaryTampered.failed, 0, JSON.stringify(summaryTampered.errors));
  assert.equal(hostTampered.window.__metroBootCount, 22);
  assert.equal(hostTampered.window.__fromSidecarMarker, false, 'parsedHash mismatch rejects tampered parsed and falls back to real source');
  hostTampered.dispose();

  const rehashed = (moduleUrl, parsed) => {
    let hash = 0x811c9dc5;
    const text = JSON.stringify([
      moduleUrl, parsed.code, parsed.imports, parsed.dependencies, parsed.localExports,
      parsed.exportSpecs, parsed.staticExportNames, parsed.passthrough,
    ]);
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
  };
  const trusted = JSON.parse(JSON.stringify(mutated));
  for (const e of trusted.entries) {
    if (e.url.endsWith('/game/game.js?v=25')) e.parsedHash = rehashed(e.url, e.parsed);
  }
  const host2 = createAirWebHost({
    doc: buildDocumentFromHtml('<script type="module" src="game.js?v=25"></script>'),
    viewport: { width: 800, height: 600, dpr: 1 },
    baseUrl: deployBaseUrl,
  });
  const context2 = vm.createContext(host2.window);
  const summary2 = await host2.runScripts({
    evaluator: (code) => vm.runInContext(code, context2),
    loadBytes: (url) => (url === runtimeCounterUrl ? 'export function bump(n) { return n + 2; }\n' : gameJs),
    prescriptsFetch: async () => ({ ok: true, status: 200, json: async () => trusted }),
  });
  assert.equal(summary2.failed, 0, JSON.stringify(summary2.errors));
  assert.equal(host2.window.__metroBootCount, 22);
  assert.equal(host2.window.__fromSidecarMarker, true, 'built sidecar parsed.code was executed directly');
  host2.dispose();
});
