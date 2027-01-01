import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
} from './helpers.mjs';

const DIST_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const distV5Exports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(DIST_V5_URL)))),
  {},
).exports;
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(
  createValueCoreAdapter({ exports: distV5Exports, memory: distV5Exports.memory }),
);
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const here = dirname(fileURLToPath(import.meta.url));
const auditRoot = join(here, '..', '..');
const backendSrcPath = join(auditRoot, 'src', 'air-canvas-host', 'canvas-backend.mjs');
const scannerPath = join(auditRoot, 'tools', 'wx-ir-audit', 'check-wx-sources.mjs');

test('canvas-backend.mjs is scan-safe: zero wx-ir-audit violations and no bare Function identifier', async () => {
  const raw = readFileSync(backendSrcPath, 'utf8');
  assert.equal(raw.includes('\r'), false, 'canvas-backend.mjs uses LF line endings');
  assert.equal(/\bFunction\b/.test(raw), false, 'canvas-backend.mjs must not reference bare Function identifier');
  assert.equal(raw.includes('INTRINSIC_FUNCTION_TO_STRING'), true);

  if (existsSync(scannerPath)) {
    const { scanSourceText } = await import(pathToFileURL(scannerPath).href);
    const srcDir = join(auditRoot, 'src', 'air-canvas-host');
    for (const name of readdirSync(srcDir).filter((n) => n.endsWith('.mjs'))) {
      const text = readFileSync(join(srcDir, name), 'utf8');
      const violations = scanSourceText(text, `src/air-canvas-host/${name}`);
      assert.deepEqual(violations, [], `${name}: expected 0 scan violations, got ${JSON.stringify(violations)}`);
    }
  }
});

test('JS getContext + getAttribute/setAttribute virtual wrapper without _attrs resolves to host canvas in drawImage', () => {
  const factory = createFakeHostCanvasFactory({ canvasOptions: { strictImageSource: true } });
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const target = {
    tagName: 'DIV',
    width: 300,
    height: 150,
    getAttribute() { return null; },
    setAttribute() {},
    getContext(kind) { return backend.getContext(target, kind); },
  };
  const vCanvas = {
    width: 64,
    height: 32,
    getAttribute(name) { return name === 'width' ? '64' : (name === 'height' ? '32' : null); },
    setAttribute() {},
    getContext(kind) { return backend.getContext(vCanvas, kind); },
    toDataURL() { return backend.toDataURL(vCanvas); },
  };

  const tctx = backend.getContext(target, '2d');
  backend.getContext(vCanvas, '2d').fillRect(0, 0, 10, 10);
  tctx.drawImage(vCanvas, 3, 4);

  const targetHost = factory.created[0];
  const sourceHost = factory.created[1];
  assert.equal(backend.getHostCanvas(vCanvas), sourceHost);
  assert.notEqual(sourceHost, targetHost);
  const hostOps = targetHost.contexts2d[0].ops;
  assert.equal(hostOps.at(-1).name, 'drawImage');
  assert.equal(hostOps.at(-1).args[0], sourceHost, 'virtual vCanvas resolved to its own host canvas');
});

test('native-coded getContext on attribute-bearing host object is treated as host canvas, not virtual element', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = { tagName: 'DIV', width: 10, height: 10, getAttribute() { return null; }, setAttribute() {}, getContext() { return null; } };
  const tctx = backend.getContext(el, '2d');

  const nativeLikeHost = {
    tagName: 'CANVAS',
    width: 80,
    height: 40,
    attrsMap: new Map(),
    getAttribute(name) { return name === 'width' ? '80' : null; },
    setAttribute() {},
    getContext: Array.prototype.push,
  };

  tctx.drawImage(nativeLikeHost, 0, 0);
  const host = backend.getHostCanvas(el);
  const last = host.contexts2d[0].ops.at(-1).args[0];
  assert.equal(last, nativeLikeHost, 'native getContext source string passes through as host canvas (preserves prior behavior)');
});

test('JS-implemented getContext function source matches Function.prototype.toString output and class prototype methods are non-native', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = { tagName: 'DIV', width: 10, height: 10, getAttribute() { return null; }, setAttribute() {}, getContext() { return null; } };
  const tctx = backend.getContext(el, '2d');

  class HostLikeWithJsMethod {
    constructor() {
      this.width = 32;
      this.height = 16;
      this.attributes = { width: '32' };
    }
    getAttribute(name) { return this.attributes[name] || null; }
    setAttribute(name, v) { this.attributes[name] = String(v); }
    getContext() { return null; }
  }
  const instance = new HostLikeWithJsMethod();
  assert.equal(typeof instance.getContext.toString(), 'string');
  assert.equal(instance.getContext.toString().includes('[native code]'), false);

  tctx.drawImage(instance, 0, 0);
  const drawn = backend.getHostCanvas(el).contexts2d[0].ops.at(-1).args[0];
  assert.notEqual(drawn, instance, 'JS prototype getContext with getAttribute/setAttribute treated as virtual and unwrapped');
});

test('external host canvas without getAttribute is passed straight through drawImage and createPattern', () => {
  const factory = createFakeHostCanvasFactory({ canvasOptions: { strictImageSource: true } });
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = { tagName: 'DIV', width: 10, height: 10, getAttribute() { return null; }, setAttribute() {}, getContext() { return null; } };
  const tctx = backend.getContext(el, '2d');
  const external = createFakeHostCanvas(50, 25);

  tctx.drawImage(external, 1, 2);
  tctx.createPattern(external, 'repeat');
  const host = backend.getHostCanvas(el);
  const ops = host.contexts2d[0].ops;
  assert.equal(ops.at(-2).args[0], external);
  assert.equal(ops.at(-1).args[0], external);
  assert.equal(external.getContextCalls.length, 0, 'external canvas never re-initialized by backend');
});

test('intrinsic toString reference equals Function.prototype.toString at call time', () => {
  const fn = function sampleGetContext() { return null; };
  const intrinsic = (function () {}).toString;
  assert.equal(intrinsic, Function.prototype.toString);
  assert.equal(intrinsic.call(fn), Function.prototype.toString.call(fn));
  assert.equal(intrinsic.call(fn).includes('[native code]'), false);
  assert.equal(intrinsic.call(Math.max).includes('[native code]'), true);
});
