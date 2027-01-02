import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { transformModuleSource } from '../../src/air-webhost/modules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const BUILD_ORIGIN = 'http://audit.local';
const DEPLOY_BASE = 'https://deploy.example.com/audit/alpha/game/';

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

function relFromUrl(url) {
  const pathname = new URL(url).pathname;
  const marker = pathname.indexOf('/game/');
  return marker >= 0 ? pathname.slice(marker + '/game/'.length) : pathname.replace(/^\/+/, '');
}

function makeEntry({ source, url, allowDynamicImport = true, mutate = null, parsed: parsedOverride = undefined }) {
  let parsed = parsedOverride;
  if (parsed === undefined) {
    parsed = transformModuleSource(source, { url, allowDynamicImport });
  }
  if (mutate) mutate(parsed);
  return {
    url,
    path: new URL(url).pathname,
    rel: relFromUrl(url),
    sourceHash: fnv1a32(source),
    sourceLength: source.length,
    byteLength: Buffer.byteLength(source, 'utf8'),
    allowDynamicImport,
    parsedHash: parsedHashOf(url, parsed),
    parsed,
  };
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

function setupRuntime(html, { baseUrl, files = {}, sidecarFetch, sidecarPayload = null, useWinFetch = false, fetchImpl = null }) {
  const doc = buildDocumentFromHtml(html);
  const fetchUrls = [];
  const prescriptsFetch = sidecarFetch || (async (url) => {
    fetchUrls.push(url);
    return jsonResponse(sidecarPayload);
  });
  const hostOptions = {
    doc,
    viewport: VIEWPORT,
    baseUrl: baseUrl || DEPLOY_BASE,
  };
  if (useWinFetch) {
    hostOptions.fetch = fetchImpl || globalThis.fetch;
  }
  const host = createAirWebHost(hostOptions);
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
      return Promise.reject(new Error(`missing fixture ${url}`));
    }
    return files[url];
  };
  const runExtra = useWinFetch ? {} : { prescriptsFetch };
  return {
    host,
    win: host.window,
    doc,
    fetchUrls,
    evaluatorCalls,
    loadedUrls,
    run: (extra = {}) => host.runScripts({ evaluator, loadBytes, ...runExtra, ...extra }),
  };
}

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

function stopServer(server) {
  if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

function trackUnhandledRejections() {
  const seen = [];
  const handler = (reason) => { seen.push(reason); };
  process.on('unhandledRejection', handler);
  return {
    seen,
    stop: () => process.removeListener('unhandledRejection', handler),
  };
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const guard = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout: ${label} did not settle in ${ms}ms`)), ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, guard]).finally(() => { if (timer) clearTimeout(timer); });
}

test('sidecar hit executes sidecar parsed code for entries and deps and fetches prescripts/<gameId>.json once', async () => {
  const pageBase = DEPLOY_BASE;
  const buildBase = `${BUILD_ORIGIN}/alpha/game/`;
  const sourceA = 'import "./dep.js";\nexport const value = 40; globalThis.__originTag = "real-source"; // 中文标记\n';
  const sourceB = 'export const extra = 2;\n';
  const depSource = 'globalThis.__depRawExecuted = true;\n';
  const runtimeAUrl = `${pageBase}src/a.js?v=25`;
  const runtimeBUrl = `${pageBase}src/b.js`;
  const runtimeDepUrl = `${pageBase}src/dep.js`;
  const entryA = makeEntry({
    source: sourceA,
    url: `${buildBase}src/a.js?v=25`,
    mutate: (p) => { p.code += '\n;globalThis.__sidecarHits = (globalThis.__sidecarHits || 0) + 1;\n'; },
  });
  const entryB = makeEntry({
    source: sourceB,
    url: `${buildBase}src/b.js`,
    mutate: (p) => { p.code += '\n;globalThis.__markerB = "B";\n'; },
  });
  const depEntry = makeEntry({
    source: depSource,
    url: `${buildBase}src/dep.js`,
    mutate: (p) => { p.code = p.code.split('globalThis.__depRawExecuted = true;').join('globalThis.__depFromSidecar = 77;'); },
  });

  const html = '<script type="module" src="./src/a.js?v=25"></script><script type="module" src="./src/b.js"></script>';
  const rt = setupRuntime(html, {
    baseUrl: pageBase,
    files: { [runtimeAUrl]: sourceA, [runtimeBUrl]: sourceB, [runtimeDepUrl]: depSource },
    sidecarPayload: { version: 1, gameId: 'alpha', entries: [entryA, entryB, depEntry] },
  });
  const summary = await rt.run();
  assert.equal(summary.failed, 0, JSON.stringify(summary.errors));
  assert.equal(summary.executed, 2);
  assert.deepEqual(rt.fetchUrls, ['https://deploy.example.com/audit/__engine/prescripts/alpha.json']);
  assert.equal(rt.win.__sidecarHits, 1);
  assert.equal(rt.win.__markerB, 'B');
  assert.equal(rt.win.__depFromSidecar, 77);
  assert.equal(rt.win.__depRawExecuted, undefined);
  assert.deepEqual(summary.entries[0].dependencies, [runtimeDepUrl]);
  rt.host.dispose();
});

test('real HTTP 200 sidecar hit keeps import.meta.url, resolve and dependency URLs on the real runtime origin', async () => {
  const hits = [];
  const mainSource = 'import { greet } from "./dep.js"; export const out = greet(); globalThis.__metaUrl = import.meta.url; globalThis.__resolvedDep = import.meta.resolve("./dep.js"); globalThis.__out = out;\n';
  const depSource = 'export function greet() { return "hi"; }\n';
  const { server } = await startServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/audit/__engine/prescripts/alpha.json') {
      const payload = {
        version: 1,
        gameId: 'alpha',
        entries: [
          makeEntry({ source: mainSource, url: `${BUILD_ORIGIN}/alpha/game/main.js?v=7` }),
          makeEntry({ source: depSource, url: `${BUILD_ORIGIN}/alpha/game/dep.js` }),
        ],
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}/audit/alpha/game/`;
    const runtimeMainUrl = `${base}main.js?v=7`;
    const runtimeDepUrl = `${base}dep.js`;
    const rt = setupRuntime('<script type="module" src="./main.js?v=7"></script>', {
      baseUrl: base,
      useWinFetch: true,
      files: { [runtimeMainUrl]: mainSource, [runtimeDepUrl]: depSource },
    });
    const summary = await withTimeout(rt.run(), 5000, 'http sidecar run');
    assert.equal(summary.failed, 0, JSON.stringify(summary.errors));
    assert.ok(hits.includes('/audit/__engine/prescripts/alpha.json'));
    assert.equal(rt.win.__metaUrl, runtimeMainUrl);
    assert.equal(rt.win.__resolvedDep, runtimeDepUrl);
    assert.equal(rt.win.__out, 'hi');
    assert.equal(String(rt.win.__metaUrl).includes('audit.local'), false);
    assert.deepEqual(rt.loadedUrls, [runtimeMainUrl, runtimeDepUrl]);
    rt.host.dispose();
  } finally {
    await stopServer(server);
  }
});

test('real HTTP 404 sidecar fails open to original transform and still fetches once', async () => {
  const hits = [];
  const { server } = await startServer((req, res) => {
    hits.push(req.url);
    res.writeHead(404);
    res.end('missing');
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}/audit/alpha/game/`;
    const mainUrl = `${base}main.js`;
    const mainSource = 'globalThis.__fallbackRan = (globalThis.__fallbackRan || 0) + 1;\n';
    const rt = setupRuntime('<script type="module" src="./main.js"></script>', {
      baseUrl: base,
      useWinFetch: true,
      files: { [mainUrl]: mainSource },
    });
    const summary = await withTimeout(rt.run(), 5000, 'http 404 run');
    assert.equal(summary.failed, 0);
    assert.equal(rt.win.__fallbackRan, 1);
    assert.deepEqual(hits.filter((h) => h.includes('__engine/prescripts')), ['/audit/__engine/prescripts/alpha.json']);
    rt.host.dispose();
  } finally {
    await stopServer(server);
  }
});

test('source hash mismatch and 404 remain normal cache misses that run original source transform', async () => {
  const source = 'globalThis.__sidecarCacheMissRan = (globalThis.__sidecarCacheMissRan || 0) + 1;\n';
  const files = { [`${DEPLOY_BASE}game.js`]: source };
  const wrongHashEntry = makeEntry({ source, url: `${BUILD_ORIGIN}/alpha/game/game.js` });
  wrongHashEntry.sourceHash = (wrongHashEntry.sourceHash ^ 0x12345678) >>> 0;
  const missCases = [
    { name: '404', fetch: async () => jsonResponse(null, 404) },
    { name: 'http-404-despite-ok-flag', fetch: async () => ({ ok: true, status: 404, json: async () => { throw new Error('must not parse 404 body'); } }) },
    { name: 'hash-mismatch', payload: { version: 1, entries: [wrongHashEntry] } },
  ];
  for (const c of missCases) {
    let calls = 0;
    const rt = setupRuntime('<script type="module" src="./game.js"></script>', {
      baseUrl: DEPLOY_BASE,
      files,
      sidecarFetch: async (...args) => {
        calls += 1;
        if (c.fetch) return c.fetch(...args);
        return jsonResponse(c.payload);
      },
    });
    const summary = await withTimeout(rt.run(), 3000, c.name);
    assert.equal(summary.failed, 0, `${c.name}: ${JSON.stringify(summary.errors)}`);
    assert.equal(rt.win.__sidecarCacheMissRan, 1, c.name);
    assert.equal(rt.host.errors.length, 0, `${c.name}: cache miss reports no error`);
    assert.equal(calls, 1, `${c.name}: sidecar fetch attempted once`);
    rt.host.dispose();
  }
});

test('sidecar transport, timeout, HTTP, JSON and schema failures fail closed with MODULE_LOAD_ERROR and never run source', async () => {
  const source = 'globalThis.__sidecarTransportFallback = (globalThis.__sidecarTransportFallback || 0) + 1;\n';
  const files = { [`${DEPLOY_BASE}game.js`]: source };
  const errorCases = [
    { name: 'http-500', fetch: async () => jsonResponse({ error: 'boom' }, 500) },
    { name: 'http-403', fetch: async () => ({ ok: false, status: 403, json: async () => ({ version: 1, entries: [] }) }) },
    { name: 'reject-network', fetch: async () => { throw new Error('network down'); } },
    { name: 'reject-abort', fetch: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; } },
    { name: 'timeout', fetch: () => new Promise(() => {}), timeoutMs: 40 },
    { name: 'bad-json-text', fetch: async () => ({ ok: true, status: 200, text: () => Promise.resolve('{not json') }) },
    { name: 'json-reject', fetch: async () => ({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('bad json body')) }) },
    { name: 'wrong-version', payload: { version: 2, entries: [makeEntry({ source, url: `${BUILD_ORIGIN}/alpha/game/game.js` })] } },
    { name: 'missing-version', payload: { entries: [] } },
    { name: 'entries-not-array', payload: { version: 1, entries: {} } },
    { name: 'null-payload', payload: null },
    { name: 'array-payload', payload: [] },
    { name: 'non-object-response', fetch: async () => null },
    { name: 'unreadable-response', fetch: async () => ({ ok: true, status: 200 }) },
  ];
  for (const c of errorCases) {
    const rejections = trackUnhandledRejections();
    let calls = 0;
    let summary;
    try {
      const rt = setupRuntime('<script type="module" src="./game.js"></script>', {
        baseUrl: DEPLOY_BASE,
        files,
        sidecarFetch: async (...args) => {
          calls += 1;
          if (c.fetch) return c.fetch(...args);
          return jsonResponse(c.payload);
        },
      });
      summary = await withTimeout(rt.run(c.timeoutMs ? { prescriptsTimeoutMs: c.timeoutMs } : {}), 3000, c.name);
      assert.equal(summary.failed, 1, `${c.name}: must fail closed`);
      assert.equal(summary.executed, 0, `${c.name}: no module executed`);
      assert.equal(rt.win.__sidecarTransportFallback, undefined, `${c.name}: source transform fallback must never execute`);
      assert.equal(summary.errors.length, 1, `${c.name}: exactly one reported error`);
      const rec = summary.errors[0];
      assert.equal(rec.code, 'MODULE_LOAD_ERROR', `${c.name}: typed code on summary record`);
      assert.equal(rec.phase, 'module-load', `${c.name}: module-load phase`);
      assert.ok(rec.error && rec.error.code === 'MODULE_LOAD_ERROR', `${c.name}: typed error object`);
      assert.ok(rec.error.cause !== undefined && rec.error.cause !== null, `${c.name}: error carries cause`);
      assert.ok(rt.host.errors.some((e) => e.code === 'MODULE_LOAD_ERROR' && e.error && e.error.cause != null), `${c.name}: host.errors channel receives typed error with cause`);
      assert.equal(calls, 1, `${c.name}: sidecar fetch attempted once`);
      rt.host.dispose();
      await new Promise((resolve) => setTimeout(resolve, 5));
      assert.deepEqual(rejections.seen, [], `${c.name}: no unhandled rejections`);
    } finally {
      rejections.stop();
    }
  }
});

test('malformed parsed shapes (entry and dependency) are rejected and runScripts always settles without unhandled rejection', async () => {
  const mainSource = 'import { v } from "./dep.js"; globalThis.__mainOk = v;\n';
  const depSource = 'export const v = 7;\n';
  const depUrl = `${BUILD_ORIGIN}/alpha/game/dep.js`;
  const mainUrl = `${BUILD_ORIGIN}/alpha/game/main.js`;
  const rtMainUrl = `${DEPLOY_BASE}main.js`;
  const rtDepUrl = `${DEPLOY_BASE}dep.js`;
  const validDep = makeEntry({ source: depSource, url: depUrl });
  const validMain = makeEntry({ source: mainSource, url: mainUrl });
  const badDepVariants = [
    ['imports:[null]', { ...validDep.parsed, imports: [null] }],
    ['bindings:5', { ...validDep.parsed, imports: [{ specifier: './x.js', url: depUrl, bindings: 5 }] }],
    ['exportSpecs:[null]', { ...validDep.parsed, exportSpecs: [null] }],
    ['localExports:[null]', { ...validDep.parsed, localExports: [null] }],
    ['tampered exportSpecs empty but staticExportNames kept', { ...validDep.parsed, exportSpecs: [] }],
    ['dependencies:[null]', { ...validDep.parsed, dependencies: [null] }],
    ['dependencies missing specifier', { ...validDep.parsed, dependencies: [{ url: depUrl }] }],
  ];
  const badMainVariants = [
    ['imports:[null]', { ...validMain.parsed, imports: [null] }],
    ['bindings:5', { ...validMain.parsed, imports: [{ ...validMain.parsed.imports[0], bindings: 5 }] }],
    ['exportSpecs:[null]', { ...validMain.parsed, exportSpecs: [null] }],
    ['localExports:[null]', { ...validMain.parsed, localExports: [null] }],
    ['namedReexports:[null]', { ...validMain.parsed, namedReexports: [null] }],
    ['starReexports:[null]', { ...validMain.parsed, starReexports: [null] }],
    ['namespaceReexports:[null]', { ...validMain.parsed, namespaceReexports: [null] }],
    ['dependencies:[null]', { ...validMain.parsed, dependencies: [null] }],
  ];
  const rejections = trackUnhandledRejections();
  try {
    const tests = [];
    for (const [label, parsed] of badDepVariants) {
      tests.push({ label: `dep ${label}`, entries: [validMain, { ...validDep, parsed }] });
    }
    for (const [label, parsed] of badMainVariants) {
      tests.push({ label: `main ${label}`, entries: [{ ...validMain, parsed }, validDep] });
    }
    for (const t of tests) {
      const rt = setupRuntime('<script type="module" src="./main.js"></script>', {
        baseUrl: DEPLOY_BASE,
        files: { [rtMainUrl]: mainSource, [rtDepUrl]: depSource },
        sidecarPayload: { version: 1, entries: t.entries },
      });
      const summary = await withTimeout(rt.run(), 3000, t.label);
      assert.equal(summary.failed, 0, `${t.label}: ${JSON.stringify(summary.errors)}`);
      assert.equal(rt.win.__mainOk, 7, t.label);
      rt.host.dispose();
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(rejections.seen, []);
  } finally {
    rejections.stop();
  }
});

test('tampered dependency export metadata that passes shape validation rolls back to real transform and still succeeds', async () => {
  const depSource = 'export const v = 7;\n';
  const mainSource = 'import { v } from "./dep.js"; globalThis.__rollbackOk = v;\n';
  const depUrl = `${BUILD_ORIGIN}/alpha/game/dep.js`;
  const mainUrl = `${BUILD_ORIGIN}/alpha/game/main.js`;
  const rtMainUrl = `${DEPLOY_BASE}main.js`;
  const rtDepUrl = `${DEPLOY_BASE}dep.js`;
  const validDep = makeEntry({ source: depSource, url: depUrl });
  const validMain = makeEntry({ source: mainSource, url: mainUrl });
  const tamperedDep = {
    ...validDep.parsed,
    exportSpecs: [{ kind: 'local', exported: 'other' }],
    staticExportNames: ['other'],
    localExports: [{ exported: 'other', local: 'v' }],
    exportNames: ['other'],
  };
  const rejections = trackUnhandledRejections();
  try {
    const rt = setupRuntime('<script type="module" src="./main.js"></script>', {
      baseUrl: DEPLOY_BASE,
      files: { [rtMainUrl]: mainSource, [rtDepUrl]: depSource },
      sidecarPayload: { version: 1, entries: [validMain, { ...validDep, parsed: tamperedDep }] },
    });
    const summary = await withTimeout(rt.run(), 3000, 'rollback link');
    assert.equal(summary.failed, 0, JSON.stringify(summary.errors));
    assert.equal(rt.win.__rollbackOk, 7);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(rejections.seen, []);
    rt.host.dispose();
  } finally {
    rejections.stop();
  }
});

test('path disambiguation: 12 same-named index.js modules all hit and cross-game same-rel entries resolve per game', async () => {
  const buildBase = `${BUILD_ORIGIN}/alpha/game/`;
  const pageBase = DEPLOY_BASE;
  const entries = [];
  const files = {};
  const htmlParts = [];
  for (let i = 0; i < 12; i += 1) {
    const source = `export const modId = ${i}; globalThis.__modHits = (globalThis.__modHits || []); globalThis.__modHits.push(${i});\n`;
    const rel = `mod${i}/index.js`;
    entries.push(makeEntry({
      source,
      url: `${buildBase}${rel}`,
      mutate: (p) => { p.code += `\n;globalThis.__sidecarHit_${i} = true;\n`; },
    }));
    files[`${pageBase}${rel}`] = source;
    htmlParts.push(`<script type="module" src="./${rel}"></script>`);
  }
  // cross-game entry with same rel and same source but different game placeholder must not clobber (sidecar only has alpha entries)
  const rt = setupRuntime(htmlParts.join(''), {
    baseUrl: pageBase,
    files,
    sidecarPayload: { version: 1, entries },
  });
  const summary = await withTimeout(rt.run(), 5000, '12 index.js');
  assert.equal(summary.failed, 0, JSON.stringify(summary.errors));
  assert.equal(summary.executed, 12);
  for (let i = 0; i < 12; i += 1) {
    assert.equal(rt.win[`__sidecarHit_${i}`], true, `mod${i} hit sidecar`);
  }
  rt.host.dispose();
});

test('allowDynamicImport=false never consumes sidecar and runtime rejects dynamic import; default true consumes', async () => {
  const source = 'import("./lazy.js").then((m) => { globalThis.__lazyLoaded = m.v; }); export const kind = "dyn";\n';
  const lazySource = 'export const v = 123;\n';
  const url = `${BUILD_ORIGIN}/alpha/game/game.js`;
  const entry = makeEntry({ source, url, mutate: (p) => { p.code += '\n;globalThis.__dynSidecarMarker = true;\n'; } });
  const rtFalse = setupRuntime('<script type="module" src="./game.js"></script>', {
    baseUrl: DEPLOY_BASE,
    files: { [`${DEPLOY_BASE}game.js`]: source },
    sidecarPayload: { version: 1, entries: [entry] },
  });
  const summaryFalse = await withTimeout(rtFalse.run({ allowDynamicImport: false }), 3000, 'allowDynamicImport false');
  assert.equal(summaryFalse.failed, 1);
  assert.equal(summaryFalse.errors[0].code, 'MODULE_DYNAMIC_IMPORT_UNSUPPORTED');
  assert.equal(rtFalse.win.__dynSidecarMarker, undefined);
  rtFalse.host.dispose();

  const rtAllowed = setupRuntime('<script type="module" src="./game.js"></script>', {
    baseUrl: DEPLOY_BASE,
    files: { [`${DEPLOY_BASE}game.js`]: source, [`${DEPLOY_BASE}lazy.js`]: lazySource },
    sidecarPayload: { version: 1, entries: [entry] },
  });
  const summaryAllowed = await withTimeout(rtAllowed.run(), 3000, 'allowDynamicImport true');
  assert.equal(summaryAllowed.failed, 0, JSON.stringify(summaryAllowed.errors));
  assert.equal(rtAllowed.win.__dynSidecarMarker, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(rtAllowed.win.__lazyLoaded, 123);
  rtAllowed.host.dispose();
});

test('prescriptsUrl override, engineBase override and prescripts:false opt-out control sidecar fetching', async () => {
  const source = 'export const a = 1;\n';
  const customEntry = makeEntry({ source, url: 'https://deploy.example.com/audit/alpha/game/game.js', mutate: (p) => { p.code += '\n;globalThis.__customSidecarUrlHit = 1;\n'; } });
  const seenUrls = [];
  const rt = setupRuntime('<script type="module" src="./game.js"></script>', {
    baseUrl: DEPLOY_BASE,
    files: { [`${DEPLOY_BASE}game.js`]: source },
    sidecarFetch: async (url) => {
      seenUrls.push(url);
      return jsonResponse({ version: 1, entries: [customEntry] });
    },
  });
  const s1 = await rt.run({ prescriptsUrl: 'https://cdn.other/custom/prescripts.json' });
  assert.equal(s1.failed, 0);
  assert.deepEqual(seenUrls, ['https://cdn.other/custom/prescripts.json']);
  assert.equal(rt.win.__customSidecarUrlHit, 1);
  rt.host.dispose();

  const seenBase = [];
  const rtBase = setupRuntime('<script type="module" src="./game.js"></script>', {
    baseUrl: DEPLOY_BASE,
    files: { [`${DEPLOY_BASE}game.js`]: source },
    sidecarFetch: async (url) => {
      seenBase.push(url);
      return jsonResponse({ version: 1, entries: [] });
    },
  });
  await rtBase.run({ engineBase: 'https://cdn.other/engine-root/' });
  assert.deepEqual(seenBase, ['https://cdn.other/engine-root/prescripts/alpha.json']);
  rtBase.host.dispose();

  const seenOff = [];
  const rtOff = setupRuntime('<script type="module" src="./game.js"></script>', {
    baseUrl: DEPLOY_BASE,
    files: { [`${DEPLOY_BASE}game.js`]: source },
  });
  const s2 = await rtOff.run({ prescripts: false, prescriptsFetch: async (url) => { seenOff.push(url); return jsonResponse({ version: 1, entries: [] }); } });
  assert.equal(s2.failed, 0);
  assert.deepEqual(seenOff, []);
  rtOff.host.dispose();
});

test('P1 r3 entry imports binding tampered against non-sidecar dependency falls back and succeeds', async () => {
  const mainSource = 'import { v } from "./dep.js"; export const out = v; globalThis.__entryTamperOut = out;\n';
  const depSource = 'export const v = 7; globalThis.__entryTamperDepRuns = (globalThis.__entryTamperDepRuns || 0) + 1;\n';
  const mainBuildUrl = `${BUILD_ORIGIN}/alpha/game/main.js`;
  const mainRuntimeUrl = `${DEPLOY_BASE}main.js`;
  const depRuntimeUrl = `${DEPLOY_BASE}dep.js`;
  const mainEntry = makeEntry({
    source: mainSource,
    url: mainBuildUrl,
    mutate: (p) => { p.imports[0].bindings[0].imported = 'doesNotExistOnDep'; },
  });
  const rejections = trackUnhandledRejections();
  try {
    const rt = setupRuntime('<script type="module" src="./main.js"></script>', {
      baseUrl: DEPLOY_BASE,
      files: { [mainRuntimeUrl]: mainSource, [depRuntimeUrl]: depSource },
      sidecarPayload: { version: 1, entries: [mainEntry] },
    });
    const summary = await withTimeout(rt.run(), 5000, 'entry imports tamper');
    assert.equal(summary.failed, 0, JSON.stringify(summary.errors));
    assert.equal(rt.win.__entryTamperOut, 7);
    assert.equal(rt.win.__entryTamperDepRuns, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(rejections.seen, []);
    rt.host.dispose();
  } finally {
    rejections.stop();
  }
});

test('P1 r3 shared module executes exactly once when middle entry sidecar has broken imports across 3 entries', async () => {
  const sharedSource = 'globalThis.__sharedCount = (globalThis.__sharedCount || 0) + 1; export const v = 7;\n';
  const buildBase = `${BUILD_ORIGIN}/alpha/game/`;
  const files = { [`${DEPLOY_BASE}shared.js`]: sharedSource };
  const htmlParts = [];
  const entries = [
    makeEntry({
      source: sharedSource,
      url: `${buildBase}shared.js`,
      mutate: (p) => { p.code += '\n;globalThis.__sharedFromSidecar = true;\n'; },
    }),
  ];
  for (const name of ['e1', 'e2', 'e3']) {
    const source = `import { v } from "./shared.js"; globalThis.__${name}Val = v; globalThis.__${name}Runs = (globalThis.__${name}Runs || 0) + 1;\n`;
    entries.push(makeEntry({
      source,
      url: `${buildBase}${name}.js`,
      mutate: name === 'e2' ? (p) => { p.imports[0].bindings[0].imported = 'noSuchExport'; } : null,
    }));
    files[`${DEPLOY_BASE}${name}.js`] = source;
    htmlParts.push(`<script type="module" src="./${name}.js"></script>`);
  }
  const rejections = trackUnhandledRejections();
  try {
    const rt = setupRuntime(htmlParts.join(''), {
      baseUrl: DEPLOY_BASE,
      files,
      sidecarPayload: { version: 1, entries },
    });
    const summary = await withTimeout(rt.run(), 5000, '3 shared entries');
    assert.equal(summary.failed, 0, JSON.stringify(summary.errors));
    assert.equal(summary.executed, 3);
    assert.equal(rt.win.__sharedCount, 1, 'shared module side effect must run exactly once');
    assert.equal(rt.win.__sharedFromSidecar, true, 'healthy shared sidecar module is still used via sidecar');
    assert.equal(rt.win.__e1Val, 7);
    assert.equal(rt.win.__e2Val, 7);
    assert.equal(rt.win.__e3Val, 7);
    assert.equal(rt.win.__e1Runs, 1);
    assert.equal(rt.win.__e2Runs, 1);
    assert.equal(rt.win.__e3Runs, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(rejections.seen, []);
    rt.host.dispose();
  } finally {
    rejections.stop();
  }
});

test('P1 r3 tampered dependencies ghost edges never fetch non-existent modules (entry and dependency)', async () => {
  const rejections = trackUnhandledRejections();
  try {
    const entrySource = 'export const ok = 1; globalThis.__ghostOk = ok;\n';
    const ghostEntry = makeEntry({
      source: entrySource,
      url: `${BUILD_ORIGIN}/alpha/game/game.js`,
      mutate: (p) => {
        p.dependencies = [{ specifier: './ghost.js', url: `${BUILD_ORIGIN}/alpha/game/ghost.js` }];
      },
    });
    const rt = setupRuntime('<script type="module" src="./game.js"></script>', {
      baseUrl: DEPLOY_BASE,
      files: { [`${DEPLOY_BASE}game.js`]: entrySource },
      sidecarPayload: { version: 1, entries: [ghostEntry] },
    });
    const summary = await withTimeout(rt.run(), 5000, 'entry ghost dep');
    assert.equal(summary.failed, 0, JSON.stringify(summary.errors));
    assert.equal(rt.win.__ghostOk, 1);
    assert.ok(!rt.loadedUrls.some((u) => u.includes('ghost.js')), `ghost.js must never be requested: ${JSON.stringify(rt.loadedUrls)}`);
    rt.host.dispose();

    const depSource = 'export const d = 3;\n';
    const main2Source = 'import { d } from "./dep2.js"; globalThis.__main2Val = d;\n';
    const dep2BuildUrl = `${BUILD_ORIGIN}/alpha/game/dep2.js`;
    const entries = [
      makeEntry({
        source: depSource,
        url: dep2BuildUrl,
        mutate: (p) => {
          p.dependencies = [{ specifier: './phantom-dep.js', url: `${BUILD_ORIGIN}/alpha/game/phantom-dep.js` }];
        },
      }),
      makeEntry({ source: main2Source, url: `${BUILD_ORIGIN}/alpha/game/e3.js` }),
    ];
    const html = '<script type="module" src="./main2.js"></script><script type="module" src="./e3.js"></script>';
    const files = {
      [`${DEPLOY_BASE}main2.js`]: main2Source,
      [`${DEPLOY_BASE}e3.js`]: main2Source,
      [`${DEPLOY_BASE}dep2.js`]: depSource,
    };
    const rt2 = setupRuntime(html, {
      baseUrl: DEPLOY_BASE,
      files,
      sidecarPayload: { version: 1, entries },
    });
    const summary2 = await withTimeout(rt2.run(), 5000, 'dep ghost dep');
    assert.equal(summary2.failed, 0, JSON.stringify(summary2.errors));
    assert.equal(rt2.win.__main2Val, 3);
    assert.ok(!rt2.loadedUrls.some((u) => u.includes('phantom-dep.js') || u.includes('ghost.js')), `no phantom fetch: ${JSON.stringify(rt2.loadedUrls)}`);
    rt2.host.dispose();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(rejections.seen, []);
  } finally {
    rejections.stop();
  }
});

test('P1 r3 passthrough with non-empty dependencies falls back and real source syntax error still fails', async () => {
  const source = 'globalThis.__passthroughRan = true;\n';
  const passthroughEntry = makeEntry({
    source,
    url: `${BUILD_ORIGIN}/alpha/game/plain.js`,
    mutate: (p) => {
      p.passthrough = true;
      p.dependencies = [{ specifier: './fake.js', url: `${BUILD_ORIGIN}/alpha/game/fake.js` }];
    },
  });
  const rt = setupRuntime('<script type="module" src="./plain.js"></script>', {
    baseUrl: DEPLOY_BASE,
    files: { [`${DEPLOY_BASE}plain.js`]: source },
    sidecarPayload: { version: 1, entries: [passthroughEntry] },
  });
  const summary = await withTimeout(rt.run(), 5000, 'passthrough non-empty deps');
  assert.equal(summary.failed, 0, JSON.stringify(summary.errors));
  assert.equal(rt.win.__passthroughRan, true);
  assert.ok(!rt.loadedUrls.some((u) => u.includes('fake.js')));
  rt.host.dispose();

  const badSyntax = 'export const = ;\n';
  const rtErr = setupRuntime('<script type="module" src="./bad.js"></script>', {
    baseUrl: DEPLOY_BASE,
    files: { [`${DEPLOY_BASE}bad.js`]: badSyntax },
    sidecarFetch: async () => jsonResponse(null, 404),
  });
  const summaryErr = await withTimeout(rtErr.run(), 5000, 'real syntax error');
  assert.equal(summaryErr.failed, 1);
  assert.equal(summaryErr.errors[0].code, 'MODULE_SYNTAX_ERROR');
  rtErr.host.dispose();
});

test('P1 r3 shared module with ghost-dependency tampering still executes side effect exactly once across entries', async () => {
  const sharedSource = 'globalThis.__sharedGhostCount = (globalThis.__sharedGhostCount || 0) + 1; export const v = 9;\n';
  const buildBase = `${BUILD_ORIGIN}/alpha/game/`;
  const files = { [`${DEPLOY_BASE}shared.js`]: sharedSource };
  const entries = [
    makeEntry({
      source: sharedSource,
      url: `${buildBase}shared.js`,
      mutate: (p) => {
        p.dependencies = [{ specifier: './ghost-shared.js', url: `${buildBase}ghost-shared.js` }];
        p.code += '\n;globalThis.__sidecarGhostShouldNotRun = true;';
      },
    }),
  ];
  const htmlParts = [];
  for (const name of ['a1', 'a2']) {
    const source = `import { v } from "./shared.js"; globalThis.__${name}Val = v;\n`;
    entries.push(makeEntry({ source, url: `${buildBase}${name}.js` }));
    files[`${DEPLOY_BASE}${name}.js`] = source;
    htmlParts.push(`<script type="module" src="./${name}.js"></script>`);
  }
  const rt = setupRuntime(htmlParts.join(''), {
    baseUrl: DEPLOY_BASE,
    files,
    sidecarPayload: { version: 1, entries },
  });
  const summary = await withTimeout(rt.run(), 5000, 'shared ghost dep');
  assert.equal(summary.failed, 0, JSON.stringify(summary.errors));
  assert.equal(rt.win.__sharedGhostCount, 1);
  assert.equal(rt.win.__a1Val, 9);
  assert.equal(rt.win.__a2Val, 9);
  assert.ok(!rt.loadedUrls.some((u) => u.includes('ghost-shared.js')));
  assert.equal(rt.win.__sidecarGhostShouldNotRun, undefined);
  rt.host.dispose();
});

test('P1 r4 forged side-effect ghost edge (dependencies + imports bindings:[]) with ghost file present is never fetched or executed', async () => {
  const source = 'export const ok = 1; globalThis.__r4Ok = ok;\n';
  const ghostSource = 'globalThis.__GHOST_EXEC = 1;\n';
  const ghostBuildUrl = `${BUILD_ORIGIN}/alpha/game/ghost.js`;
  const ghostRuntimeUrl = `${DEPLOY_BASE}ghost.js`;
  const entry = makeEntry({ source, url: `${BUILD_ORIGIN}/alpha/game/game.js` });
  // Forge the same pure side-effect edge in BOTH dependencies and imports, WITHOUT updating parsedHash.
  entry.parsed.dependencies.push({ specifier: './ghost.js', url: ghostBuildUrl });
  entry.parsed.imports.push({ specifier: './ghost.js', url: ghostBuildUrl, bindings: [] });
  const rt = setupRuntime('<script type="module" src="./game.js"></script>', {
    baseUrl: DEPLOY_BASE,
    files: { [`${DEPLOY_BASE}game.js`]: source, [ghostRuntimeUrl]: ghostSource },
    sidecarPayload: { version: 1, entries: [entry] },
  });
  const summary = await withTimeout(rt.run(), 5000, 'forged ghost present');
  assert.equal(summary.failed, 0, JSON.stringify(summary.errors));
  assert.equal(rt.win.__r4Ok, 1);
  assert.ok(!rt.loadedUrls.some((u) => u.includes('ghost.js')), `ghost.js must never be fetched: ${JSON.stringify(rt.loadedUrls)}`);
  assert.equal(rt.win.__GHOST_EXEC, undefined, 'ghost module side effect must never execute');
  rt.host.dispose();
});

test('P1 r4 forged side-effect ghost edge with ghost 404 still evaluates legitimate source successfully', async () => {
  const source = 'export const ok = 2; globalThis.__r4Ghost404Ok = ok;\n';
  const entry = makeEntry({ source, url: `${BUILD_ORIGIN}/alpha/game/game.js` });
  entry.parsed.dependencies.push({ specifier: './ghost.js', url: `${BUILD_ORIGIN}/alpha/game/ghost.js` });
  entry.parsed.imports.push({ specifier: './ghost.js', url: `${BUILD_ORIGIN}/alpha/game/ghost.js`, bindings: [] });
  const rt = setupRuntime('<script type="module" src="./game.js"></script>', {
    baseUrl: DEPLOY_BASE,
    files: { [`${DEPLOY_BASE}game.js`]: source },
    sidecarPayload: { version: 1, entries: [entry] },
  });
  const summary = await withTimeout(rt.run(), 5000, 'forged ghost 404');
  assert.equal(summary.failed, 0, JSON.stringify(summary.errors));
  assert.equal(rt.win.__r4Ghost404Ok, 2);
  assert.ok(!rt.loadedUrls.some((u) => u.includes('ghost.js')), `ghost.js must never be fetched: ${JSON.stringify(rt.loadedUrls)}`);
  rt.host.dispose();
});

test('P1 r4 forged side-effect ghost edge inside dynamic-import target never runs ghost module', async () => {
  const lazySource = 'export const ok = 7; globalThis.__r4LazyOk = ok;\n';
  const ghostSource = 'globalThis.__DYN_GHOST = 99;\n';
  const lazyBuildUrl = `${BUILD_ORIGIN}/alpha/game/lazy.js`;
  const ghostBuildUrl = `${BUILD_ORIGIN}/alpha/game/ghost.js`;
  const lazyEntry = makeEntry({ source: lazySource, url: lazyBuildUrl });
  lazyEntry.parsed.dependencies.push({ specifier: './ghost.js', url: ghostBuildUrl });
  lazyEntry.parsed.imports.push({ specifier: './ghost.js', url: ghostBuildUrl, bindings: [] });
  const inlineMain = 'const m = await import("./lazy.js"); globalThis.__r4MainGot = m.ok;\n';
  const rt = setupRuntime(`<script type="module">${inlineMain}</script>`, {
    baseUrl: DEPLOY_BASE,
    files: { [`${DEPLOY_BASE}lazy.js`]: lazySource, [`${DEPLOY_BASE}ghost.js`]: ghostSource },
    sidecarPayload: { version: 1, entries: [lazyEntry] },
  });
  const summary = await withTimeout(rt.run(), 5000, 'forged ghost dynamic import');
  assert.equal(summary.failed, 0, JSON.stringify(summary.errors));
  assert.equal(rt.win.__r4MainGot, 7);
  assert.equal(rt.win.__r4LazyOk, 7);
  assert.ok(!rt.loadedUrls.some((u) => u.includes('ghost.js')), `ghost.js must never be fetched: ${JSON.stringify(rt.loadedUrls)}`);
  assert.equal(rt.win.__DYN_GHOST, undefined, 'dynamic-import ghost side effect must never execute');
  rt.host.dispose();
});

test('P1 r4 sidecar entry missing parsedHash is treated as untrusted and falls back to source transform', async () => {
  const source = 'export const ok = 3; globalThis.__r4NoHashOk = ok;\n';
  const entry = makeEntry({
    source,
    url: `${BUILD_ORIGIN}/alpha/game/game.js`,
    mutate: (p) => { p.code += '\n;globalThis.__r4NoHashMarker = true;\n'; },
  });
  delete entry.parsedHash;
  const rt = setupRuntime('<script type="module" src="./game.js"></script>', {
    baseUrl: DEPLOY_BASE,
    files: { [`${DEPLOY_BASE}game.js`]: source },
    sidecarPayload: { version: 1, entries: [entry] },
  });
  const summary = await withTimeout(rt.run(), 5000, 'missing parsedHash');
  assert.equal(summary.failed, 0, JSON.stringify(summary.errors));
  assert.equal(rt.win.__r4NoHashOk, 3);
  assert.equal(rt.win.__r4NoHashMarker, undefined, 'entry without parsedHash must not execute sidecar parsed.code');
  rt.host.dispose();
});
