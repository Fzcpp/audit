import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import {
  createSyntheticModuleForNamespace,
} from '../../src/air-webhost/scripts.mjs';
import { transformModuleSource } from '../../src/air-webhost/modules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const BASE_SHA = 'be5a4489841b058959f19c97eecd9851c31ea457';
const SOURCE_REL = 'src/air-webhost/scripts.mjs';
const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const PAGE_BASE = 'https://deploy.example.com/audit/alpha/game/';
const BUILD_ORIGIN = 'http://audit.local';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');
const currentSourceText = readFileSync(resolve(repoRoot, SOURCE_REL), 'utf8');

function fnv1a32(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function parsedHashOf(url, parsed) {
  return fnv1a32(JSON.stringify([
    url,
    parsed.code,
    parsed.imports,
    parsed.dependencies,
    parsed.localExports,
    parsed.exportSpecs,
    parsed.staticExportNames,
    parsed.passthrough,
  ]));
}

function makeSidecarEntry(source, url) {
  const parsed = transformModuleSource(source, { url, allowDynamicImport: true });
  return {
    url,
    path: new URL(url).pathname,
    rel: url.slice(url.indexOf('/game/') + '/game/'.length),
    sourceHash: fnv1a32(source),
    sourceLength: source.length,
    allowDynamicImport: true,
    parsedHash: parsedHashOf(url, parsed),
    parsed,
  };
}

function runModules(html, files, runExtra = {}, contextExtra = {}) {
  const doc = buildDocumentFromHtml(html);
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: PAGE_BASE,
    ...contextExtra,
  });
  const context = vm.createContext(host.window);
  const summaryPromise = Promise.resolve().then(() => host.runScripts({
    evaluator: (code, _win, meta) => vm.runInContext(code, context, {
      filename: meta && meta.moduleUrl ? meta.moduleUrl : undefined,
    }),
    loadBytes: (url) => {
      if (!Object.prototype.hasOwnProperty.call(files, url)) {
        return Promise.reject(new Error(`missing fixture ${url}`));
      }
      return files[url];
    },
    ...runExtra,
  }));
  return { host, win: host.window, summaryPromise };
}

function hasCause(err, target, depth = 0) {
  if (depth > 8 || !err || typeof err !== 'object') return false;
  if (err === target || err.cause === target) return true;
  return hasCause(err.cause, target, depth + 1);
}

test('export surface, fn.length, fixed BASE_SHA, FNV pin and LF hygiene', async () => {
  const mod = await import('../../src/air-webhost/scripts.mjs');
  assert.deepEqual(Object.keys(mod).sort(), [
    'collectScriptElements',
    'createScriptRunner',
    'createSyntheticModuleForNamespace',
    'decodeUtf8Bytes',
    'detectModuleImportsExports',
  ]);
  assert.equal(mod.collectScriptElements.length, 1);
  assert.equal(mod.createScriptRunner.length, 1);
  assert.equal(mod.createSyntheticModuleForNamespace.length, 2);
  assert.equal(mod.decodeUtf8Bytes.length, 1);
  assert.equal(mod.detectModuleImportsExports.length, 1);
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(currentSourceText.includes('\r'), false);
  assert.ok(currentSourceText.includes('hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);'));
  assert.equal(/from\s+['"]node:/.test(currentSourceText), false);
  assert.equal(/TextEncoder|TextDecoder/.test(currentSourceText), false);
  const thisPath = fileURLToPath(import.meta.url);
  assert.ok(statSync(thisPath).size > 1000);
  assert.equal(readFileSync(thisPath, 'utf8').includes('\r'), false);
});

test('createSyntheticModuleForNamespace propagates throwing export getters as typed MODULE_EVALUATE_ERROR with cause', () => {
  const boom = new Error('getter boom');
  const ns = {};
  Object.defineProperty(ns, 'good', { enumerable: true, value: 41 });
  Object.defineProperty(ns, 'bad', {
    enumerable: true,
    get() { throw boom; },
  });
  const exportedNames = [];
  class FakeSyntheticModule {
    constructor(names, evaluate) {
      exportedNames.push(...names);
      this.evaluateFn = evaluate;
      this.exports = {};
    }
    setExport(k, v) { this.exports[k] = v; }
  }
  assert.throws(
    () => createSyntheticModuleForNamespace(ns, FakeSyntheticModule),
    (err) => {
      assert.equal(err.code, 'MODULE_EVALUATE_ERROR');
      assert.equal(err.cause, boom);
      return true;
    },
  );

  const healthy = createSyntheticModuleForNamespace({ a: 7 }, FakeSyntheticModule);
  healthy.evaluateFn.call(healthy);
  assert.deepEqual(healthy.exports, { a: 7 });
});

test('hasBooleanAttribute, responseContentType and hostDisposed throw paths do not swallow errors', async () => {
  const attrBoom = new Error('hasAttribute boom');
  const doc2 = buildDocumentFromHtml('<script nomodule></script>');
  const host2 = createAirWebHost({ doc: doc2, viewport: VIEWPORT, baseUrl: PAGE_BASE });
  const scriptNodes = [];
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (n.tagName && String(n.tagName).toLowerCase() === 'script') scriptNodes.push(n);
    if (Array.isArray(n.childNodes)) for (const c of n.childNodes) walk(c);
  })(doc2);
  assert.ok(scriptNodes.length >= 1);
  scriptNodes[0].hasAttribute = () => { throw attrBoom; };
  await assert.rejects(
    Promise.resolve().then(() => host2.runScripts({ evaluator: () => {}, prescripts: false })),
    (err) => err === attrBoom,
  );
  host2.dispose();

  const ctBoom = new Error('content-type header boom');
  const mainUrl = `${PAGE_BASE}src-main.js`;
  const binUrl = `${PAGE_BASE}mod.wasm`;
  const mainSource = 'import source m from "./mod.wasm"; globalThis.__wasmRan = true;\n';
  const runA = runModules(
    '<script type="module" src="./src-main.js"></script>',
    { [mainUrl]: mainSource },
    {
      prescripts: false,
      loadBytes: (url) => {
        if (url === mainUrl) return mainSource;
        if (url === binUrl) {
          return {
            ok: true,
            status: 200,
            headers: { get() { throw ctBoom; } },
            arrayBuffer: async () => new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]).buffer,
          };
        }
        return Promise.reject(new Error(`unexpected ${url}`));
      },
    },
  );
  const summaryA = await runA.summaryPromise;
  assert.equal(summaryA.failed, 1);
  assert.equal(runA.win.__wasmRan, undefined);
  assert.ok(summaryA.errors.some((e) => e.code === 'MODULE_LOAD_ERROR' && hasCause(e.error, ctBoom)));
  runA.host.dispose();

  const dispBoom = new Error('isDisposed predicate boom');
  const docB = buildDocumentFromHtml('<script type="module">globalThis.__triggerImport = () => import("./lazy.js");</script>');
  const hostB = createAirWebHost({ doc: docB, viewport: VIEWPORT, baseUrl: PAGE_BASE });
  const contextB = vm.createContext(hostB.window);
  const runnerMod = await import('../../src/air-webhost/scripts.mjs');
  const { MODULE_RUNTIME_KEY } = await import('../../src/air-webhost/modules.mjs');
  let capturedSlot = null;
  const runner = runnerMod.createScriptRunner({
    doc: docB,
    window: contextB,
    getHref: () => PAGE_BASE,
    isDisposed: () => { throw dispBoom; },
    reportError: () => null,
  });
  const summaryB = await runner({
    prescripts: false,
    loadBytes: (url) => (url === `${PAGE_BASE}lazy.js` ? 'export const v = 1;\n' : ''),
    evaluate: (code) => {
      vm.runInContext(code, contextB);
      capturedSlot = contextB[MODULE_RUNTIME_KEY] && contextB[MODULE_RUNTIME_KEY].active;
    },
  });
  assert.equal(summaryB.failed, 0, JSON.stringify(summaryB.errors));
  const dynPromise = capturedSlot
    ? capturedSlot.dynamicImport('./lazy.js')
    : Promise.reject(new Error('missing runtime slot'));
  await assert.rejects(dynPromise, (err) => err === dispBoom);
  hostB.dispose();
});

test('refreshRecordImports failures reject/report typed MODULE_EVALUATE_ERROR with cause and never keep stale snapshots', async () => {
  const bSource = 'export let v = 10;\n';
  const aSource = [
    'import { v } from "./b.js";',
    'import * as nsB from "./b.js";',
    'Object.defineProperty(nsB, "v", { configurable: true, get() { throw globalThis.__refreshBoom; } });',
    'globalThis.__aBodyDone = true;',
    '',
  ].join('\n');
  const bUrl = `${PAGE_BASE}b.js`;
  const aUrl = `${PAGE_BASE}a.js`;
  const refreshBoom = new Error('refresh getter failed');
  const run = runModules(
    '<script type="module" src="./a.js"></script>',
    { [aUrl]: aSource, [bUrl]: bSource },
    { prescripts: false },
  );
  run.win.__refreshBoom = refreshBoom;
  const summary = await run.summaryPromise;
  assert.equal(summary.failed, 1, JSON.stringify(summary.errors));
  assert.equal(summary.executed, 0);
  assert.ok(summary.errors.some((e) => e.code === 'MODULE_EVALUATE_ERROR' && hasCause(e.error, refreshBoom)));
  assert.ok(run.host.errors.some((e) => e.code === 'MODULE_EVALUATE_ERROR' && hasCause(e.error, refreshBoom)));
  run.host.dispose();

  const lazySource = 'export const lazyVal = 5;\n';
  const importerSource = [
    'import { v } from "./b2.js";',
    'import * as nsB from "./b2.js";',
    'Object.defineProperty(nsB, "v", { configurable: true, get() { throw globalThis.__refreshBoom2; } });',
    'globalThis.__dynImportPromise = import("./lazy.js").then(() => { globalThis.__dynImportResolved = true; }, (e) => { globalThis.__dynImportErr = e; });',
    '',
  ].join('\n');
  const refreshBoom2 = new Error('dynamic refresh failed');
  const run2 = runModules(
    '<script type="module" src="./importer.js"></script>',
    {
      [`${PAGE_BASE}importer.js`]: importerSource,
      [`${PAGE_BASE}b2.js`]: bSource,
      [`${PAGE_BASE}lazy.js`]: lazySource,
    },
    { prescripts: false },
  );
  run2.win.__refreshBoom2 = refreshBoom2;
  await run2.summaryPromise;
  for (let i = 0; i < 40 && !run2.win.__dynImportErr && run2.win.__dynImportResolved === undefined; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(run2.win.__dynImportResolved, undefined, 'dynamic import must not succeed with failed refresh');
  assert.ok(run2.win.__dynImportErr, 'dynamic import rejects when importer refresh fails');
  assert.equal(run2.win.__dynImportErr.code, 'MODULE_EVALUATE_ERROR');
  assert.equal(run2.win.__dynImportErr.cause, refreshBoom2);
  run2.host.dispose();
});

test('sidecar candidate internal match errors report typed MODULE_LOAD_ERROR with cause and never re-run source transform', async () => {
  const source = 'globalThis.__internalMatchSourceRan = (globalThis.__internalMatchSourceRan || 0) + 1;\n';
  const buildUrl = `${BUILD_ORIGIN}/alpha/game/m.js`;
  const runtimeUrl = `${PAGE_BASE}m.js`;
  const baseEntry = makeSidecarEntry(source, buildUrl);
  const matchBoom = new Error('internal match failure');
  const poisoned = Object.create(null);
  poisoned.url = baseEntry.url;
  poisoned.path = baseEntry.path;
  poisoned.rel = baseEntry.rel;
  poisoned.sourceHash = baseEntry.sourceHash;
  poisoned.sourceLength = baseEntry.sourceLength;
  poisoned.allowDynamicImport = true;
  poisoned.parsedHash = baseEntry.parsedHash;
  Object.defineProperty(poisoned, 'parsed', {
    enumerable: true,
    get() { throw matchBoom; },
  });
  const run = runModules(
    '<script type="module" src="./m.js"></script>',
    { [runtimeUrl]: source },
    {
      prescriptsFetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ version: 1, entries: [poisoned] }),
      }),
    },
  );
  const summary = await run.summaryPromise;
  assert.equal(summary.failed, 1, JSON.stringify(summary.errors));
  assert.equal(summary.executed, 0);
  assert.equal(run.win.__internalMatchSourceRan, undefined, 'internal match error must never fall back to running source');
  assert.ok(summary.errors.some((e) => e.code === 'MODULE_LOAD_ERROR' && hasCause(e.error, matchBoom)));
  assert.ok(run.host.errors.some((e) => e.code === 'MODULE_LOAD_ERROR' && e.error && e.error.cause));
  run.host.dispose();
});

test('mutation negative control: restoring namespace getter swallow makes throwing-getter test pass silently', async () => {
  const needle = [
    '    } catch (err) {',
    '      throw createModuleError(',
    '        MODULE_ERROR_CODES.EVALUATE,',
    '        `Module namespace export "${name}" could not be read: ${errorText(err)}`,',
    '        { exportName: name, cause: err },',
    '      );',
    '    }',
  ].join('\n');
  assert.ok(currentSourceText.includes(needle), 'mutation target hunk exists');
  const mutated = currentSourceText
    .replace(needle, '    } catch { values[name] = undefined; }')
    .replace(/from '(\.[^']+)'/g, (_, rel) => `from '${pathToFileURL(resolve(repoRoot, 'src/air-webhost', rel)).href}'`);
  assert.notEqual(mutated, currentSourceText);
  const mutantMod = await import(`data:text/javascript;base64,${Buffer.from(mutated, 'utf8').toString('base64')}`);
  const ns = {};
  Object.defineProperty(ns, 'bad', { enumerable: true, get() { throw new Error('mutant swallowed me'); } });
  class FakeMod {
    constructor(names, fn) { this.names = names; this.fn = fn; }
    setExport() {}
  }
  const mutantInstance = mutantMod.createSyntheticModuleForNamespace(ns, FakeMod);
  assert.ok(mutantInstance instanceof FakeMod, 'mutant swallows getter error instead of throwing');
  assert.throws(
    () => createSyntheticModuleForNamespace(ns, FakeMod),
    (err) => err && err.code === 'MODULE_EVALUATE_ERROR',
  );
});
