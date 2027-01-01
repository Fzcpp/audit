import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { transformModuleSource } from '../../src/air-webhost/modules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const BUILD_ORIGIN = 'http://audit.local';

function fnv1a32(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(payload),
  };
}

function makeEntry({ source, url, allowDynamicImport = true, mutate = null }) {
  const parsed = transformModuleSource(source, {
    url,
    allowDynamicImport,
  });
  if (mutate) mutate(parsed);
  return {
    url,
    path: new URL(url).pathname,
    sourceHash: fnv1a32(source),
    sourceLength: source.length,
    byteLength: Buffer.byteLength(source, 'utf8'),
    allowDynamicImport,
    parsed,
  };
}

function setupRuntime(html, { baseUrl, files = {}, sidecarFetch, sidecarPayload = null }) {
  const doc = buildDocumentFromHtml(html);
  const fetchUrls = [];
  const prescriptsFetch = sidecarFetch || (async (url) => {
    fetchUrls.push(url);
    return jsonResponse(sidecarPayload);
  });
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: baseUrl || 'https://deploy.example.com/site/alpha/game/',
  });
  const context = vm.createContext(host.window);
  const evaluatorCalls = [];
  const evaluator = (code, _win, meta) => {
    evaluatorCalls.push({ code, meta: meta ? { ...meta } : null });
    return vm.runInContext(code, context, { filename: meta && meta.moduleUrl ? meta.moduleUrl : undefined });
  };
  const loadedUrls = [];
  const loadBytes = (url) => {
    loadedUrls.push(url);
    if (!Object.prototype.hasOwnProperty.call(files, url)) {
      throw new Error(`missing fixture ${url}`);
    }
    return files[url];
  };
  return {
    host,
    win: host.window,
    doc,
    fetchUrls,
    evaluatorCalls,
    loadedUrls,
    run: (extra = {}) => host.runScripts({
      evaluator,
      loadBytes,
      prescriptsFetch,
      ...extra,
    }),
  };
}

test('sidecar hit skips tokenizer output, executes sidecar parsed code, and fetches sidecar once', async () => {
  const pageBase = 'https://deploy.example.com/site/alpha/game/';
  const buildBase = `${BUILD_ORIGIN}/alpha/game/`;
  const sourceA = 'export const value = 40; globalThis.__originTag = "real-source"; // 中文标记\n';
  const sourceB = 'export const extra = 2;\n';
  const entryAUrl = `${buildBase}src/a.js?v=25`;
  const entryBUrl = `${buildBase}src/b.js`;
  const runtimeAUrl = `${pageBase}src/a.js?v=25`;
  const runtimeBUrl = `${pageBase}src/b.js`;

  const depSource = 'globalThis.__depRawExecuted = true;\n';
  const entryDepUrl = `${buildBase}src/dep.js`;
  const runtimeDepUrl = `${pageBase}src/dep.js`;
  const sourceAWithImport = `import "./dep.js";\n${sourceA}`;
  const depEntry = makeEntry({
    source: depSource,
    url: entryDepUrl,
    mutate: (p) => {
      p.code = p.code.split('globalThis.__depRawExecuted = true;').join('globalThis.__depFromSidecar = 77;');
    },
  });
  const entryA = makeEntry({
    source: sourceAWithImport,
    url: entryAUrl,
    mutate: (p) => {
      p.code += '\n;globalThis.__sidecarHits = (globalThis.__sidecarHits || 0) + 1; globalThis.__markerA = "A";\n';
    },
  });
  const entryB = makeEntry({
    source: sourceB,
    url: entryBUrl,
    mutate: (p) => {
      p.code += '\n;globalThis.__markerB = "B";\n';
    },
  });

  const html = '<script type="module" src="./src/a.js?v=25"></script><script type="module" src="./src/b.js"></script>';
  const rt = setupRuntime(html, {
    baseUrl: pageBase,
    files: {
      [runtimeAUrl]: sourceAWithImport,
      [runtimeBUrl]: sourceB,
      [runtimeDepUrl]: depSource,
    },
    sidecarPayload: { version: 1, entries: [entryA, entryB, depEntry] },
  });
  const summary = await rt.run();

  assert.equal(summary.failed, 0);
  assert.equal(summary.executed, 2);
  assert.equal(rt.fetchUrls.length, 1, 'sidecar fetched at most once for multiple records');
  assert.equal(rt.fetchUrls[0], 'https://deploy.example.com/site/__engine/prescripts.json');
  assert.equal(rt.win.__sidecarHits, 1, 'handleModuleEntry used sidecar.parsed.code');
  assert.equal(rt.win.__markerA, 'A');
  assert.equal(rt.win.__markerB, 'B', 'handleModuleEntry entry B used sidecar.parsed.code');
  assert.equal(rt.win.__depFromSidecar, 77, 'prepareModuleRecord dependency used sidecar.parsed.code');
  assert.equal(rt.win.__depRawExecuted, undefined, 'dependency tokenizer output was skipped on sidecar hit');
  assert.deepEqual(summary.entries[0].dependencies, [runtimeDepUrl], 'dependency URL rebound to runtime origin');
  rt.host.dispose();
});

test('sidecar path-suffix match rebinds import URLs and import.meta.url to runtime URL', async () => {
  const pageBase = 'https://cdn.example.com/lowpoly-game/audit/metro/game/';
  const buildBase = `${BUILD_ORIGIN}/metro/game/`;
  const mainSource = 'import { n } from "./dep.js"; export const meta = import.meta.url; globalThis.__sum = n + 1;\n';
  const depSource = 'export const n = 41;\n';
  const sidecarMain = makeEntry({
    source: mainSource,
    url: `${buildBase}main.js?v=7`,
  });
  const sidecarDep = makeEntry({
    source: depSource,
    url: `${buildBase}dep.js`,
  });
  const runtimeMainUrl = `${pageBase}main.js?v=7`;
  const runtimeDepUrl = `${pageBase}dep.js`;

  const rt = setupRuntime('<script type="module" src="./main.js?v=7"></script>', {
    baseUrl: pageBase,
    files: { [runtimeMainUrl]: mainSource, [runtimeDepUrl]: depSource },
    sidecarPayload: { version: 1, entries: [sidecarMain, sidecarDep] },
  });
  const summary = await rt.run();
  assert.equal(summary.failed, 0);
  assert.equal(rt.win.__sum, 42);
  assert.equal(summary.entries[0].imports[0].url, runtimeDepUrl);
  assert.deepEqual(summary.entries[0].dependencies, [runtimeDepUrl]);
  rt.host.dispose();
});

test('source hash mismatch falls back to exact transformModuleSource result', async () => {
  const source = 'globalThis.__hashFallback = "from-real-transform"; export const ok = 1;\n';
  const url = `${BUILD_ORIGIN}/alpha/game/game.js`;
  const sidecarEntry = makeEntry({ source, url });
  sidecarEntry.sourceHash = (sidecarEntry.sourceHash ^ 0x12345678) >>> 0;

  const rt = setupRuntime('<script type="module" src="./game.js"></script>', {
    baseUrl: 'https://deploy.example.com/site/alpha/game/',
    files: { 'https://deploy.example.com/site/alpha/game/game.js': source },
    sidecarPayload: { version: 1, entries: [sidecarEntry] },
  });
  const summary = await rt.run();
  assert.equal(summary.failed, 0);
  assert.equal(rt.win.__hashFallback, 'from-real-transform');
  assert.equal(rt.fetchUrls.length, 1);
  rt.host.dispose();
});

test('sidecar 404, network rejection, timeout, and invalid JSON all fail open to original transform', async () => {
  const source = 'globalThis.__sidecarUnavailableFallback = (globalThis.__sidecarUnavailableFallback || 0) + 1;\n';
  const files = { 'https://deploy.example.com/site/alpha/game/game.js': source };
  const cases = [
    { name: '404', fetch: async () => jsonResponse(null, 404) },
    { name: 'reject-abort', fetch: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; } },
    { name: 'timeout', fetch: () => new Promise(() => {}), timeoutMs: 40 },
    { name: 'bad-json-text', fetch: async () => ({ ok: true, status: 200, text: () => Promise.resolve('{not json') }) },
    { name: 'wrong-version', payload: { version: 2, entries: [makeEntry({ source, url: `${BUILD_ORIGIN}/alpha/game/game.js` })] } },
  ];
  for (const c of cases) {
    let calls = 0;
    const rt = setupRuntime('<script type="module" src="./game.js"></script>', {
      baseUrl: 'https://deploy.example.com/site/alpha/game/',
      files,
      sidecarFetch: async (...args) => {
        calls += 1;
        if (c.fetch) return c.fetch(...args);
        return jsonResponse(c.payload);
      },
    });
    const summary = await rt.run(c.timeoutMs ? { prescriptsTimeoutMs: c.timeoutMs } : {});
    assert.equal(summary.failed, 0, c.name);
    assert.equal(rt.win.__sidecarUnavailableFallback, 1, c.name);
    assert.equal(calls, 1, `${c.name}: sidecar fetch attempted once`);
    rt.host.dispose();
  }
});

test('malformed parsed shapes fall back to original transformModuleSource', async () => {
  const source = 'export const good = 7; globalThis.__malformedFallback = good;\n';
  const url = `${BUILD_ORIGIN}/alpha/game/game.js`;
  const base = makeEntry({ source, url });
  const badParseds = [
    null,
    'string-parsed',
    { ...base.parsed, code: 123 },
    { ...base.parsed, dependencies: 'nope' },
    { ...base.parsed, imports: null },
    { ...base.parsed, staticExportNames: undefined },
    { ...base.parsed, passthrough: 'yes' },
    { ...base.parsed, json: true },
  ];
  for (const bad of badParseds) {
    const entry = { ...base, parsed: bad };
    const rt = setupRuntime('<script type="module" src="./game.js"></script>', {
      baseUrl: 'https://deploy.example.com/site/alpha/game/',
      files: { 'https://deploy.example.com/site/alpha/game/game.js': source },
      sidecarPayload: { version: 1, entries: [entry] },
    });
    const summary = await rt.run();
    assert.equal(summary.failed, 0);
    assert.equal(rt.win.__malformedFallback, 7, JSON.stringify(bad && typeof bad === 'object' ? Object.keys(bad).slice(0, 2) : bad));
    rt.host.dispose();
  }
});

test('allowDynamicImport mismatch and dynamic-import code safety gate never serve wrong parsed result', async () => {
  const source = 'import("./lazy.js").then((m) => { globalThis.__lazyLoaded = m.v; }); export const kind = "dyn";\n';
  const lazySource = 'export const v = 123;\n';
  const buildUrl = `${BUILD_ORIGIN}/alpha/game/game.js`;
  const runtimeUrl = 'https://deploy.example.com/site/alpha/game/game.js';
  const runtimeLazyUrl = 'https://deploy.example.com/site/alpha/game/lazy.js';

  const trueEntry = makeEntry({ source, url: buildUrl, allowDynamicImport: true });
  const onlyTrueSidecar = { version: 1, entries: [trueEntry] };
  const rtFalse = setupRuntime('<script type="module" src="./game.js"></script>', {
    baseUrl: 'https://deploy.example.com/site/alpha/game/',
    files: { [runtimeUrl]: source },
    sidecarPayload: onlyTrueSidecar,
  });
  const summaryFalse = await rtFalse.run({ allowDynamicImport: false });
  assert.equal(summaryFalse.failed, 1, 'allowDynamicImport=false must not reuse allowDynamicImport=true parsed result');
  assert.equal(summaryFalse.errors[0].code, 'MODULE_DYNAMIC_IMPORT_UNSUPPORTED');
  rtFalse.host.dispose();

  const falseEntry = makeEntry({ source: 'export const plain = 1;\n', url: buildUrl, allowDynamicImport: false });
  falseEntry.parsed = trueEntry.parsed;
  const rtTampered = setupRuntime('<script type="module" src="./game.js"></script>', {
    baseUrl: 'https://deploy.example.com/site/alpha/game/',
    files: { [runtimeUrl]: source, [runtimeLazyUrl]: lazySource },
    sidecarPayload: { version: 1, entries: [falseEntry] },
  });
  const summaryTampered = await rtTampered.run({ allowDynamicImport: false });
  assert.equal(summaryTampered.failed, 1, 'tampered allowDynamicImport=false entry with dynamic-import code is rejected');
  assert.equal(summaryTampered.errors[0].code, 'MODULE_DYNAMIC_IMPORT_UNSUPPORTED');
  rtTampered.host.dispose();

  const rtAllowed = setupRuntime('<script type="module" src="./game.js"></script>', {
    baseUrl: 'https://deploy.example.com/site/alpha/game/',
    files: { [runtimeUrl]: source, [runtimeLazyUrl]: lazySource },
    sidecarPayload: { version: 1, entries: [trueEntry] },
  });
  const summaryAllowed = await rtAllowed.run();
  assert.equal(summaryAllowed.failed, 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(rtAllowed.win.__lazyLoaded, 123, 'dynamic import loaded via rebound module URL');
  rtAllowed.host.dispose();
});

test('query mismatch and path-mismatch entries do not match even with identical source hash', async () => {
  const source = 'export const x = 5;\n';
  const runtimeUrl = 'https://deploy.example.com/site/alpha/game/src/game.js?v=2';
  const marker = { code: (code) => `${code}\n;globalThis.__qMarker = "sidecar";\n` };
  const entryWrongQuery = makeEntry({
    source,
    url: `${BUILD_ORIGIN}/alpha/game/src/game.js?v=1`,
    mutate: (p) => { p.code = marker.code(p.code); },
  });
  const entryWrongPath = makeEntry({
    source,
    url: `${BUILD_ORIGIN}/alpha/game/other/sub/game.js`,
    mutate: (p) => { p.code = marker.code(p.code); },
  });

  for (const entry of [entryWrongQuery, entryWrongPath]) {
    const rt = setupRuntime('<script type="module" src="./src/game.js?v=2"></script>', {
      baseUrl: 'https://deploy.example.com/site/alpha/game/',
      files: { [runtimeUrl]: source },
      sidecarPayload: { version: 1, entries: [entry] },
    });
    const summary = await rt.run();
    assert.equal(summary.failed, 0);
    assert.equal(rt.win.__qMarker, undefined, 'non-matching query/path must fall back to runtime transform');
    assert.equal(rt.win.__hashFallback, undefined);
    rt.host.dispose();
  }
});

test('inline module sidecar matching is disabled on ambiguity and inline path suffix mismatch', async () => {
  const sharedSource = 'export const inlineOk = 3; globalThis.__inlineRan = (globalThis.__inlineRan || 0) + 1;\n';
  const e1 = makeEntry({ source: sharedSource, url: `${BUILD_ORIGIN}/alpha/game/page-a.html` });
  const e2 = makeEntry({ source: sharedSource, url: `${BUILD_ORIGIN}/alpha/game/page-b.html` });
  const rt = setupRuntime(`<script type="module">${sharedSource}</script>`, {
    baseUrl: 'https://deploy.example.com/site/alpha/game/page-a.html',
    sidecarPayload: { version: 1, entries: [e1, e2] },
  });
  const summary = await rt.run();
  assert.equal(summary.failed, 0);
  assert.equal(rt.win.__inlineRan, 1);
  rt.host.dispose();
});

test('prescriptsUrl override and prescripts:false opt-out control sidecar fetching', async () => {
  const source = 'export const a = 1; globalThis.__fromSidecarOpt = true;\n';
  const entry = makeEntry({ source, url: 'https://deploy.example.com/site/alpha/game/game.js' });
  entry.parsed.code += '\n;globalThis.__customSidecarUrlHit = 1;\n';
  const seenUrls = [];
  const rt = setupRuntime('<script type="module" src="./game.js"></script>', {
    baseUrl: 'https://deploy.example.com/site/alpha/game/',
    files: { 'https://deploy.example.com/site/alpha/game/game.js': source },
    sidecarFetch: async (url) => {
      seenUrls.push(url);
      return jsonResponse({ version: 1, entries: [entry] });
    },
  });
  const s1 = await rt.run({ prescriptsUrl: 'https://cdn.other/custom/prescripts.json' });
  assert.equal(s1.failed, 0);
  assert.deepEqual(seenUrls, ['https://cdn.other/custom/prescripts.json']);
  assert.equal(rt.win.__customSidecarUrlHit, 1);

  const seenOff = [];
  const rtOff = setupRuntime('<script type="module" src="./game.js"></script>', {
    baseUrl: 'https://deploy.example.com/site/alpha/game/',
    files: { 'https://deploy.example.com/site/alpha/game/game.js': source },
    sidecarFetch: async (url) => {
      seenOff.push(url);
      return jsonResponse({ version: 1, entries: [entry] });
    },
  });
  const s2 = await rtOff.run({ prescripts: false });
  assert.equal(s2.failed, 0);
  assert.deepEqual(seenOff, []);
  assert.equal(rtOff.win.__customSidecarUrlHit, undefined);
  rt.host.dispose();
  rtOff.host.dispose();
});
