// M110 CLIPTD: clip-path.mjs kernel protocol-error reader must decode UTF-8 in
// pure JS (no host TextDecoder, no byte-wise String.fromCharCode latin1
// corruption) while still handling ASCII, multi-byte CJK, non-BMP surrogate
// pairs and malformed byte sequences with U+FFFD replacement.
//
// The reader is module-private (`readKernelProtocolError`) and reached through
// `createClipPathKernelAdapter` / `configureClipPathKernel` whenever a kernel
// build or stage reports a non-zero protocol status. A real dist-v5 wasm
// exports wrapper overrides `air_render_build` (returns fault status 3) and
// stages attacker-controlled bytes into wasm linear memory exposed through
// `air_render_protocol_error_ptr` / `air_render_protocol_error_len`.

import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  clearClipPathKernel,
  configureClipPathKernel,
  createClipPathKernelAdapter,
  parseBasicClipPath,
  resolveClipPathForBox,
} from '../../src/air-assembly/clip-path.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const CLIP_PATH_URL = new URL('../../src/air-assembly/clip-path.mjs', import.meta.url);
const CORE_V5_PATH = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);

const BOX = Object.freeze({ x: 10, y: 20, w: 120, h: 80 });
const CTX = Object.freeze({
  fontSize: 12,
  rootFontSize: 16,
  viewport: Object.freeze({ width: 800, height: 600 }),
});

let cachedCore = null;
function loadCoreV5() {
  if (cachedCore === null) {
    const bytes = readFileSync(CORE_V5_PATH);
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
    cachedCore = instance.exports;
  }
  return cachedCore;
}

const VALUE_CORE_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(CORE_V5_PATH))),
  {},
);
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_INSTANCE.exports,
  memory: VALUE_CORE_INSTANCE.exports.memory,
});
let priorValueCoreProvider = null;

before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
});

after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});

afterEach(() => {
  clearClipPathKernel();
});

// Wraps the real dist-v5 exports so the adapter passes ABI detection, then
// makes air_render_build fail with `buildStatus` after staging `errorBytes`
// into linear memory and pointing the protocol-error getters at them.
function createProtocolErrorKernel(errorBytes, buildStatus = 3) {
  const real = loadCoreV5();
  const exportsObj = { memory: real.memory };
  for (const key of Object.keys(real)) {
    if (key === 'memory') continue;
    exportsObj[key] = (...args) => real[key](...args);
  }
  let errorPtr = 0;
  let errorLen = 0;
  exportsObj.air_render_build = () => {
    const staged = real.air_render_input_ensure_capacity(errorBytes.length) >>> 0;
    if (staged === 0) throw new Error('test protocol-error staging failed');
    new Uint8Array(real.memory.buffer, staged, errorBytes.length).set(errorBytes);
    errorPtr = staged;
    errorLen = errorBytes.length;
    return buildStatus;
  };
  exportsObj.air_render_protocol_error_ptr = () => errorPtr;
  exportsObj.air_render_protocol_error_len = () => errorLen;
  return { exportsObj, memory: real.memory };
}

function captureProtocolError(errorBytes) {
  const { exportsObj, memory } = createProtocolErrorKernel(errorBytes);
  configureClipPathKernel({ exports: exportsObj, memory });
  const record = parseBasicClipPath('inset(10px)');
  try {
    resolveClipPathForBox(record, BOX, { ...CTX });
  } catch (error) {
    assert.equal(error.name, 'ClipPathKernelError');
    assert.equal(error.code, 'CLIP_PATH_KERNEL_ERROR');
    assert.equal(error.reason, 'build-status-3');
    const causeMessage = error.cause && error.cause.message;
    assert.equal(typeof causeMessage, 'string', 'fault cause must carry the protocol error');
    const prefix = 'build-status-3 (';
    assert.ok(causeMessage.startsWith(prefix) && causeMessage.endsWith(')'),
      `unexpected cause message shape: ${causeMessage}`);
    return causeMessage.slice(prefix.length, -1);
  }
  throw new Error('expected resolveClipPathForBox to throw a ClipPathKernelError');
}

test('M110 CLIPTD: clip-path.mjs has no TextDecoder/TextEncoder and no node: imports, LF endings', () => {
  const source = readFileSync(CLIP_PATH_URL, 'utf8');
  assert.equal(source.includes('Text' + 'Decoder'), false, 'clip-path.mjs must not reference TextDecoder');
  assert.equal(source.includes('Text' + 'Encoder'), false, 'clip-path.mjs must not reference TextEncoder');
  assert.equal(/from\s+['"]node:/.test(source), false, 'clip-path.mjs must not import node: builtins');
  assert.equal(/import\s*\(\s*['"]node:/.test(source), false, 'clip-path.mjs must not dynamic-import node: builtins');
  assert.equal(/require\s*\(\s*['"]node:/.test(source), false, 'clip-path.mjs must not require node: builtins');
  assert.equal(source.includes('\r'), false, 'clip-path.mjs must use LF line endings');
  assert.ok(source.includes('function decodeUtf8Pure('), 'pure-JS UTF-8 decoder must be present');
});

test('M110 CLIPTD: protocol error reader decodes ASCII + CJK + emoji + malformed bytes exactly', () => {
  const valid = 'Aé中文字符串测试 🎉';
  const malformed = Uint8Array.from([0xc0, 0xaf, 0xe4, 0xb8, 0x41, 0xff]);
  const bytes = Buffer.concat([Buffer.from(valid, 'utf8'), malformed]);
  const expected = `${valid}\uFFFD\uFFFD\uFFFDA\uFFFD`;

  const decoded = captureProtocolError(bytes);
  assert.equal(decoded, expected);
  assert.equal(decoded.length, valid.length + 5);
  assert.equal(decoded.includes('中文字符串测试'), true);
  assert.equal(decoded.includes('🎉'), true);
  assert.notEqual(decoded, Buffer.from(bytes).toString('latin1'),
    'must not decode byte-wise as latin1');
});

test('M110 CLIPTD: direct kernel adapter decodes multi-byte UTF-8 protocol error without TextDecoder', () => {
  const originalTextDecoder = globalThis.TextDecoder;
  const expected = '中文字符串测试';
  const bytes = Buffer.from(expected, 'utf8');
  const { exportsObj, memory } = createProtocolErrorKernel(bytes);
  const adapter = createClipPathKernelAdapter({ exports: exportsObj, memory });
  const record = parseBasicClipPath('circle(20px)');
  let caught = null;
  try {
    globalThis.TextDecoder = undefined;
    adapter.resolveClipPath(record, BOX, { ...CTX });
  } catch (error) {
    caught = error;
  } finally {
    globalThis.TextDecoder = originalTextDecoder;
  }
  assert.ok(caught, 'adapter must throw a ClipPathKernelError');
  assert.equal(caught.name, 'ClipPathKernelError');
  assert.equal(caught.code, 'CLIP_PATH_KERNEL_ERROR');
  assert.equal(caught.cause.message, `build-status-3 (${expected})`);
  assert.equal(caught.message.includes(expected), true);
});
