/**
 * M214 production wiring: index.mjs serializeSvgNode, createSvgRasterCache
 * and createSvgResourceRegistry route SVG serialization through the unified
 * core (`air_svg_serialize`) via svg-core-adapter, and fail closed when no
 * CAP_SVG core is bound.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  serializeSvgNode,
  createSvgRasterCache,
  createSvgResourceRegistry,
  createSvgCoreAdapter,
  configureSvgCore,
  getConfiguredSvgCore,
  clearConfiguredSvgCore,
  SvgCoreAdapterError,
  SVG_CORE_ERROR,
  SVG_CORE_CAP_SVG,
  SvgRasterError,
} from '../../src/air-svg/index.mjs';
import { serializeSvgNode as oracleSerialize } from '../../src/air-svg/serialize.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { makeDoc, fakeDecoder, svgCore } from './helpers.mjs';

const PREFIX = 'data:image/svg+xml;charset=utf-8,';

function countingCore(core) {
  const counts = { serialize: 0, setInput: 0, sessionNew: 0, sessionFree: 0 };
  const wrapped = {};
  for (const key of Object.keys(core.exports)) {
    const value = core.exports[key];
    if (typeof value !== 'function') {
      wrapped[key] = value;
      continue;
    }
    wrapped[key] = (...args) => {
      if (key === 'air_svg_serialize') counts.serialize += 1;
      else if (key === 'air_svg_set_input') counts.setInput += 1;
      else if (key === 'air_svg_session_new') counts.sessionNew += 1;
      else if (key === 'air_svg_session_free') counts.sessionFree += 1;
      return value.apply(core.exports, args);
    };
  }
  const binding = { exports: wrapped, memory: core.memory, capabilities: core.capabilities };
  return { counts, binding, adapter: createSvgCoreAdapter(binding) };
}

test('serializeSvgNode, raster cache and registry route through the unified core air_svg_* exports', async () => {
  const counted = countingCore(svgCore);
  configureSvgCore(counted.adapter);
  try {
    const doc = makeDoc();
    const host = doc.createElement('div');
    host.innerHTML = '<svg viewBox="0 0 24 24"><path d="M0 0" fill="currentColor"/></svg>';
    doc.body.appendChild(host);
    const svg = host.firstChild;
    const expected = oracleSerialize(svg, { width: 24, color: '#123456' });
    assert.equal(serializeSvgNode(svg, { width: 24, color: '#123456' }), expected);
    assert.ok(counted.counts.serialize >= 1, 'serializeSvgNode must call air_svg_serialize');
    assert.ok(counted.counts.sessionNew >= 1);
    assert.equal(counted.counts.sessionNew, counted.counts.sessionFree, 'sessions must be freed');

    const before = counted.counts.serialize;
    const fake = fakeDecoder();
    const cache = createSvgRasterCache({ decodeImage: fake.decodeImage });
    const raster = await cache.rasterize(svg, { width: 24, height: 24 });
    assert.equal(raster.width, 24);
    assert.ok(counted.counts.serialize > before, 'rasterize must call air_svg_serialize');
    const markup = decodeURIComponent(fake.calls[0].slice(PREFIX.length));
    assert.equal(markup, oracleSerialize(svg, { width: 24, height: 24 }));

    const beforeRegistry = counted.counts.serialize;
    const registry = createSvgResourceRegistry({ doc, decodeImage: fake.decodeImage });
    const resource = await registry.ensure(svg);
    assert.ok(resource);
    assert.ok(counted.counts.serialize > beforeRegistry, 'registry ensure must call air_svg_serialize');
    const registryMarkup = decodeURIComponent(fake.calls[1].slice(PREFIX.length));
    assert.equal(registryMarkup, oracleSerialize(svg, { width: 24, height: 24 }));
    assert.equal(counted.counts.sessionNew, counted.counts.sessionFree);
  } finally {
    configureSvgCore(svgCore);
  }
});

test('production entry points fail closed without a core and honor explicit per-call / per-factory bindings', async () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>';
  doc.body.appendChild(host);
  const svg = host.firstChild;
  const expected = oracleSerialize(svg, { width: 24 });
  clearConfiguredSvgCore();
  try {
    assert.equal(getConfiguredSvgCore(), null);
    // Explicit per-call binding works without a configured default.
    assert.equal(serializeSvgNode(svg, { width: 24, svgCore }), expected);

    assert.throws(
      () => serializeSvgNode(svg, { width: 24 }),
      (err) => err instanceof SvgCoreAdapterError && err.code === SVG_CORE_ERROR.CORE_REQUIRED,
    );
    assert.equal(serializeSvgNode(svg, { width: 24, svgCore: svgCore }), expected);

    const fake = fakeDecoder();
    const boundCache = createSvgRasterCache({ decodeImage: fake.decodeImage, svgCore });
    await boundCache.rasterize(svg, { width: 24, height: 24 });
    const boundRegistry = createSvgResourceRegistry({ doc, decodeImage: fake.decodeImage, svgCore });
    await boundRegistry.ensure(svg);

    const unboundCache = createSvgRasterCache({ decodeImage: fake.decodeImage });
    await assert.rejects(
      () => unboundCache.rasterize(svg, { width: 24, height: 24 }),
      (err) => err instanceof SvgRasterError
        && err.code === 'SERIALIZE_FAILED'
        && err.cause instanceof SvgCoreAdapterError
        && err.cause.code === SVG_CORE_ERROR.CORE_REQUIRED,
    );
    const unboundRegistry = createSvgResourceRegistry({ doc, decodeImage: fake.decodeImage });
    await assert.rejects(
      () => unboundRegistry.ensure(svg),
      (err) => err instanceof SvgRasterError
        && err.code === 'SERIALIZE_FAILED'
        && err.cause instanceof SvgCoreAdapterError
        && err.cause.code === SVG_CORE_ERROR.CORE_REQUIRED,
    );
  } finally {
    configureSvgCore(svgCore);
  }
});

test('configureSvgCore rejects a non-CAP_SVG core and keeps the previous binding', () => {
  const counted = countingCore(svgCore);
  configureSvgCore(counted.adapter);
  try {
    const v1Bytes = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
    const v1Core = loadCoreWasm({
      wasmBytes: new Uint8Array(v1Bytes.buffer, v1Bytes.byteOffset, v1Bytes.byteLength).slice(),
    });
    assert.throws(
      () => configureSvgCore(v1Core),
      (err) => err instanceof SvgCoreAdapterError
        && err.code === SVG_CORE_ERROR.CAPABILITY_MISSING
        && err.requiredBit === 0x200,
    );
    assert.equal(getConfiguredSvgCore(), counted.adapter);
    clearConfiguredSvgCore();
    assert.equal(getConfiguredSvgCore(), null);
  } finally {
    configureSvgCore(svgCore);
  }
});

test('M376 svg-core-adapter accepts core ABI v4 (caps 0x7ffe) and keeps v3 at 0x1ffe', () => {
  const v3 = svgCore;
  const mk = (abi, caps) => {
    const exportsObj = Object.create(v3.exports);
    Object.defineProperty(exportsObj, 'air_core_abi_version', { value: () => abi });
    Object.defineProperty(exportsObj, 'air_core_capabilities', { value: () => caps });
    return { exports: exportsObj, memory: v3.memory, capabilities: caps };
  };
  const v4 = createSvgCoreAdapter(mk(4, 0x7ffe));
  assert.equal(v4.coreAbiVersion, 4);
  assert.equal(v4.capabilities, 0x7ffe);
  assert.equal((v4.capabilities & SVG_CORE_CAP_SVG) === SVG_CORE_CAP_SVG, true);
  assert.throws(
    () => createSvgCoreAdapter(mk(3, 0x7ffe)),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.CAPABILITIES_INVALID,
  );
  assert.throws(
    () => createSvgCoreAdapter(mk(4, 0xfffe)),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.CAPABILITIES_INVALID,
  );
  assert.throws(
    () => createSvgCoreAdapter(mk(4, 0x7ffe & ~SVG_CORE_CAP_SVG)),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.CAPABILITY_MISSING,
  );
  // M444/M456: core ABI v5 (known mask 0x3fffffe) is accepted; v4 rejects bits
  // above 0x7ffe and v5 rejects bits above 0x3fffffe.
  const v5 = createSvgCoreAdapter(mk(5, 0x3fffffe));
  assert.equal(v5.coreAbiVersion, 5);
  assert.equal(v5.capabilities, 0x3fffffe);
  const v5Subset = createSvgCoreAdapter(mk(5, 0xfffffe));
  assert.equal(v5Subset.coreAbiVersion, 5);
  assert.equal(v5Subset.capabilities, 0xfffffe);
  assert.throws(
    () => createSvgCoreAdapter(mk(4, 0xfffffe)),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.CAPABILITIES_INVALID,
  );
  assert.throws(
    () => createSvgCoreAdapter(mk(5, 0x7fffffe)),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.CAPABILITIES_INVALID,
  );
  assert.throws(
    () => createSvgCoreAdapter(mk(6, 0x7ffe)),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.CORE_ABI_VERSION_MISMATCH,
  );
});

test('M471 svg-core-adapter accepts the committed dist-v5 (abi 5 / caps 0x3fffffe)', () => {
  const bytes = readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(bytes)));
  const adapter = createSvgCoreAdapter({ exports: instance.exports, memory: instance.exports.memory });
  try {
    assert.equal(adapter.coreAbiVersion, 5);
    assert.equal(adapter.capabilities, 0x3fffffe);
    assert.equal((adapter.capabilities & SVG_CORE_CAP_SVG) === SVG_CORE_CAP_SVG, true);
  } finally {
    adapter.dispose();
  }
});
