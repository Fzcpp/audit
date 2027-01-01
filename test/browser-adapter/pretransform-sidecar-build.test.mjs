import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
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

function readSidecar(outRoot) {
  const fileAbs = path.join(outRoot, ENGINE_DIR_NAME, 'prescripts.json');
  const raw = fs.readFileSync(fileAbs, 'utf8');
  return { fileAbs, raw, doc: JSON.parse(raw) };
}

test('buildGameAdapter emits __engine/prescripts.json for external type=module closure without touching HTML scripts', (t) => {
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

  const { raw, doc } = readSidecar(outRoot);
  assert.equal(doc.version, 1);
  assert.ok(Array.isArray(doc.entries));
  assert.equal(raw.includes(gamesRoot.replace(/\\/g, '/')), false, 'sidecar contains no temp filesystem paths');

  const entryUrls = doc.entries.map((e) => e.url);
  const mainUrl = `http://audit.local/${id}/game/src/main.js?v=3`;
  const depUrl = `http://audit.local/${id}/game/src/sub/dep.js`;
  assert.ok(entryUrls.includes(mainUrl), `external module src pretransformed, got ${JSON.stringify(entryUrls)}`);
  assert.ok(entryUrls.includes(depUrl), 'relative static import closure pretransformed');

  for (const e of doc.entries) {
    assert.equal(typeof e.allowDynamicImport, 'boolean');
    assert.equal(typeof e.sourceHash, 'number');
    assert.equal(typeof e.sourceLength, 'number');
    assert.ok(e.sourceLength >= 0 && e.byteLength >= e.sourceLength);
    const u = new URL(e.url);
    assert.equal(u.origin, 'http://audit.local');
    const rel = decodeURIComponent(u.pathname).replace(`/${id}/game/`, '');
    const source = fs.readFileSync(path.join(result.outAbs, 'game', ...rel.split('/')), 'utf8');
    assert.equal(e.sourceLength, source.length);
    assert.equal(e.byteLength, Buffer.byteLength(source, 'utf8'));
    const expected = transformModuleSource(source, {
      url: e.url,
      resolveSpecifier: (specifier, importerUrl) => resolveModuleSpecifier(specifier, importerUrl),
      allowDynamicImport: e.allowDynamicImport,
    });
    assert.deepEqual(e.parsed, expected, `parsed deep-equals transformModuleSource for ${e.url} (${e.allowDynamicImport})`);
  }

  assert.equal(entryUrls.some((u) => u.includes('broken.js')), false, 'syntax-error script skipped from sidecar');
  assert.equal(entryUrls.some((u) => u.includes('bare.js')), false, 'unresolvable bare-import script skipped from sidecar');
  assert.equal(entryUrls.some((u) => u.endsWith('style.css')), false, 'non-module assets excluded');

  assert.equal(ENGINE_ASSET_FILES.some((a) => a.dest === 'prescripts.json'), false, 'prescripts.json is not in ENGINE_ASSET_FILES');
});

test('prescripts.json output is deterministic and safe when game has zero module scripts', (t) => {
  const env = makeTempEnv(t, { id: 'classic-only', entry: 'index.html' });
  writeText(path.join(env.siteDir, 'index.html'), '<!doctype html><html><body><script src="./classic.js"></script></body></html>\n');
  writeText(path.join(env.siteDir, 'classic.js'), 'globalThis.__classicOnly = 1;\n');
  buildGameAdapter({ gameId: env.id, gamesRoot: env.gamesRoot, engineRoot: env.engineRoot, outRoot: env.outRoot });
  const first = readSidecar(env.outRoot);
  assert.equal(first.doc.version, 1);
  assert.deepEqual(first.doc.entries, []);

  const outRoot2 = path.join(env.tmp, 'out-site-2', 'audit');
  buildGameAdapter({ gameId: env.id, gamesRoot: env.gamesRoot, engineRoot: env.engineRoot, outRoot: outRoot2 });
  const second = readSidecar(outRoot2);
  assert.equal(first.raw, second.raw, 'prescripts.json is deterministic across output roots');
});

test('CLI build writes __engine/prescripts.json and runtime consumes the real built sidecar', async (t) => {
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
  const line = proc.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
  const jsonLine = JSON.parse(line);
  assert.equal(jsonLine.ok, true);

  const { doc } = readSidecar(outRoot);
  const gameUrls = doc.entries.filter((e) => e.url.endsWith('/game/game.js?v=25')).map((e) => e.allowDynamicImport).sort();
  assert.deepEqual(gameUrls, [false, true]);
  assert.ok(doc.entries.some((e) => e.url.endsWith('/game/lib/counter.js')));

  // Simulate serving the built site under a deployment prefix (like GitHub Pages /lowpoly-game/audit/).
  const deployOrigin = 'https://pages.example.com';
  const deployBaseUrl = `${deployOrigin}/lowpoly-game/audit/${env.id}/game/`;
  const sidecarFetchUrls = [];
  const sidecarFetch = async (url) => {
    sidecarFetchUrls.push(url);
    return {
      ok: true,
      status: 200,
      json: async () => doc,
    };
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
  assert.equal(sidecarFetchUrls.length, 1);
  assert.equal(sidecarFetchUrls[0], `${deployOrigin}/lowpoly-game/audit/__engine/prescripts.json`);
  assert.deepEqual(summary.entries[0].dependencies, [runtimeCounterUrl]);
  host.dispose();

  // Prove runtime actually executes sidecar parsed output rather than tokenizer output on built entries.
  const mutated = JSON.parse(JSON.stringify(doc));
  for (const e of mutated.entries) {
    if (e.url.endsWith('/game/game.js?v=25')) {
      e.parsed.code += '\n;globalThis.__fromSidecarMarker = true;\n';
    }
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
    prescriptsFetch: async () => ({ ok: true, status: 200, json: async () => mutated }),
  });
  assert.equal(summary2.failed, 0, JSON.stringify(summary2.errors));
  assert.equal(host2.window.__metroBootCount, 22);
  assert.equal(host2.window.__fromSidecarMarker, true, 'built sidecar parsed.code was executed directly');
  host2.dispose();
});
