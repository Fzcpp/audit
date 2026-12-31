import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { browserBootstrapAir1 } from '../../src/air-assembly/browser-bootstrap.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { createFakePlatform, createFakeBrowserEnv, readFontShaperWasm } from './helpers.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';

const DIST_V5_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const distV5Bytes = new Uint8Array(readFileSync(fileURLToPath(DIST_V5_URL)));
const distV5Exports = new WebAssembly.Instance(
  new WebAssembly.Module(distV5Bytes),
  {},
).exports;
const unifiedCore = loadCoreWasm({ wasmBytes: distV5Bytes, abi: 5 });
let priorInlineProvider = null;

before(() => {
  priorInlineProvider = getInlineCoreAdapterProvider();
  setInlineCoreAdapterProvider(
    createInlineCoreAdapter({ exports: distV5Exports, memory: distV5Exports.memory }),
  );
});

after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
});

const WASM = readFontShaperWasm();
const EMPTY_RULES = bakeCssTextsToPrecompiledTable([]).bytes;
const HTML = '<div style="width:10px;height:10px;background:#f00"></div>';

function expectAssemblyError(fn, code, messagePattern = null) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected an error to be thrown');
  assert.equal(caught.name, 'AirAssemblyError', `expected AirAssemblyError, got ${caught.name}: ${caught.message}`);
  assert.equal(caught.code, code, `expected code ${code}, got ${caught.code}: ${caught.message}`);
  if (messagePattern) assert.match(caught.message, messagePattern);
  return caught;
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch {
    /* best-effort test cleanup */
  }
}

function optionsWithThrowingGetter(key, overrides = {}) {
  const options = { html: HTML, shaperWasmBytes: WASM, precompiledRules: EMPTY_RULES, ...overrides };
  Object.defineProperty(options, key, {
    configurable: true,
    enumerable: true,
    get() {
      throw new Error(`hostile options.${key} getter`);
    },
  });
  return options;
}

test('throwing options.env getter fails closed as INVALID_OPTIONS with the cause preserved', () => {
  const err = expectAssemblyError(
    () => browserBootstrapAir1(optionsWithThrowingGetter('env')),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    /options\.env/,
  );
  assert.ok(err.cause instanceof Error, 'original getter failure stays reachable via cause');
  assert.match(err.cause.message, /hostile options\.env/);
});

test('throwing options.viewport and options.fetchBytes getters fail closed as INVALID_OPTIONS', () => {
  const host = createFakePlatform({});
  const viewportErr = expectAssemblyError(
    () => browserBootstrapAir1(optionsWithThrowingGetter('viewport', { host })),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    /options\.viewport/,
  );
  assert.ok(viewportErr.cause instanceof Error);

  const fetchErr = expectAssemblyError(
    () => browserBootstrapAir1(optionsWithThrowingGetter('fetchBytes', { host })),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    /options\.fetchBytes/,
  );
  assert.ok(fetchErr.cause instanceof Error);
});

test('options.env is read exactly once and a null-prototype options object is accepted', () => {
  const fake = createFakeBrowserEnv({ width: 320, height: 240, dpr: 1 });
  let envReads = 0;
  const options = { html: HTML, shaperWasmBytes: WASM, precompiledRules: EMPTY_RULES, unifiedCore };
  Object.defineProperty(options, 'env', {
    configurable: true,
    enumerable: true,
    get() {
      envReads += 1;
      return fake.env;
    },
  });
  const handle = browserBootstrapAir1(options);
  try {
    assert.equal(envReads, 1, 'bootstrap-owned option fields are snapshotted once');
    assert.equal(handle.env, fake.env);
  } finally {
    closeHandle(handle);
  }

  const bare = Object.create(null);
  bare.host = createFakePlatform({});
  bare.html = HTML;
  bare.shaperWasmBytes = WASM;
  bare.precompiledRules = EMPTY_RULES;
  bare.unifiedCore = unifiedCore;
  const bareHandle = browserBootstrapAir1(bare);
  try {
    assert.equal(bareHandle.renderFrame(1).rendered, true);
  } finally {
    closeHandle(bareHandle);
  }
});

test('a supplied but falsy invalid host fails as PLATFORM_INVALID, not as a missing env', () => {
  for (const badHost of [0, false, '']) {
    const err = expectAssemblyError(
      () => browserBootstrapAir1({ host: badHost, html: HTML, shaperWasmBytes: WASM }),
      AIR_ASSEMBLY_ERROR.PLATFORM_INVALID,
      /missing required method/,
    );
    assert.ok(err.details.missing.includes('getViewport'));
    assert.ok(err.details.missing.includes('createDocumentShim'));
  }
});

test('a supplied non-object env fails closed as INVALID_OPTIONS with or without a host', () => {
  expectAssemblyError(
    () => browserBootstrapAir1({ env: 8080, html: HTML, shaperWasmBytes: WASM }),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    /options\.env/,
  );
  const host = createFakePlatform({});
  expectAssemblyError(
    () => browserBootstrapAir1({ host, env: 8080, html: HTML, shaperWasmBytes: WASM }),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    /options\.env/,
  );
  // A revoked proxy env cannot even be inspected; it must still fail with a
  // structured assembly error rather than a bare engine TypeError.
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  expectAssemblyError(
    () => browserBootstrapAir1({ env: revocable.proxy, html: HTML, shaperWasmBytes: WASM }),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    /options\.env/,
  );
});

test('a hostile nested options value fails closed as INVALID_OPTIONS with the cause preserved', () => {
  const cssTexts = ['.a{color:red}'];
  Object.defineProperty(cssTexts, '0', {
    configurable: true,
    enumerable: true,
    get() {
      throw new Error('hostile cssTexts[0] getter');
    },
  });
  const err = expectAssemblyError(
    () => browserBootstrapAir1({ host: createFakePlatform({}), html: HTML, cssTexts, shaperWasmBytes: WASM }),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    /options/,
  );
  assert.ok(err.cause instanceof Error, 'nested getter failure stays reachable via cause');
});

test('throwing host method getter stays PLATFORM_INVALID and a callable host is accepted', () => {
  const hostileHost = createFakePlatform({});
  Object.defineProperty(hostileHost, 'loadFont', {
    configurable: true,
    get() {
      throw new Error('hostile loadFont getter');
    },
  });
  const err = expectAssemblyError(
    () => browserBootstrapAir1({ host: hostileHost, html: HTML, shaperWasmBytes: WASM }),
    AIR_ASSEMBLY_ERROR.PLATFORM_INVALID,
    /loadFont/,
  );
  assert.ok(err.details.missing.includes('loadFont'));

  const backing = createFakePlatform({});
  const callableHost = function callableHost() {};
  for (const key of Object.keys(backing)) callableHost[key] = backing[key];
  callableHost.__state = backing.__state;
  const handle = browserBootstrapAir1({ host: callableHost, html: HTML, shaperWasmBytes: WASM, precompiledRules: EMPTY_RULES, unifiedCore });
  try {
    assert.equal(handle.host, callableHost);
    assert.equal(handle.renderFrame(1).rendered, true);
  } finally {
    closeHandle(handle);
  }
});
