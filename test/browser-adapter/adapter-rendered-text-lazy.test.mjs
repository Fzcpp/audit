// M863: bootAirAdapter's `renderedText` is a lazy own getter computed from the
// latest published diagnostics snapshot on external read (no per-frame
// extractRenderedText in hostHooks.onSnapshot), and extractRenderedText keeps
// producing identical items without trim()/array-allocation hot-path costs.
//
// Pure Node: the stub boot copy below injects a controlled snapshot publish;
// no browser or Chrome is launched.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  bootAirAdapter,
  createAdapterState,
  extractRenderedText,
} from '../../tools/browser-adapter/runtime/air-adapter.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const SOURCE_PATH = path.resolve(TEST_DIR, '../../tools/browser-adapter/runtime/air-adapter.mjs');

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
          width: 0,
          height: 0,
          getContext: (kind) => (kind === 'webgl2' ? gl : null),
          addEventListener() {},
          removeEventListener() {},
          getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
        };
      }
      if (tag === 'div') return el;
      return { tagName: String(tag).toUpperCase(), addEventListener() {}, removeEventListener() {} };
    },
    getElementById(id) { return id === 'air-adapter-error' && appended.includes(el) ? el : null; },
  };
  return { doc, el, appended };
}

function makeStubAdapterWin(doc, fetchImpl) {
  const win = {
    location: { href: 'https://example.github.io/lowpoly-game/audit/fake-game/index.html' },
    document: doc,
    performance: { now: () => 0 },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    fetch: fetchImpl,
  };
  win.window = win;
  return win;
}

function makeCoreWasmResponse() {
  const buf = readFileSync(path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm'));
  return { ok: true, status: 200, async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); } };
}

function makeStubAdapterBootWithPublishControl(t) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'audit-air-adapter-lazy-'));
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
      '  const host = input.host;',
      '  const boot = {',
      '    init: async () => {},',
      '    start: async () => {},',
      '    lastFrame: { rendered: true },',
      '    errors: [],',
      '    runtimeHandle: { diagnostics: () => ({ renderedRuns: [] }) },',
      '  };',
      '  boot.__publish = (snapshot) => host.publishDiagnostics(snapshot);',
      '  return boot;',
      '}',
      '',
    ].join('\n'),
  );
  let src = readFileSync(SOURCE_PATH, 'utf8');
  const rewrites = [
    ["from '../../../src/air-web-boot/boot.mjs'", `from '${fileUrl(stubPath)}'`],
    ["from '../../../src/air-web-boot/resources.mjs'", `from '${fileUrl(stubPath)}'`],
    [
      "from '../../../src/air-kernel-core/core-loader.mjs'",
      `from '${fileUrl(path.join(AUDIT_ROOT, 'src', 'air-kernel-core', 'core-loader.mjs'))}'`,
    ],
    [
      "from '../../../src/air-platform/browser-host.mjs'",
      `from '${fileUrl(path.join(AUDIT_ROOT, 'src', 'air-platform', 'browser-host.mjs'))}'`,
    ],
    [
      "from '../../air-sample-runner/browser-boot.mjs'",
      `from '${fileUrl(path.join(AUDIT_ROOT, 'tools', 'air-sample-runner', 'browser-boot.mjs'))}'`,
    ],
  ];
  for (const [from, to] of rewrites) {
    assert.equal(src.includes(from), true, `air-adapter 导入行已变更，测试替身需同步：${from}`);
    src = src.split(from).join(to);
  }
  const copyPath = path.join(tmp, 'air-adapter-copy.mjs');
  writeFileSync(copyPath, src);
  return { copyPath, stubUrl: fileUrl(stubPath) };
}

function makeFetchImpl() {
  return async (url) => {
    const href = String(url);
    if (href.endsWith('/audit_core.wasm')) return makeCoreWasmResponse();
    if (href.endsWith('/fake-game/game/index.html')) {
      return { ok: true, status: 200, async text() { return '<!doctype html><html><body><div>x</div></body></html>'; } };
    }
    if (href.endsWith('/fake-game/font.faf1')) {
      return { ok: true, status: 200, async arrayBuffer() { return new Uint8Array([1, 2, 3, 4]).buffer; } };
    }
    return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); }, async text() { return ''; } };
  };
}

function makeBootConfig() {
  return {
    gameId: 'fake-game',
    entry: 'index.html',
    engineBase: '../__engine/',
    gameBase: './game/',
    prebake: { rules: 'rules.apr1', keyframes: 'keyframes.json', fontAsset: { file: 'font.faf1', family: 'FakeSans' } },
  };
}

function makeSnapshot(text, frameCount) {
  const stored = [
    { kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0 },
    { kind: 'text', rect: [4, 5, 80, 16], text, instanceIndex: 1 },
  ];
  const state = { reads: 0 };
  return {
    stored,
    state,
    snapshot: {
      engine: 'air-native',
      ready: true,
      frameCount,
      renderedRuns: undefined,
      get renderedRuns() {
        state.reads += 1;
        return stored;
      },
    },
  };
}

test('extractRenderedText: skips non-text/blank/bad-rect runs and counts no trim/allocation side channels', () => {
  let trimCalls = 0;
  const probeText = (value) => ({
    trim() { trimCalls += 1; return value; },
  });
  const snapshot = {
    renderedRuns: [
      { kind: 'box', rect: [0, 0, 1, 1], instanceIndex: 0 },
      { kind: 'text', rect: [1, 2, 3, 4], text: '  HUD  ', instanceIndex: 1 },
      { kind: 'text', rect: [1, 2, 3, 4], text: '   \t\n', instanceIndex: 2 },
      { kind: 'text', rect: [1, 2, 3, 4], text: '', instanceIndex: 3 },
      { kind: 'text', rect: [1, 2, 3], text: 'bad-rect', instanceIndex: 4 },
      { kind: 'text', rect: [1, 2, Number.NaN, 4], text: 'nan', instanceIndex: 5 },
      { kind: 'text', rect: [1, 2, Infinity, 4], text: 'inf', instanceIndex: 6 },
      { kind: 'text', rect: [5, 6, 7, 8], text: '\u00a0\u3000', instanceIndex: 7 },
      { kind: 'text', rect: ['10', '20', '30', '40'], text: 'numeric strings', instanceIndex: 8 },
      { kind: 'text', rect: [9, 10, 11, 12], text: 'Best', instanceIndex: 9 },
      { kind: 'image', rect: [0, 0, 1, 1], instanceIndex: 10 },
    ],
  };
  assert.deepEqual(extractRenderedText(snapshot), [
    { text: '  HUD  ', rect: [1, 2, 3, 4], source: 'webgl' },
    { text: 'numeric strings', rect: [10, 20, 30, 40], source: 'webgl' },
    { text: 'Best', rect: [9, 10, 11, 12], source: 'webgl' },
  ]);
  assert.equal(trimCalls, 0, 'extractRenderedText must not call trim()');

  // Non-string text is rejected without touching it; a trim-less object never reaches trim.
  assert.deepEqual(extractRenderedText({ renderedRuns: [{ kind: 'text', rect: [0, 0, 1, 1], text: probeText('x') }] }), []);

  // Inputs without runs / non-array runs / null snapshot keep returning [].
  assert.deepEqual(extractRenderedText(null), []);
  assert.deepEqual(extractRenderedText(undefined), []);
  assert.deepEqual(extractRenderedText({}), []);
  assert.deepEqual(extractRenderedText({ renderedRuns: null }), []);

  // Each extracted item is a fresh object/array and the run rect is not aliased.
  const source = { kind: 'text', rect: [1, 2, 3, 4], text: 'A' };
  const once = extractRenderedText({ renderedRuns: [source] });
  const twice = extractRenderedText({ renderedRuns: [source] });
  assert.deepEqual(once, twice);
  assert.notEqual(once[0], twice[0]);
  assert.notEqual(once[0].rect, source.rect);
  once[0].rect[0] = 99;
  assert.deepEqual(source.rect, [1, 2, 3, 4]);
});

test('createAdapterState stays a plain data object; bootAirAdapter keeps key order and lazy renderedText getter', async (t) => {
  const state = createAdapterState();
  assert.equal(Object.keys(state).join(','), 'schema,kind,ready,renderedText,error');
  assert.equal(Object.getOwnPropertyDescriptor(state, 'renderedText').get, undefined, 'createAdapterState keeps a plain data property');
  assert.notEqual(createAdapterState().renderedText, state.renderedText);

  const { copyPath, stubUrl } = makeStubAdapterBootWithPublishControl(t);
  const adapterMod = await import(pathToFileURL(copyPath).href);
  const bootMod = await import(stubUrl);
  const { doc } = makeStubAdapterDoc();
  const win = makeStubAdapterWin(doc, makeFetchImpl());
  const adapter = await adapterMod.bootAirAdapter(makeBootConfig(), { window: win, document: doc });
  assert.equal(adapter.error, null, `stub boot should not fail: ${JSON.stringify(adapter.error)}`);
  assert.equal(adapter.ready, true);
  assert.equal(Object.keys(adapter).join(','), 'schema,kind,ready,renderedText,error', 'lazy getter keeps the published key order');
  const desc = Object.getOwnPropertyDescriptor(adapter, 'renderedText');
  assert.ok(desc, 'renderedText is an own property');
  assert.equal(desc.enumerable, true);
  assert.equal(desc.configurable, true);
  assert.equal(typeof desc.get, 'function');
  assert.equal('value' in desc, false, 'renderedText is replaced by an accessor');
  assert.deepEqual(adapter.renderedText, [], 'no snapshot published yet -> empty list');
  assert.equal(win.__auditAdapter, adapter);

  let current = makeSnapshot('HUD 1', 1);
  bootMod.__bootCalls[0].host.publishDiagnostics(current.snapshot);
  assert.equal(current.state.reads, 0, 'publishing a snapshot must not read renderedRuns in the adapter hook');
  assert.deepEqual(adapter.renderedText, [{ text: 'HUD 1', rect: [4, 5, 80, 16], source: 'webgl' }]);
  assert.equal(current.state.reads, 1, 'external read computes from the latest snapshot once');

  const first = adapter.renderedText;
  const second = adapter.renderedText;
  assert.deepEqual(first, second);
  assert.notEqual(first, second, 'each external read returns a fresh array');
  first[0].rect[0] = -1;
  first.push({ text: 'poison', rect: [0, 0, 0, 0], source: 'webgl' });
  assert.deepEqual(adapter.renderedText, [{ text: 'HUD 1', rect: [4, 5, 80, 16], source: 'webgl' }], 'mutating one read never leaks into the next');

  current = makeSnapshot('HUD 2', 2);
  bootMod.__bootCalls[0].host.publishDiagnostics(current.snapshot);
  assert.equal(current.state.reads, 0);
  assert.deepEqual(adapter.renderedText, [{ text: 'HUD 2', rect: [4, 5, 80, 16], source: 'webgl' }], 'latest snapshot wins on next read');
  assert.equal(adapter.ready, true);
});

test('failed bootAirAdapter still exposes renderedText as an accessor returning []', async () => {
  const { doc } = makeStubAdapterDoc();
  const win = makeStubAdapterWin(doc, async () => ({ ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); }, async text() { return ''; } }));
  const adapter = await bootAirAdapter(makeBootConfig(), { window: win, document: doc });
  assert.equal(adapter.ready, false);
  assert.ok(adapter.error && adapter.error.name === 'AirAdapterError');
  const desc = Object.getOwnPropertyDescriptor(adapter, 'renderedText');
  assert.equal(typeof desc.get, 'function');
  assert.deepEqual(adapter.renderedText, []);
  assert.equal(Object.keys(adapter).join(','), 'schema,kind,ready,renderedText,error');
});
