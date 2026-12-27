import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  SYSTEM_FONTS_MANIFEST_PATH,
  bootSampleInPage,
  createBaseResolvingFetch,
  createBaseResolvingRequest,
  createResilientFontLoader,
  evaluateGameScript,
  loadSystemFontFaces,
  resolveFontsManifestUrl,
} from '../../tools/air-sample-runner/browser-boot.mjs';
import { renderRunnerPage, resolveRunnerConfig } from '../../tools/air-sample-runner/runner-page.mjs';
import {
  FONTS_MANIFEST_PATH,
  SYSTEM_FONTS_SCHEMA,
  resolveSystemFontsConfig,
  startSampleServer,
} from '../../tools/air-sample-runner/serve-sample.mjs';
import { formatSampleHelp, parseSampleArgs, runSample } from '../../tools/air-sample-runner/run-sample.mjs';
import {
  createFakeBootFactory,
  createFakePageGlobals,
  createFakeSampleServer,
  createFakeSlot,
  makePassingProbe,
  makePassingScreenshotBytes,
} from './fixtures.mjs';

const BASE = 'http://127.0.0.1:9/game/brick-breaker/';

function fakeResponse(body, status = 200) {
  const bytes = body instanceof Uint8Array ? body : Uint8Array.from(Buffer.from(String(body), 'utf8'));
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(body instanceof Uint8Array ? Buffer.from(body).toString('utf8') : String(body)),
    arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
  };
}

function makeFontsFetch() {
  const calls = [];
  const files = {
    '/fonts/manifest': JSON.stringify({
      schema: 'air-sample-system-fonts/1',
      enabled: true,
      fonts: [
        { family: 'Microsoft YaHei', url: '/fonts/msyh.ttc', weight: 400, style: 'normal', faceIndex: 0 },
        { family: 'Microsoft YaHei UI', url: '/fonts/msyh.ttc', weight: 400, style: 'normal', faceIndex: 1 },
        { family: 'Segoe UI', url: '/fonts/segoeui.ttf', weight: 400, style: 'normal', faceIndex: 0 },
      ],
    }),
    '/fonts/msyh.ttc': new Uint8Array([0x74, 0x74, 0x63, 0x66, 1, 2, 3, 4]),
    '/fonts/segoeui.ttf': new Uint8Array([5, 6, 7, 8]),
  };
  const fetch = (url) => {
    calls.push(String(url));
    const pathname = new URL(String(url)).pathname;
    if (!(pathname in files)) return Promise.resolve(fakeResponse('not found', 404));
    return Promise.resolve(fakeResponse(files[pathname]));
  };
  return { fetch, calls, files };
}

async function settleBoot(promise, drainRaf) {
  let settled = false;
  let failure = null;
  let value = null;
  promise.then((v) => { settled = true; value = v; }, (e) => { settled = true; failure = e; });
  for (let i = 0; i < 80 && !settled; i += 1) {
    drainRaf(1000 + i);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (failure) throw failure;
  if (!settled) throw new Error('boot did not settle');
  return value;
}

test('browser-boot: createBaseResolvingRequest resolves relative and URL-like inputs against the game base', () => {
  class FakeRequest {
    constructor(input, init) {
      this.url = input && typeof input === 'object' && typeof input.url === 'string' ? input.url : String(input);
      this.method = init && init.method ? init.method : 'GET';
      this.headers = init && init.headers ? init.headers : null;
    }
  }
  const Request = createBaseResolvingRequest(FakeRequest, BASE);
  assert.equal(typeof Request, 'function');
  assert.equal(Request.name, 'Request');
  const relative = new Request('assets/models/char_swat.glb?v=9', { method: 'GET' });
  assert.equal(relative.url, 'http://127.0.0.1:9/game/brick-breaker/assets/models/char_swat.glb?v=9');
  assert.ok(relative instanceof FakeRequest);
  const absolute = new Request('http://other.test/x.glb');
  assert.equal(absolute.url, 'http://other.test/x.glb');
  const urlLike = new Request(new URL('http://127.0.0.1:9/game/brick-breaker/levels/a.json'));
  assert.equal(urlLike.url, 'http://127.0.0.1:9/game/brick-breaker/levels/a.json');
  const existing = new FakeRequest('http://127.0.0.1:9/game/brick-breaker/already.json');
  assert.equal(new Request(existing).url, 'http://127.0.0.1:9/game/brick-breaker/already.json');
  assert.equal(createBaseResolvingRequest(null, BASE), null);
  const noBase = createBaseResolvingRequest(FakeRequest, null);
  assert.equal(new noBase('assets/x.glb').url, 'assets/x.glb');
  assert.equal(resolveFontsManifestUrl(BASE, SYSTEM_FONTS_MANIFEST_PATH), 'http://127.0.0.1:9/fonts/manifest');
  assert.equal(resolveFontsManifestUrl('/game/x/', '/fonts/manifest'), '/fonts/manifest');
  assert.equal(resolveFontsManifestUrl(BASE, 'http://cdn.test/fonts/manifest'), 'http://cdn.test/fonts/manifest');
  assert.equal(resolveFontsManifestUrl(BASE, ''), null);
});

test('browser-boot: evaluateGameScript provides base-resolving Request, Headers and Response globals', () => {
  class AmbientRequest {
    constructor(input, init) {
      this.url = String(input);
      this.init = init || null;
    }
  }
  class AmbientHeaders {
    constructor(init) { this.init = init; this.map = new Map(Object.entries(init || {})); }
    get(name) { return this.map.get(name) ?? null; }
  }
  class AmbientResponse {
    constructor(body) { this.body = body; }
  }
  const virtualWindow = { window: null, self: null, globalThis: null };
  virtualWindow.window = virtualWindow;
  virtualWindow.self = virtualWindow;
  virtualWindow.globalThis = virtualWindow;
  evaluateGameScript(
    [
      'const req = new Request("assets/models/x.glb?v=9", { method: "POST" });',
      'const h = new Headers({ accept: "model/gltf-binary" });',
      'const res = new Response("body");',
      'globalThis.__probe = {',
      '  url: req.url,',
      '  method: req.url === "http://127.0.0.1:9/game/brick-breaker/assets/models/x.glb?v=9" ? "ok" : "bad",',
      '  headers: h.get("accept"),',
      '  resBody: res.body,',
      '  requestName: Request.name,',
      '  headersName: typeof Headers,',
      '  responseName: typeof Response,',
      '};',
    ].join('\n'),
    virtualWindow,
    {},
    { ambient: { Request: AmbientRequest, Headers: AmbientHeaders, Response: AmbientResponse }, baseUrl: BASE },
  );
  assert.deepEqual(virtualWindow.__probe, {
    url: 'http://127.0.0.1:9/game/brick-breaker/assets/models/x.glb?v=9',
    method: 'ok',
    headers: 'model/gltf-binary',
    resBody: 'body',
    requestName: 'Request',
    headersName: 'function',
    responseName: 'function',
  });
});

test('browser-boot: Three FileLoader-style new Request(relative) + fetch(req) stays under /game/<id>/', () => {
  const fetched = [];
  class AmbientRequest {
    constructor(input, init) {
      this.url = String(input);
      this.init = init || null;
      this.method = init && init.method ? init.method : 'GET';
    }
  }
  class AmbientHeaders {
    constructor(init) { this.init = init; }
  }
  const ambient = {
    Request: AmbientRequest,
    Headers: AmbientHeaders,
    fetch: (url, init) => {
      fetched.push({
        url: typeof url === 'string' ? url : url.url,
        isRequestObject: typeof url === 'object' && url !== null,
        init: init || null,
      });
      return Promise.resolve(fakeResponse('ok'));
    },
  };
  const virtualWindow = { window: null, self: null, globalThis: null };
  virtualWindow.window = virtualWindow;
  virtualWindow.self = virtualWindow;
  virtualWindow.globalThis = virtualWindow;
  evaluateGameScript(
    [
      'const req = new Request("assets/models/generated/char_swat.glb?v=9", { headers: new Headers({ x: "1" }) });',
      'fetch(req);',
      'fetch("assets/data/upgrades.json?v=2");',
    ].join('\n'),
    virtualWindow,
    {},
    { ambient, baseUrl: BASE },
  );
  assert.equal(fetched.length, 2);
  assert.equal(fetched[0].url, 'http://127.0.0.1:9/game/brick-breaker/assets/models/generated/char_swat.glb?v=9');
  assert.equal(fetched[0].isRequestObject, true, 'Request input is forwarded as the Request object');
  assert.equal(fetched[1].url, 'http://127.0.0.1:9/game/brick-breaker/assets/data/upgrades.json?v=2');
  assert.equal(fetched[1].isRequestObject, false, 'string URL inputs still resolve to absolute strings');

  // Without an ambient Request constructor the shadow resolves to undefined.
  const bareWindow = { window: null, self: null, globalThis: null };
  bareWindow.window = bareWindow;
  bareWindow.self = bareWindow;
  bareWindow.globalThis = bareWindow;
  evaluateGameScript('globalThis.__hasRequest = typeof Request;', bareWindow, {}, { ambient: {}, baseUrl: BASE });
  assert.equal(bareWindow.__hasRequest, 'undefined');

  // A Request supplied by the virtual window wins over the ambient wrapper.
  const virtualCtorWindow = { window: null, self: null, globalThis: null, Request: class VirtualRequest {} };
  virtualCtorWindow.window = virtualCtorWindow;
  virtualCtorWindow.self = virtualCtorWindow;
  virtualCtorWindow.globalThis = virtualCtorWindow;
  evaluateGameScript('globalThis.__isVirtual = Request.name === "VirtualRequest";', virtualCtorWindow, {}, { ambient, baseUrl: BASE });
  assert.equal(virtualCtorWindow.__isVirtual, true);
});

function startCaptureServer() {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        custom: req.headers['x-custom'] ?? null,
        rel: req.headers['x-rel'] ?? null,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.setHeader('content-type', 'text/plain');
      res.end('captured');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        received,
        baseUrl: `http://127.0.0.1:${port}/game/boxhead/`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test('browser-boot: createBaseResolvingFetch keeps Request method, headers, body, credentials and init', async () => {
  const srv = await startCaptureServer();
  try {
    const baseFetch = createBaseResolvingFetch(fetch, srv.baseUrl, Request);
    const BReq = createBaseResolvingRequest(Request, srv.baseUrl);
    const req = new BReq('api/save?x=1', {
      method: 'POST',
      headers: new Headers({ 'x-custom': 'yes' }),
      body: 'hello-body',
      credentials: 'include',
    });
    const res = await baseFetch(req);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'captured');
    assert.deepEqual(srv.received, [{
      method: 'POST',
      url: '/game/boxhead/api/save?x=1',
      custom: 'yes',
      rel: null,
      body: 'hello-body',
    }]);

    const captured = [];
    const captureFetch = (url, init) => {
      captured.push({ url, init });
      return Promise.resolve(fakeResponse('ok'));
    };
    const capturing = createBaseResolvingFetch(captureFetch, srv.baseUrl, Request);
    const absolute = new BReq('api/save?x=1', {
      method: 'POST',
      headers: new Headers({ 'x-custom': 'yes' }),
      body: 'hello-body',
      credentials: 'include',
    });
    const controller = new AbortController();
    await capturing(absolute, { signal: controller.signal });
    assert.equal(captured.length, 1);
    assert.equal(captured[0].url, absolute, 'already-resolved Request reaches fetch unchanged');
    assert.equal(captured[0].url.method, 'POST');
    assert.equal(captured[0].url.headers.get('x-custom'), 'yes');
    assert.equal(captured[0].url.credentials, 'include');
    assert.equal(await captured[0].url.clone().text(), 'hello-body');
    assert.equal(captured[0].init.signal, controller.signal);

    await capturing({ url: 'api/rel?y=2', method: 'POST', headers: { 'x-rel': '1' }, body: 'rel-body', credentials: 'include' });
    assert.equal(captured[1].url.url, `${srv.baseUrl}api/rel?y=2`, 'relative Request-like input is rebased with RequestCtor');
    assert.equal(captured[1].url.method, 'POST');
    assert.equal(captured[1].url.headers.get('x-rel'), '1');
    assert.equal(captured[1].url.credentials, 'include');
    assert.equal(await captured[1].url.clone().text(), 'rel-body');

    const plain = { url: 'api/raw?z=3', method: 'PATCH' };
    const plainCaptured = [];
    const plainWrapped = createBaseResolvingFetch((url, init) => {
      plainCaptured.push({ url, init });
      return Promise.resolve(fakeResponse('ok'));
    }, srv.baseUrl);
    await plainWrapped(plain);
    assert.equal(plainCaptured[0].url, plain, 'without RequestCtor the request-like input survives unchanged');
    assert.equal(plainCaptured[0].url.method, 'PATCH');
  } finally {
    await srv.close();
  }
});

test('browser-boot: evaluateGameScript fetch(new Request(...)) preserves method, headers, body and credentials', async () => {
  const srv = await startCaptureServer();
  try {
    const ambient = { Request, Headers, Response, fetch };
    const virtualWindow = { window: null, self: null, globalThis: null };
    virtualWindow.window = virtualWindow;
    virtualWindow.self = virtualWindow;
    virtualWindow.globalThis = virtualWindow;
    evaluateGameScript(
      [
        'const headers = new Headers({ "x-custom": "yes" });',
        'const req = new Request("api/save?x=1", { method: "POST", headers, body: "hello-body", credentials: "include" });',
        'globalThis.__sentRequest = req;',
        'globalThis.__pendingFetch = fetch(req);',
      ].join('\n'),
      virtualWindow,
      {},
      { ambient, baseUrl: srv.baseUrl },
    );
    const res = await virtualWindow.__pendingFetch;
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'captured');
    assert.equal(virtualWindow.__sentRequest.url, `${srv.baseUrl}api/save?x=1`);
    assert.equal(virtualWindow.__sentRequest.method, 'POST');
    assert.equal(virtualWindow.__sentRequest.headers.get('x-custom'), 'yes');
    assert.equal(virtualWindow.__sentRequest.credentials, 'include');
    assert.deepEqual(srv.received, [{
      method: 'POST',
      url: '/game/boxhead/api/save?x=1',
      custom: 'yes',
      rel: null,
      body: 'hello-body',
    }]);
  } finally {
    await srv.close();
  }
});

test('browser-boot: loadSystemFontFaces loads manifest descriptors and dedupes shared font files', async () => {
  const { fetch, calls } = makeFontsFetch();
  const result = await loadSystemFontFaces({ env: { fetch }, baseUrl: BASE, manifestUrl: '/fonts/manifest' });
  assert.equal(result.enabled, true);
  assert.equal(result.manifestUrl, 'http://127.0.0.1:9/fonts/manifest');
  assert.equal(result.files, 2);
  assert.equal(result.faces.length, 3);
  assert.deepEqual(result.faces.map((f) => [f.family, f.weight, f.style, f.faceIndex]), [
    ['Microsoft YaHei', 400, 'normal', 0],
    ['Microsoft YaHei UI', 400, 'normal', 1],
    ['Segoe UI', 400, 'normal', 0],
  ]);
  assert.equal(result.faces[0].bytes, result.faces[1].bytes, 'shared msyh.ttc bytes fetched once and shared');
  assert.equal(result.faces[0].bytes.byteLength, 8);
  assert.equal(result.faces[2].bytes.byteLength, 4);
  assert.equal(calls.filter((u) => u.endsWith('/fonts/msyh.ttc')).length, 1, 'font file requested once');
  assert.equal(calls.filter((u) => u === 'http://127.0.0.1:9/fonts/manifest').length, 1);
});

test('browser-boot: loadSystemFontFaces fails open on missing manifest, network errors, malformed JSON and failed files', async () => {
  const missing = await loadSystemFontFaces({ env: { fetch: () => Promise.resolve(fakeResponse('nope', 404)) }, baseUrl: BASE });
  assert.deepEqual({ enabled: missing.enabled, faces: missing.faces }, { enabled: false, faces: [] });

  const throwing = await loadSystemFontFaces({ env: { fetch: () => Promise.reject(new Error('offline')) }, baseUrl: BASE });
  assert.deepEqual({ enabled: throwing.enabled, faces: throwing.faces }, { enabled: false, faces: [] });

  const malformed = await loadSystemFontFaces({ env: { fetch: () => Promise.resolve(fakeResponse('{bad json')) }, baseUrl: BASE });
  assert.deepEqual({ enabled: malformed.enabled, faces: malformed.faces }, { enabled: false, faces: [] });

  const partialFetch = (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/fonts/manifest') {
      return Promise.resolve(fakeResponse(JSON.stringify({
        fonts: [
          { family: '', url: '/fonts/bad.ttf' },
          { family: 'GoodOne', url: '/fonts/good.ttf', weight: 700, style: 'italic', faceIndex: 0 },
          { family: 'MissingFile', url: '/fonts/missing.ttf' },
          { family: 'BadWeight', url: '/fonts/good.ttf', weight: 'heavy' },
        ],
      })));
    }
    if (pathname === '/fonts/good.ttf') return Promise.resolve(fakeResponse(new Uint8Array([1, 2, 3])));
    return Promise.resolve(fakeResponse('missing', 404));
  };
  const partial = await loadSystemFontFaces({ env: { fetch: partialFetch }, baseUrl: BASE });
  assert.equal(partial.enabled, true);
  assert.deepEqual(partial.faces.map((f) => [f.family, f.weight, f.style]), [['GoodOne', 700, 'italic'], ['BadWeight', 400, 'normal']]);
  assert.equal(partial.skipped.length, 2);
  assert.equal(partial.skipped.some((s) => s.reason === 'invalid-entry'), true);
  assert.equal(partial.skipped.some((s) => s.reason === 'fetch-failed'), true);

  const noFetch = await loadSystemFontFaces({ env: {}, baseUrl: BASE });
  assert.equal(noFetch.faces.length, 0);
});

test('browser-boot: createResilientFontLoader skips TTC without touching FontFace, registers TTF, never rejects', async () => {
  const faces = [];
  const added = [];
  const env = {
    FontFace: class FakeFontFace {
      constructor(family, source) {
        this.family = family;
        this.source = source;
        faces.push(this);
        if (env.__failLoad) this.load = () => Promise.reject(new Error('decode failed'));
      }
      load() { return Promise.resolve(this); }
    },
    realDocument: { fonts: { add: (face) => added.push(face) } },
  };
  const loadFont = createResilientFontLoader(env);
  const ttc = new Uint8Array([0x74, 0x74, 0x63, 0x66, 9, 9]);
  const ttcResult = await loadFont('Microsoft YaHei UI', ttc);
  assert.equal(ttcResult.skipped, true);
  assert.equal(ttcResult.reason, 'font-collection');
  assert.equal(faces.length, 0, 'collection bytes never reach FontFace');

  const ttfResult = await loadFont('Segoe UI', new Uint8Array([0, 1, 0, 0, 7, 7]));
  assert.deepEqual(ttfResult, { family: 'Segoe UI' });
  assert.equal(faces.length, 1);
  assert.equal(faces[0].family, 'Segoe UI');
  assert.equal(added.length, 1);

  env.__failLoad = true;
  const failed = await loadFont('Segoe UI', new Uint8Array([0, 1, 0, 0, 8]));
  assert.equal(failed.skipped, true);
  assert.match(failed.reason, /decode failed/);

  assert.equal((await loadFont('', ttc)).reason, 'invalid-family');
  assert.equal((await loadFont('X', new Uint8Array(0))).reason, 'invalid-bytes');
  const noFontFaceLoad = createResilientFontLoader({});
  assert.equal((await noFontFaceLoad('X', new Uint8Array([0, 1, 0, 0]))).reason, 'fontface-unavailable');
});

test('browser-boot: bootSampleInPage loads system font faces and forwards fontFaces/loadFont to createAirGameBoot', async () => {
  const { fetch, calls } = makeFontsFetch();
  const { globals, drainRaf } = createFakePageGlobals({ fetch });
  const createBoot = createFakeBootFactory({ frames: 5 });
  const promise = bootSampleInPage({
    globals,
    baseUrl: BASE,
    createBoot,
    shaperWasmBytes: new Uint8Array([1]),
    fontsManifestUrl: '/fonts/manifest',
    minFrames: 3,
    timeoutMs: 5000,
  });
  const { sample } = await settleBoot(promise, drainRaf);
  assert.equal(sample.ready, true);
  assert.equal(calls.includes('http://127.0.0.1:9/fonts/manifest'), true);
  const options = createBoot.calls[0].options;
  assert.equal(Array.isArray(options.fontFaces), true);
  assert.deepEqual(options.fontFaces.map((f) => [f.family, f.faceIndex]), [
    ['Microsoft YaHei', 0],
    ['Microsoft YaHei UI', 1],
    ['Segoe UI', 0],
  ]);
  assert.equal(options.fontFaces[0].bytes instanceof Uint8Array, true);
  assert.equal(typeof options.loadFont, 'function');
  const loaded = await options.loadFont('Segoe UI', new Uint8Array([0, 1, 0, 0]));
  assert.equal(loaded.family, 'Segoe UI');
});

test('browser-boot: bootSampleInPage appends caller fontFaces, keeps caller loadFont, skips fonts without config', async () => {
  const { fetch } = makeFontsFetch();
  const callerFace = { family: 'Caller', bytes: new Uint8Array([9, 9]), weight: 400, style: 'normal', faceIndex: 0 };
  const callerLoadFont = async (family) => ({ family, caller: true });
  const first = createFakePageGlobals({ fetch });
  const firstBoot = createFakeBootFactory({ frames: 5 });
  const firstPromise = bootSampleInPage({
    globals: first.globals,
    baseUrl: BASE,
    createBoot: firstBoot,
    shaperWasmBytes: new Uint8Array([1]),
    fontsManifestUrl: '/fonts/manifest',
    bootOptions: { fontFaces: [callerFace], loadFont: callerLoadFont },
    minFrames: 3,
    timeoutMs: 5000,
  });
  await settleBoot(firstPromise, first.drainRaf);
  const merged = firstBoot.calls[0].options;
  assert.equal(merged.fontFaces.length, 4);
  assert.equal(merged.fontFaces[0], callerFace);
  assert.equal(merged.loadFont, callerLoadFont);

  const second = createFakePageGlobals({ fetch });
  const secondBoot = createFakeBootFactory({ frames: 5 });
  const secondPromise = bootSampleInPage({
    globals: second.globals,
    baseUrl: BASE,
    createBoot: secondBoot,
    shaperWasmBytes: new Uint8Array([1]),
    minFrames: 3,
    timeoutMs: 5000,
  });
  await settleBoot(secondPromise, second.drainRaf);
  assert.equal(secondBoot.calls[0].options.fontFaces, undefined, 'no manifest configured: no fontFaces injected');
  assert.equal(secondBoot.calls[0].options.loadFont, undefined);

  const third = createFakePageGlobals({ fetch });
  const thirdBoot = createFakeBootFactory({ frames: 5 });
  const callerBytes = new Uint8Array([0, 1, 0, 0]);
  const thirdPromise = bootSampleInPage({
    globals: third.globals,
    baseUrl: BASE,
    createBoot: thirdBoot,
    shaperWasmBytes: new Uint8Array([1]),
    fontsManifestUrl: '/fonts/manifest',
    bootOptions: { fontBytes: callerBytes, fontFamily: 'CallerSans' },
    minFrames: 3,
    timeoutMs: 5000,
  });
  await settleBoot(thirdPromise, third.drainRaf);
  assert.equal(thirdBoot.calls[0].options.fontFaces, undefined, 'caller fontBytes win over system font injection');
  assert.equal(thirdBoot.calls[0].options.loadFont, undefined);
});

test('browser-boot: manifest fetch failure does not fail the sample boot', async () => {
  const { globals, drainRaf } = createFakePageGlobals({
    fetch: (url) => {
      if (String(url).includes('/fonts/')) return Promise.reject(new Error('fonts offline'));
      return Promise.resolve(fakeResponse('', 404));
    },
  });
  const createBoot = createFakeBootFactory({ frames: 5 });
  const promise = bootSampleInPage({
    globals,
    baseUrl: BASE,
    createBoot,
    shaperWasmBytes: new Uint8Array([1]),
    fonts: true,
    minFrames: 3,
    timeoutMs: 5000,
  });
  const { sample } = await settleBoot(promise, drainRaf);
  assert.equal(sample.ready, true);
  assert.equal(createBoot.calls[0].options.fontFaces, undefined);
});

test('runner-page: fontsManifestUrl propagates into the config JSON and ?fonts=0 disables it', () => {
  const cfg = resolveRunnerConfig({
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:4321',
    query: {},
    fontsManifestUrl: '/fonts/manifest',
  });
  assert.equal(cfg.fontsManifestUrl, '/fonts/manifest');
  const html = renderRunnerPage({
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:4321',
    query: {},
    fontsManifestUrl: '/fonts/manifest',
  });
  assert.ok(html.includes('"fontsManifestUrl":"/fonts/manifest"'));

  const disabled = resolveRunnerConfig({
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:4321',
    query: { fonts: '0' },
    fontsManifestUrl: '/fonts/manifest',
  });
  assert.equal(disabled.fontsManifestUrl, null);
  const disabledHtml = renderRunnerPage({
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:4321',
    query: { fonts: 'off' },
    fontsManifestUrl: '/fonts/manifest',
  });
  assert.equal(disabledHtml.includes('fontsManifestUrl'), false);
  const defaultHtml = renderRunnerPage({ gameId: 'brick-breaker', baseUrl: 'http://127.0.0.1:4321', query: {} });
  assert.equal(defaultHtml.includes('fontsManifestUrl'), false);
});

function makeTempGameDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-sample-m558-game-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><body><canvas id="game-canvas"></canvas></body></html>');
  return dir;
}

test('serve-sample: /fonts route is disabled by default and the runner page omits fontsManifestUrl', async () => {
  const gameDir = makeTempGameDir();
  const srv = await startSampleServer({ gameDir, gameId: 'brick-breaker', port: 0, host: '127.0.0.1' });
  try {
    const manifestRes = await fetch(`${srv.url}${FONTS_MANIFEST_PATH}`);
    assert.equal(manifestRes.status, 404);
    const fontRes = await fetch(`${srv.url}/fonts/segoeui.ttf`);
    assert.equal(fontRes.status, 404);
    const runnerRes = await fetch(`${srv.url}/runner`);
    assert.equal(runnerRes.status, 200);
    const html = await runnerRes.text();
    assert.equal(html.includes('fontsManifestUrl'), false);
  } finally {
    await srv.close();
    fs.rmSync(gameDir, { recursive: true, force: true });
  }
});

test('serve-sample: opt-in system font manifest and file route serve configured files read-only', async () => {
  const gameDir = makeTempGameDir();
  const fontsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-sample-m558-fonts-'));
  const ttcBytes = Uint8Array.from([0x74, 0x74, 0x63, 0x66, 10, 20, 30]);
  const ttfBytes = Uint8Array.from([0, 1, 0, 0, 40, 50]);
  fs.writeFileSync(path.join(fontsDir, 'msyh.ttc'), ttcBytes);
  fs.writeFileSync(path.join(fontsDir, 'segoeui.ttf'), ttfBytes);
  fs.writeFileSync(path.join(fontsDir, 'unlisted.ttf'), Uint8Array.from([1, 2, 3]));
  const descriptors = [
    { family: 'Microsoft YaHei', file: 'msyh.ttc', weight: 400, style: 'normal', faceIndex: 0 },
    { family: 'Segoe UI', file: 'segoeui.ttf', weight: 700, style: 'normal', faceIndex: 0 },
    { family: 'Missing Family', file: 'missing.ttf', weight: 400 },
  ];
  const srv = await startSampleServer({
    gameDir,
    gameId: 'brick-breaker',
    port: 0,
    host: '127.0.0.1',
    systemFonts: true,
    fontsDir,
    systemFontDescriptors: descriptors,
  });
  try {
    const manifestRes = await fetch(`${srv.url}${FONTS_MANIFEST_PATH}`);
    assert.equal(manifestRes.status, 200);
    assert.equal(manifestRes.headers.get('cache-control'), 'no-store');
    const manifest = await manifestRes.json();
    assert.equal(manifest.schema, SYSTEM_FONTS_SCHEMA);
    assert.equal(manifest.enabled, true);
    assert.deepEqual(manifest.fonts.map((f) => [f.family, f.url, f.weight, f.faceIndex]), [
      ['Microsoft YaHei', '/fonts/msyh.ttc', 400, 0],
      ['Segoe UI', '/fonts/segoeui.ttf', 700, 0],
    ]);
    assert.equal(JSON.stringify(manifest).includes(fontsDir), false, 'manifest never leaks the absolute fonts dir');
    assert.equal(JSON.stringify(manifest).includes('missing.ttf'), false);

    const ttfRes = await fetch(`${srv.url}/fonts/segoeui.ttf`);
    assert.equal(ttfRes.status, 200);
    assert.equal(ttfRes.headers.get('content-type'), 'font/ttf');
    assert.deepEqual(new Uint8Array(await ttfRes.arrayBuffer()), ttfBytes);

    const ttcRes = await fetch(`${srv.url}/fonts/msyh.ttc`);
    assert.equal(ttcRes.status, 200);
    assert.equal(ttcRes.headers.get('content-type'), 'font/collection');
    assert.deepEqual(new Uint8Array(await ttcRes.arrayBuffer()), ttcBytes);

    const headRes = await fetch(`${srv.url}${FONTS_MANIFEST_PATH}`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-type'), 'application/json; charset=utf-8');

    const unlisted = await fetch(`${srv.url}/fonts/unlisted.ttf`);
    assert.equal(unlisted.status, 404);
    assert.equal((await fetch(`${srv.url}/fonts/unknown.ttf`)).status, 404);
    const traversal = await fetch(`${srv.url}/fonts/..%2Fsecret.txt`);
    assert.equal(traversal.status >= 400, true);
    assert.equal((await fetch(`${srv.url}/fonts/`)).status, 404);
    assert.equal((await fetch(`${srv.url}/fonts/nested/file.ttf`)).status, 404);

    const runnerRes = await fetch(`${srv.url}/runner`);
    const html = await runnerRes.text();
    assert.ok(html.includes('"fontsManifestUrl":"/fonts/manifest"'));
    const noFontsRes = await fetch(`${srv.url}/runner?fonts=0`);
    const noFontsHtml = await noFontsRes.text();
    assert.equal(noFontsHtml.includes('fontsManifestUrl'), false);
  } finally {
    await srv.close();
    fs.rmSync(gameDir, { recursive: true, force: true });
    fs.rmSync(fontsDir, { recursive: true, force: true });
  }
});

test('serve-sample: resolveSystemFontsConfig filters missing/traversal descriptors and honors disable', () => {
  const fontsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-sample-m558-cfg-'));
  try {
    fs.writeFileSync(path.join(fontsDir, 'ok.ttf'), Uint8Array.from([1, 2, 3]));
    const disabled = resolveSystemFontsConfig({ fontsDir, systemFontDescriptors: [{ family: 'Ok', file: 'ok.ttf' }] });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.entries.length, 0);
    const enabled = resolveSystemFontsConfig({
      systemFonts: true,
      fontsDir,
      systemFontDescriptors: [
        { family: 'Ok', file: 'ok.ttf', weight: 700, faceIndex: 0 },
        { family: 'Missing', file: 'nope.ttf' },
        { family: 'Escape', file: '../evil.ttf' },
        { family: 'NoFamily', file: 'ok.ttf' },
        { family: '', file: 'ok.ttf' },
      ],
    });
    assert.equal(enabled.enabled, true);
    assert.deepEqual(enabled.entries.map((e) => [e.family, e.url, e.weight, e.faceIndex]), [['Ok', '/fonts/ok.ttf', 700, 0], ['NoFamily', '/fonts/ok.ttf', 400, 0]]);
    assert.equal(enabled.files.size, 1);
    assert.equal(enabled.manifest.fonts.length, 2);
  } finally {
    fs.rmSync(fontsDir, { recursive: true, force: true });
  }
  const noDir = resolveSystemFontsConfig({ systemFonts: true, fontsDir: path.join(os.tmpdir(), 'air-sample-m558-missing-dir') });
  assert.equal(noDir.enabled, true);
  assert.deepEqual(noDir.entries, []);
  assert.equal(noDir.manifest.fonts.length, 0);
});

test('run-sample: parseSampleArgs accepts --system-fonts/--fonts-dir and runSample forwards them to the server', async () => {
  assert.ok(formatSampleHelp().includes('--system-fonts'));
  assert.ok(formatSampleHelp().includes('--fonts-dir'));
  const opts = parseSampleArgs(['--game', 'boxhead', '--system-fonts', '--fonts-dir', 'C:/Windows/Fonts']);
  assert.equal(opts.systemFonts, true);
  assert.equal(opts.fontsDir, 'C:/Windows/Fonts');
  const defaultOpts = parseSampleArgs(['--game', 'boxhead']);
  assert.equal(defaultOpts.systemFonts, undefined);
  assert.equal(defaultOpts.fontsDir, undefined);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-sample-m558-run-'));
  try {
    let serverOptions = null;
    const reportPath = path.join(tmpDir, 'out', 'report.json');
    const result = await runSample({
      gameId: 'brick-breaker',
      reportPath,
      ignoreBrowserLocks: true,
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
      systemFonts: true,
      fontsDir: '/fake/fonts',
    }, {
      startServerFn: async (options) => {
        serverOptions = options;
        return createFakeSampleServer({});
      },
      acquireBrowserSlot: async () => createFakeSlot(),
      captureFn: async () => ({
        chromePath: 'C:/fake/chrome.exe',
        chromeVersion: 'Chrome/159.0',
        sample: {
          ready: true,
          error: null,
          diagnostics: {
            version: 'air-web-boot/1',
            state: 'ready',
            mode: 'canvas2d',
            baseUrl: 'http://127.0.0.1:0/game/brick-breaker/',
            viewport: { width: 1000, height: 900, dpr: 1 },
            frames: { renderCalls: 5, renderedFrames: 5, uploadedFrames: 5, presentedFrames: 5 },
            scripts: { executed: 1, failed: 0, skipped: 0, stopped: false, entries: [] },
            errors: [],
          },
          zeroDom: { pass: true, canvasCount: 1, visibleCanvasCount: 1, visibleNonCanvasCount: 0, visibleNonCanvas: [], canvasId: 'air-canvas', canvasVisible: true },
          frameCount: 5,
          mode: 'canvas2d',
          runtimeErrors: [],
          runtimeErrorCount: 0,
          webhostErrorCount: 0,
        },
        probe: makePassingProbe(),
        screenshotBytes: makePassingScreenshotBytes(),
        consoleMessages: [],
        pageErrors: [],
        timedOut: false,
      }),
    });
    assert.equal(serverOptions.systemFonts, true);
    assert.equal(serverOptions.fontsDir, '/fake/fonts');
    assert.equal(result.report.pass, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
