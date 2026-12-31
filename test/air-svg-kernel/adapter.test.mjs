/**
 * M214 adapter contract tests: unified core binding validation, fail-closed
 * CAP_SVG gating, malformed core output / ABI status handling, packer/oracle
 * error parity and production entry-point wiring.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { bootstrapCore } from '../../src/air-kernel-core/core-bootstrap.mjs';
import {
  createSvgCoreAdapter,
  SvgCoreAdapterError,
  SVG_CORE_ERROR,
  SVG_CORE_CAP_SVG,
  SVG_CORE_CORE_ABI_VERSION,
  SVG_CORE_REQUIRED_FUNCTIONS,
  serializeSvgNode as productionSerialize,
  configureSvgCore,
  clearConfiguredSvgCore,
  encodeUtf8,
  decodeUtf8Strict,
} from '../../src/air-svg/index.mjs';
import { serializeSvgNode as oracleSerialize } from '../../src/air-svg/serialize.mjs';
import { STYLE_U32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { wasmExports as svgKernelExports } from './svg-kernel-wasm.mjs';

const encoder = new TextEncoder();
const V2_WASM_URL = new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url);
const V1_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
function readBytes(url) {
  const buf = readFileSync(url);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}
const v2Bytes = readBytes(V2_WASM_URL);
const v1Bytes = readBytes(V1_WASM_URL);
const v2Core = loadCoreWasm({ wasmBytes: v2Bytes, abi: 2 });
const v1Core = loadCoreWasm({ wasmBytes: v1Bytes });
const v2Adapter = createSvgCoreAdapter({ core: v2Core });

function svgNode(children = []) {
  return {
    nodeType: 1,
    tagName: 'svg',
    _attrs: new Map([['viewBox', '0 0 24 24']]),
    childNodes: children,
    style: {},
  };
}

function pathNode(attrs = {}) {
  return { nodeType: 1, tagName: 'path', _attrs: new Map(Object.entries(attrs)), childNodes: [], style: {} };
}

function expectAdapterError(fn, code, check) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof SvgCoreAdapterError, `expected SvgCoreAdapterError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code);
    if (check) check(err);
    return err;
  }
  assert.fail(`expected SvgCoreAdapterError ${code}`);
}

function makeFakeCore(overrides = {}, opts = {}) {
  const size = opts.bufferSize ?? 4096;
  const buffer = new ArrayBuffer(size);
  const memory = { buffer };
  const markupBytes = typeof opts.markup === 'string'
    ? encoder.encode(opts.markup)
    : (opts.markup instanceof Uint8Array ? opts.markup : encoder.encode('<svg xmlns="http://www.w3.org/2000/svg"/>'));
  const outOffset = opts.outOffset ?? 3072;
  if (outOffset >= 0 && outOffset + markupBytes.length <= size) {
    new Uint8Array(buffer).set(markupBytes, outOffset);
  }
  const state = { freeCalls: 0, serializeCalls: 0, setCalls: 0, ensureCalls: 0, handleSeq: 1 };
  const base = {
    air_core_abi_version: () => 2,
    air_core_capabilities: () => 0xffe,
    air_svg_abi_version: () => 1,
    air_svg_session_new: () => state.handleSeq++,
    air_svg_session_free: () => { state.freeCalls += 1; return 0; },
    air_svg_input_ensure: () => { state.ensureCalls += 1; return 16; },
    air_svg_set_input: () => { state.setCalls += 1; return 0; },
    air_svg_serialize: () => { state.serializeCalls += 1; return 0; },
    air_svg_last_status: () => 0,
    air_svg_output_len: () => markupBytes.length,
    air_svg_output_ptr: () => outOffset,
  };
  const exports = { ...base, ...overrides };
  const capabilities = opts.capabilities ?? 0xffe;
  return { core: { exports, memory, capabilities }, state, memory, buffer, write: (off, bytes) => new Uint8Array(buffer).set(bytes, off) };
}

test('adapter accepts unified core handles: loadCoreWasm result, bootstrap binding/view, raw exports, instance, alias options', () => {
  const node = svgNode([pathNode({ d: 'M0 0', fill: 'currentColor' })]);
  const expected = oracleSerialize(node, { width: 24, color: '#123456' });

  const fromHandle = createSvgCoreAdapter(v2Core);
  assert.equal(fromHandle.serializeSvgNode(node, { width: 24, color: '#123456' }), expected);
  assert.equal(fromHandle.namespace, 'svg');
  assert.equal(fromHandle.backend, 'unified-core');
  assert.equal(fromHandle.abiVersion, 1);
  assert.equal(fromHandle.coreAbiVersion, 2);
  assert.equal(fromHandle.capabilities, 0xffe);
  assert.equal(fromHandle.report().requiredBit, SVG_CORE_CAP_SVG);
  assert.equal(fromHandle.report().exports, SVG_CORE_REQUIRED_FUNCTIONS.length);

  const fromAlias = createSvgCoreAdapter({ svgCore: v2Core });
  assert.equal(fromAlias.serializeSvgNode(node, { width: 24, color: '#123456' }), expected);

  const fromExports = createSvgCoreAdapter(v2Core.exports);
  assert.equal(fromExports.serializeSvgNode(node, { width: 24, color: '#123456' }), expected);

  const fromExportsAlias = createSvgCoreAdapter({
    svgExports: v2Core.exports,
    svgMemory: v2Core.memory,
  });
  assert.equal(fromExportsAlias.serializeSvgNode(node, { width: 24, color: '#123456' }), expected);

  const instance = new WebAssembly.Instance(new WebAssembly.Module(v2Bytes), {});
  const fromInstance = createSvgCoreAdapter(instance);
  assert.equal(fromInstance.serializeSvgNode(node, { width: 24, color: '#123456' }), expected);

  const boot = bootstrapCore(v2Core, { abi: 2 });
  const fromBinding = createSvgCoreAdapter({ svgCore: boot.namespaces.svg.binding });
  assert.equal(fromBinding.serializeSvgNode(node, { width: 24, color: '#123456' }), expected);
  const fromView = createSvgCoreAdapter({ svgCore: boot.namespaces.svg.exports });
  assert.equal(fromView.serializeSvgNode(node, { width: 24, color: '#123456' }), expected);

  assert.equal(createSvgCoreAdapter(fromHandle), fromHandle);
  assert.equal(createSvgCoreAdapter({ svgCoreAdapter: fromHandle }), fromHandle);
  assert.equal(createSvgCoreAdapter({ svgAdapter: fromHandle }), fromHandle);
});

test('adapter fails closed when the unified core lacks CAP_SVG', () => {
  expectAdapterError(
    () => createSvgCoreAdapter(v1Core),
    SVG_CORE_ERROR.CAPABILITY_MISSING,
    (err) => {
      assert.equal(err.requiredBit, 0x200);
      assert.equal(err.capabilities, 0x7e);
    },
  );
  const fake = makeFakeCore({ air_core_capabilities: () => 0x7e }, { capabilities: 0x7e });
  expectAdapterError(
    () => createSvgCoreAdapter(fake.core),
    SVG_CORE_ERROR.CAPABILITY_MISSING,
    (err) => assert.equal(err.requiredBit, 0x200),
  );
  // Missing core probes (standalone SVG kernel exports) are rejected.
  expectAdapterError(
    () => createSvgCoreAdapter({ exports: svgKernelExports, memory: svgKernelExports.memory }),
    SVG_CORE_ERROR.CORE_PROBES_MISSING,
    (err) => assert.deepEqual(err.missing, ['air_core_abi_version', 'air_core_capabilities']),
  );
  // Wrapper capability mask must agree with the live probe.
  expectAdapterError(
    () => createSvgCoreAdapter({ exports: v2Core.exports, memory: v2Core.memory, capabilities: 0x7e }),
    SVG_CORE_ERROR.CAPABILITIES_INVALID,
    (err) => assert.equal(err.reason, 'mask-mismatch'),
  );
  const reserved = makeFakeCore({ air_core_capabilities: () => 0xfff }, { capabilities: 0xfff });
  expectAdapterError(
    () => createSvgCoreAdapter(reserved.core),
    SVG_CORE_ERROR.CAPABILITIES_INVALID,
    (err) => assert.equal(err.reason, 'reserved-bit'),
  );
  const unknown = makeFakeCore({ air_core_capabilities: () => 0xffe | 0x1000 }, { capabilities: 0xffe | 0x1000 });
  expectAdapterError(
    () => createSvgCoreAdapter(unknown.core),
    SVG_CORE_ERROR.CAPABILITIES_INVALID,
    (err) => assert.equal(err.reason, 'unknown-bits'),
  );
  // M256 accepts ABI 1/2/3 handles with per-ABI capability masks: an
  // unsupported ABI version is the CORE_ABI_VERSION_MISMATCH path, while an
  // ABI 1 handle carrying the ABI 2 mask (0xffe) fails on unknown bits.
  const wrongCoreAbi = makeFakeCore({ air_core_abi_version: () => 4 });
  expectAdapterError(
    () => createSvgCoreAdapter(wrongCoreAbi.core),
    SVG_CORE_ERROR.CORE_ABI_VERSION_MISMATCH,
    (err) => assert.equal(err.expected, SVG_CORE_CORE_ABI_VERSION),
  );
  const abiOneV2Mask = makeFakeCore({ air_core_abi_version: () => 1 });
  expectAdapterError(
    () => createSvgCoreAdapter(abiOneV2Mask.core),
    SVG_CORE_ERROR.CAPABILITIES_INVALID,
    (err) => {
      assert.equal(err.reason, 'unknown-bits');
      assert.equal(err.capabilities, 0xffe);
    },
  );
  const wrongSvgAbi = makeFakeCore({ air_svg_abi_version: () => 2 });
  expectAdapterError(
    () => createSvgCoreAdapter(wrongSvgAbi.core),
    SVG_CORE_ERROR.ABI_VERSION_MISMATCH,
    (err) => assert.equal(err.expected, 1),
  );
  const missingExport = { ...makeFakeCore().core.exports };
  delete missingExport.air_svg_serialize;
  expectAdapterError(
    () => createSvgCoreAdapter({ exports: missingExport, memory: makeFakeCore().memory, capabilities: 0xffe }),
    SVG_CORE_ERROR.MISSING_EXPORTS,
    (err) => assert.deepEqual(err.missing, ['air_svg_serialize']),
  );
});

test('adapter binding/memory validation fails closed', () => {
  const fake = makeFakeCore();
  expectAdapterError(
    () => createSvgCoreAdapter({ exports: fake.core.exports, capabilities: 0xffe }),
    SVG_CORE_ERROR.MEMORY_INVALID,
    (err) => assert.equal(err.reason, 'missing'),
  );
  expectAdapterError(
    () => createSvgCoreAdapter({ exports: fake.core.exports, memory: new ArrayBuffer(16), capabilities: 0xffe }),
    SVG_CORE_ERROR.MEMORY_INVALID,
    (err) => assert.equal(err.reason, 'not-memory'),
  );
  const otherMemory = { buffer: new ArrayBuffer(4096) };
  const exportsWithMemory = { ...fake.core.exports, memory: otherMemory };
  expectAdapterError(
    () => createSvgCoreAdapter({ exports: exportsWithMemory, memory: fake.memory, capabilities: 0xffe }),
    SVG_CORE_ERROR.MEMORY_MISMATCH,
  );
  expectAdapterError(
    () => createSvgCoreAdapter({ svgCore: v2Core, svgExports: v1Core.exports }),
    SVG_CORE_ERROR.INJECTION_CONFLICT,
  );
  expectAdapterError(
    () => createSvgCoreAdapter({ svgCoreAdapter: v2Adapter, core: v2Core }),
    SVG_CORE_ERROR.INJECTION_CONFLICT,
  );
  expectAdapterError(() => createSvgCoreAdapter({ core: 42 }), SVG_CORE_ERROR.INVALID_SOURCE);
  expectAdapterError(() => createSvgCoreAdapter({}), SVG_CORE_ERROR.SOURCE_REQUIRED);
  expectAdapterError(() => createSvgCoreAdapter({ memory: fake.memory }), SVG_CORE_ERROR.SOURCE_REQUIRED);
  expectAdapterError(() => createSvgCoreAdapter(42), SVG_CORE_ERROR.INVALID_OPTIONS);
  expectAdapterError(
    () => createSvgCoreAdapter({ get core() { throw new Error('boom'); } }),
    SVG_CORE_ERROR.INVALID_OPTIONS,
    (err) => assert.equal(err.key, 'core'),
  );
});

test('adapter malformed core output fails closed and always frees the session once', () => {
  const node = svgNode([pathNode({ d: 'M0 0' })]);
  const cases = [
    ['empty output', { air_svg_output_len: () => 0 }, {}, SVG_CORE_ERROR.MALFORMED_OUTPUT, 'empty-output'],
    ['null output ptr', { air_svg_output_ptr: () => 0 }, {}, SVG_CORE_ERROR.MALFORMED_OUTPUT, 'invalid-output-pointer'],
    ['ptr out of bounds', { air_svg_output_ptr: () => 4090 }, { markup: 'x'.repeat(100) }, SVG_CORE_ERROR.MALFORMED_OUTPUT, 'output-out-of-bounds'],
    ['len out of bounds', { air_svg_output_len: () => 0xffffffff }, {}, SVG_CORE_ERROR.MALFORMED_OUTPUT, 'output-out-of-bounds'],
    ['invalid utf8', {}, { markup: new Uint8Array([0xff, 0xfe, 0x3c, 0x73, 0x76, 0x67]) }, SVG_CORE_ERROR.INVALID_UTF8, 'invalid-utf8'],
    ['root not svg', {}, { markup: '<g xmlns="http://www.w3.org/2000/svg"/>' }, SVG_CORE_ERROR.MALFORMED_OUTPUT, 'root-not-svg'],
  ];
  for (const [label, overrides, opts, code, reason] of cases) {
    const fake = makeFakeCore(overrides, opts);
    const adapter = createSvgCoreAdapter(fake.core);
    expectAdapterError(
      () => adapter.serializeSvgNode(node, {}),
      code,
      (err) => assert.equal(err.reason, reason, label),
    );
    assert.equal(fake.state.freeCalls, 1, `${label}: session freed exactly once`);
  }
});

test('adapter maps ABI statuses / invalid results to typed errors', () => {
  const node = svgNode([pathNode({ d: 'M0 0' })]);
  const expectStatus = (label, overrides, code, check, opts = {}, freeExpected = 1) => {
    const fake = makeFakeCore(overrides, opts);
    const adapter = createSvgCoreAdapter(fake.core);
    expectAdapterError(() => adapter.serializeSvgNode(node, {}), code, (err) => {
      if (check) check(err);
      assert.equal(fake.state.freeCalls, freeExpected, `${label}: session free count`);
    });
  };
  expectStatus('decode 122', { air_svg_set_input: () => 122 }, SVG_CORE_ERROR.INPUT_REJECTED, (err) => {
    assert.equal(err.status, 122);
    assert.equal(err.statusName, 'TREE_TOO_DEEP');
  });
  expectStatus('option 202', { air_svg_set_input: () => 202 }, SVG_CORE_ERROR.OPTION_REJECTED, (err) => {
    assert.equal(err.status, 202);
    assert.equal(err.statusName, 'INVALID_COLOR_OPTION');
  });
  expectStatus('no input 4', { air_svg_serialize: () => 4 }, SVG_CORE_ERROR.SERIALIZE_FAILED, (err) => {
    assert.equal(err.status, 4);
    assert.equal(err.phase, 'serialize');
  });
  expectStatus('bad handle 1', { air_svg_set_input: () => 1 }, SVG_CORE_ERROR.BAD_HANDLE);
  expectStatus('bad pointer 3', { air_svg_set_input: () => 3 }, SVG_CORE_ERROR.BAD_POINTER);
  expectStatus('last_status nonzero', { air_svg_last_status: () => 122 }, SVG_CORE_ERROR.INVALID_RESULT);
  expectStatus('session_new 0', { air_svg_session_new: () => 0 }, SVG_CORE_ERROR.SESSION_ALLOC_FAILED, null, {}, 0);
  expectStatus('session_free 1', { air_svg_session_free: () => 1 }, SVG_CORE_ERROR.SESSION_FREE_FAILED, null, {}, 0);
  expectStatus('input_ensure 0', { air_svg_input_ensure: () => 0 }, SVG_CORE_ERROR.INPUT_STAGE_FAILED);
  expectStatus('input ptr out of bounds', { air_svg_input_ensure: () => 4090 }, SVG_CORE_ERROR.POINTER_INVALID);
  expectStatus('export throws', { air_svg_serialize: () => { throw new Error('boom'); } }, SVG_CORE_ERROR.EXPORT_CALL_FAILED, (err) => {
    assert.equal(err.exportName, 'air_svg_serialize');
  });
  expectStatus('invalid status type', { air_svg_set_input: () => 'x' }, SVG_CORE_ERROR.INVALID_RESULT);
  expectStatus('invalid output_len type', { air_svg_output_len: () => 'nope' }, SVG_CORE_ERROR.INVALID_RESULT);

  const fake = makeFakeCore();
  const adapter = createSvgCoreAdapter(fake.core);
  expectAdapterError(() => adapter.serializeSvg1([1.5]), SVG_CORE_ERROR.INVALID_WORDS);
  expectAdapterError(() => adapter.serializeSvg1('nope'), SVG_CORE_ERROR.INVALID_WORDS);
  adapter.dispose();
  expectAdapterError(() => adapter.serializeSvgNode(node, {}), SVG_CORE_ERROR.INVALID_OPTIONS, (err) => {
    assert.equal(err.reason, 'disposed');
  });
});

test('adapter accepts Uint32Array words and rejects invalid UTF-8 in decodeUtf8Strict', () => {
  const fake = makeFakeCore({}, { markup: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
  const adapter = createSvgCoreAdapter(fake.core);
  const words = new Uint32Array([0x31475653, 1, 0, 20]);
  const out = adapter.serializeSvg1(words);
  assert.equal(out, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  assert.equal(fake.state.setCalls, 1);
  assert.equal(fake.state.freeCalls, 1);

  const roundtrip = 'héllo 中 😀';
  assert.equal(decodeUtf8Strict(encodeUtf8(roundtrip)), roundtrip);
  assert.throws(() => encodeUtf8('lone \ud800 surrogate'), /surrogate/);
  assert.throws(() => decodeUtf8Strict(new Uint8Array([0xc0, 0x80])), /invalid|UTF-8/);
  assert.throws(() => decodeUtf8Strict(new Uint8Array([0xed, 0xa0, 0x80])), /invalid|UTF-8/);
  assert.throws(() => decodeUtf8Strict(new Uint8Array([0xf0, 0x9f])), /truncated|UTF-8/);
  assert.throws(() => decodeUtf8Strict(new Uint8Array([0xf4, 0x90, 0x80, 0x80])), /invalid|UTF-8/);
  assert.throws(() => decodeUtf8Strict(new Uint8Array([0x80])), /invalid|UTF-8/);
});

test('production serializeSvgNode matches the oracle error contract for invalid inputs', () => {
  const cases = [
    ['non-svg root', () => ({ nodeType: 1, tagName: 'div', childNodes: [], _attrs: new Map(), style: {} }), {}],
    ['null root', () => null, {}],
    ['options string', () => svgNode(), 'bad-options'],
    ['width 0', () => svgNode(), { width: 0 }],
    ['width -3', () => svgNode(), { width: -3 }],
    ['height NaN', () => svgNode(), { height: Number.NaN }],
    ['width wide', () => svgNode(), { width: 'wide' }],
    ['width object', () => svgNode(), { width: {} }],
    ['color number', () => svgNode(), { color: 42 }],
    ['color empty', () => svgNode(), { color: '   ' }],
    ['color unsafe', () => svgNode(), { color: 'red" onload="alert(1)' }],
    ['overrideColor currentColor', () => svgNode(), { overrideColor: 'currentColor' }],
    ['overrideColor number', () => svgNode(), { overrideColor: 7 }],
    ['overrideColor unsafe', () => svgNode(), { overrideColor: 'red" onload="alert(1)' }],
    ['resolveStyle number', () => svgNode(), { resolveStyle: 42 }],
    ['customProps string', () => svgNode(), { customProps: 'x' }],
    ['cyclic', () => {
      const g = { nodeType: 1, tagName: 'g', childNodes: [], _attrs: new Map(), style: {} };
      const s = svgNode([g]);
      g.childNodes.push(s);
      return s;
    }, {}],
    ['deep', () => {
      let deep = { nodeType: 1, tagName: 'g', childNodes: [], _attrs: new Map(), style: {} };
      const root = svgNode([deep]);
      for (let i = 0; i < 600; i += 1) {
        const next = { nodeType: 1, tagName: 'g', childNodes: [], _attrs: new Map(), style: {} };
        deep.childNodes.push(next);
        deep = next;
      }
      return root;
    }, {}],
    ['surrogate text', () => svgNode([{ nodeType: 3, data: 'bad \ud800 text' }]), {}],
    ['surrogate attr', () => svgNode([pathNode({ d: 'M0 0', 'data-x': 'bad \ud800 attr' })]), {}],
  ];
  configureSvgCore(v2Adapter);
  try {
    for (const [label, factory, opts] of cases) {
      const node = factory();
      let oracleErr = null;
      try {
        oracleSerialize(node, opts);
      } catch (err) {
        oracleErr = err;
      }
      assert.ok(oracleErr, `${label}: oracle must throw`);
      let prodErr = null;
      try {
        productionSerialize(node, opts);
      } catch (err) {
        prodErr = err;
      }
      assert.ok(prodErr, `${label}: production must throw`);
      assert.equal(prodErr.name, oracleErr.name, `${label}: error constructor`);
      assert.equal(prodErr.message, oracleErr.message, `${label}: error message`);
    }
  } finally {
    clearConfiguredSvgCore();
  }
});

test('production serializer packs resolver-object resolved values (StyleRecord + effective + rawCustom)', () => {
  const path = pathNode({ d: 'M0 0' });
  const root = svgNode([path]);
  const recordBuffer = new ArrayBuffer(80 * 4);
  const record = {
    buffer: recordBuffer,
    f32: new Float32Array(recordBuffer),
    u32: new Uint32Array(recordBuffer),
    i32: new Int32Array(recordBuffer),
  };
  record.f32[STYLE_U32.COLOR_R] = 1;
  record.f32[STYLE_U32.COLOR_G] = 0.5;
  record.f32[STYLE_U32.COLOR_B] = 0;
  record.f32[STYLE_U32.COLOR_A] = 1;
  record.f32[STYLE_U32.OPACITY] = 0.5;
  const resolver = {
    resolveNode: () => record,
    _cache: new Map([[path, {
      effective: new Map([['fill', '#00ff00']]),
      rawCustom: new Map([['--ink', '#111']]),
    }]]),
  };
  const expected = oracleSerialize(root, { resolveStyle: resolver });
  const viaProd = v2Adapter.serializeSvgNode(root, { resolveStyle: resolver });
  assert.equal(viaProd, expected);
  assert.match(viaProd, /fill="#00ff00"/);
  assert.match(viaProd, /opacity="0\.5"/);
});
