/**
 * M214 production wiring: svg-serialize.mjs serializeSvgNode, createSvgRasterCache
 * and createSvgResourceRegistry route SVG serialization through the unified
 * core (`air_svg_serialize`) via svg-core-adapter, and fail closed when no
 * CAP_SVG core is bound. The ABI 5 unified core (`dist`) also supplies the
 * kernel-only CSSOM inline core provider (M499/M520).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import {
  createSvgRasterCache,
  SvgRasterError,
} from '../../src/air-svg/raster-cache.mjs';
import { createSvgResourceRegistry } from '../../src/air-svg/registry.mjs';
import {
  createSvgCoreAdapter,
  configureSvgCore,
  getConfiguredSvgCore,
  clearConfiguredSvgCore,
  SvgCoreAdapterError,
  SVG_CORE_ERROR,
  SVG_CORE_CAP_SVG,
} from '../../src/air-svg/svg-core-adapter.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { setInlineCoreAdapterProvider } from '../../src/air-vnode/inline-core-adapter.mjs';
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

function withInlineCoreProvider(fn) {
  const previous = setInlineCoreAdapterProvider({ exports: svgCore.exports, memory: svgCore.memory });
  try {
    return fn();
  } finally {
    setInlineCoreAdapterProvider(previous);
  }
}

async function withInlineCoreProviderAsync(fn) {
  const previous = setInlineCoreAdapterProvider({ exports: svgCore.exports, memory: svgCore.memory });
  try {
    return await fn();
  } finally {
    setInlineCoreAdapterProvider(previous);
  }
}

test('serializeSvgNode, raster cache and registry route through the unified core air_svg_* exports', () => withInlineCoreProviderAsync(async () => {
  const counted = countingCore(svgCore);
  configureSvgCore(counted.adapter);
  try {
    const doc = makeDoc();
    const host = doc.createElement('div');
    host.innerHTML = '<svg viewBox="0 0 24 24"><path d="M0 0" fill="currentColor"/></svg>';
    doc.body.appendChild(host);
    const svg = host.firstChild;
    const expected = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" color="#123456">'
      + '<path d="M0 0" fill="#123456"/></svg>';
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
    assert.equal(
      markup,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">'
        + '<path d="M0 0" fill="#000000"/></svg>',
    );

    const beforeRegistry = counted.counts.serialize;
    const registry = createSvgResourceRegistry({ doc, decodeImage: fake.decodeImage });
    const resource = await registry.ensure(svg);
    assert.ok(resource);
    assert.ok(counted.counts.serialize > beforeRegistry, 'registry ensure must call air_svg_serialize');
    const registryMarkup = decodeURIComponent(fake.calls[1].slice(PREFIX.length));
    assert.equal(
      registryMarkup,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">'
        + '<path d="M0 0" fill="#000000"/></svg>',
    );
    assert.equal(counted.counts.sessionNew, counted.counts.sessionFree);
  } finally {
    configureSvgCore(svgCore);
  }
}));

test('production entry points fail closed without a core and honor explicit per-call / per-factory bindings', () => withInlineCoreProviderAsync(async () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>';
  doc.body.appendChild(host);
  const svg = host.firstChild;
  const expected = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">'
    + '<path d="M0 0" fill="red"/></svg>';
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
}));

test('configureSvgCore rejects a non-CAP_SVG core and keeps the previous binding', () => {
  const counted = countingCore(svgCore);
  configureSvgCore(counted.adapter);
  try {
    const noSvgCore = {
      exports: { ...svgCore.exports, air_core_capabilities: () => 0x7ffffffe & ~SVG_CORE_CAP_SVG },
      memory: svgCore.memory,
    };
    assert.throws(
      () => configureSvgCore(noSvgCore),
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

test('M376/M606 svg-core-adapter accepts only core ABI 5 (caps 0x7ffffffe) and rejects retired ABI 1-4 fail-closed', () => {
  const v5 = svgCore;
  const mk = (abi, caps) => {
    const exportsObj = Object.create(v5.exports);
    Object.defineProperty(exportsObj, 'air_core_abi_version', { value: () => abi });
    Object.defineProperty(exportsObj, 'air_core_capabilities', { value: () => caps });
    return { exports: exportsObj, memory: v5.memory, capabilities: caps };
  };
  const full = createSvgCoreAdapter(mk(5, 0x7ffffffe));
  assert.equal(full.coreAbiVersion, 5);
  assert.equal(full.capabilities, 0x7ffffffe);
  assert.equal((full.capabilities & SVG_CORE_CAP_SVG) === SVG_CORE_CAP_SVG, true);
  assert.throws(
    () => createSvgCoreAdapter(mk(5, 0x7fffffff)),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.CAPABILITIES_INVALID,
  );
  assert.throws(
    () => createSvgCoreAdapter(mk(5, 0xfffffffe)),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.CAPABILITIES_INVALID,
  );
  assert.throws(
    () => createSvgCoreAdapter(mk(5, 0x7ffffffe & ~SVG_CORE_CAP_SVG)),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.CAPABILITY_MISSING
      && err.requiredBit === SVG_CORE_CAP_SVG,
  );
  const subset = createSvgCoreAdapter(mk(5, 0x3fffffe));
  assert.equal(subset.coreAbiVersion, 5);
  assert.equal(subset.capabilities, 0x3fffffe);
  // Retired core ABI 1-4 profiles and unknown ABI 6 fail closed.
  for (const legacyAbi of [1, 2, 3, 4, 6]) {
    assert.throws(
      () => createSvgCoreAdapter(mk(legacyAbi, 0x7ffffffe)),
      (err) => err instanceof SvgCoreAdapterError
        && err.code === SVG_CORE_ERROR.CORE_ABI_VERSION_MISMATCH
        && err.details.actual === legacyAbi,
    );
  }
});

test('M471/M606 svg-core-adapter accepts the committed dist (abi 5 / caps 0x7ffffffe)', () => {
  const bytes = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
  const core = loadCoreWasm({ wasmBytes: new Uint8Array(bytes) });
  assert.equal(core.exports.air_core_abi_version(), 5);
  assert.equal(core.capabilities, 0x7ffffffe);
  const adapter = createSvgCoreAdapter(core);
  try {
    assert.equal(adapter.coreAbiVersion, 5);
    assert.equal(adapter.capabilities, 0x7ffffffe);
    assert.equal((adapter.capabilities & SVG_CORE_CAP_SVG) === SVG_CORE_CAP_SVG, true);
  } finally {
    adapter.dispose();
  }
});
