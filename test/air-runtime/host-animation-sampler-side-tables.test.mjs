// M419 S3b-B1: host-animation-sampler accepts kernel-decoded style side tables
// (12 typed tables + decoded string pools) without rejecting pool fields.
//
// M435: StyleRecord v2 extras rows (words 126/127) sampled through the default
// transition registry in kernel render-plan mode. Before M435 the anim kernel
// rejected the rev2 extras row with status 6 (INVALID_STYLE_ROWS), so any
// extras row (text-decoration: underline, mix-blend-mode: multiply, ...) failed
// renderFrame(16) with HOST_SAMPLER_KERNEL.
//
// All core bindings read the committed ABI 5 core
// (`crates/audit-core/dist/audit_core.wasm`).
//
// Regression coverage:
//   - plain 12-array side tables (JS resolver shape) keep working;
//   - kernel-decoded containers carrying string pools (resources /
//     fontFamilies / keyframes / properties / gridLineNames) are accepted and
//     produce the same sample contract as the plain container;
//   - the explicit `{ tables, stringPools }` wrapper form stays equivalent;
//   - partially-pooled containers are accepted;
//   - malformed containers (no tables) still fail closed;
//   - an extras style row + default transition registry renders a kernel-mode
//     frame (anim kernel accepts the rev3 extras schema and preserves words
//     126/127).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { SIDE_TABLE_KIND } from '../../src/air-contracts/style-side-tables-core.mjs';
import { STYLE_RECORD_V2_SCHEMA_REV_V3 } from '../../src/air-contracts/style-record-v2.mjs';
import { createAnimKernelAdapter } from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { createHostAnimationSampler } from '../../src/air-runtime/host-animation-sampler.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';

// The air-runtime source-scan gate restricts static test imports to node: and
// ../../src/<module>/ specifiers, so the offline rule baker and the mock GL /
// platform builders are loaded through dynamic import() (same pattern as
// paint-settled-multiline-frames-m1441.test.mjs).
const { bakeCssTextsToPrecompiledTable } = await import('../../tools/air-compiler/bake-rules.mjs');
const { createBackdropCapableGL2, createFakePlatform, createMockGL2 } = await import('../air-assembly/helpers.mjs');

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const V5_CORE = instantiate(V5_WASM);

function emptyTables() {
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = [];
  return tables;
}

function withSampler(fn) {
  const adapter = createAnimKernelAdapter({ core: V5_CORE });
  const sampler = createHostAnimationSampler({ core: V5_CORE });
  try {
    return fn({ adapter, sampler });
  } finally {
    sampler.dispose();
  }
}

function contractOf(sampler, tables) {
  return sampler.sample({ visits: [], tables, transitionTimeMs: 0 });
}

test('M419 plain 12-array side tables keep sampling (baseline)', () => {
  withSampler(({ sampler }) => {
    const contract = contractOf(sampler, emptyTables());
    assert.equal(contract.active, true);
    assert.equal(contract.stats.sampledRows, 0);
    assert.equal(contract.stats.transitionMetaPresent, 1);
  });
});

test('M419 kernel-decoded side tables with string pools are accepted', () => {
  withSampler(({ sampler }) => {
    const plain = contractOf(sampler, emptyTables());
    const decoded = {
      ...emptyTables(),
      resources: ['res-0'],
      fontFamilies: ['Inter'],
      keyframes: ['fade'],
      properties: ['opacity'],
      gridLineNames: ['a'],
    };
    const out = contractOf(sampler, decoded);
    assert.equal(out.active, true);
    assert.deepEqual(out.transitionMeta, plain.transitionMeta);
    assert.deepEqual(out.stats, plain.stats);
  });
});

test('M419 decoded container matches the explicit { tables, stringPools } wrapper', () => {
  withSampler(({ sampler }) => {
    const tables = emptyTables();
    const wrapper = {
      tables,
      stringPools: {
        resources: [undefined, 'res-0'],
        fontFamilies: [undefined, 'Inter'],
        keyframes: [undefined, 'fade'],
        properties: [undefined, 'opacity'],
      },
    };
    const decoded = {
      ...tables,
      resources: ['res-0'],
      fontFamilies: ['Inter'],
      keyframes: ['fade'],
      properties: ['opacity'],
    };
    const a = contractOf(sampler, decoded);
    const b = contractOf(sampler, wrapper);
    assert.deepEqual(a.stats, b.stats);
    assert.deepEqual(a.transitionMeta, b.transitionMeta);
    assert.equal(a.active, b.active);
    assert.equal(a.animationMeta, b.animationMeta);
    assert.equal(a.sideTables, b.sideTables);
  });
});

test('M419 partially-pooled decoded containers are accepted', () => {
  withSampler(({ sampler }) => {
    const out = contractOf(sampler, { ...emptyTables(), resources: ['r'] });
    assert.equal(out.active, true);
    assert.equal(out.stats.transitionMetaPresent, 1);
  });
});

test('M419 malformed side tables still fail closed', () => {
  withSampler(({ sampler }) => {
    assert.throws(
      () => contractOf(sampler, { resources: ['r'] }),
      (err) => {
        assert.equal(err.code, 'ANIM_KERNEL_ADAPTER_INVALID_INPUT');
        return true;
      },
    );
  });
});

test('M435 extras style row + default transition registry renders a kernel-mode frame', () => {
  const viewport = { width: 800, height: 600, dpr: 1 };
  const gl = createBackdropCapableGL2(createMockGL2({}));
  const platform = createFakePlatform({ gl, viewport });
  const cssTexts = [
    '.rev2 { width: 40px; height: 20px; background: #ff0000; text-decoration: underline; mix-blend-mode: multiply; }',
  ];
  // APR1 bytes from the offline baker (decoded rule tables have no runtime
  // encoder; style kernel mode requires `options.precompiledRules` bytes).
  const baked = bakeCssTextsToPrecompiledTable(cssTexts);
  assert.ok(baked.bytes instanceof Uint8Array, 'baked rules are APR1 Uint8Array bytes');
  const handle = createAir1RuntimeAssembly({
    platform,
    html: '<div class="rev2"></div>',
    precompiledRules: baked.bytes,
    viewport,
    unifiedCore: V5_CORE,
    styleKernelMode: 'kernel',
  });
  try {
    // The legacy mode option key is ignored: the resolver view is the kernel
    // resolver and the kernel path resolves the row.
    assert.equal(handle.styleResolver.name, 'style-kernel-resolver');
    // Default transition registry stays active (no transitionRegistry: false):
    // the host sampler runs with TRANSITIONS on every kernel plan build.
    assert.equal(handle.transitionRegistry !== null && typeof handle.transitionRegistry === 'object', true);
    const resolved = handle.styleResolver.resolveTree(handle.root, { viewport });
    assert.equal(resolved.nodeErrors.length, 0, 'no kernel style row errors');
    const row = resolved.stylesV2.get(handle.doc.querySelector('.rev2'));
    assert.ok(row instanceof Uint32Array, 'style row resolved for .rev2');
    assert.equal(row[0], STYLE_RECORD_V2_SCHEMA_REV_V3, 'style kernel emits schema rev 3');
    // extras word 126: mixBlendMode multiply (1) | textDecoration underline (1 << 7).
    assert.equal(row[126], 1 | (1 << 7), 'extras flags preserved');
    assert.equal(row[127], 0, 'no text gradient ref');
    handle.runtime.handleDirty([{ node: handle.root, mask: null }]);
    assert.equal(handle.runtime.ensureLayoutCurrent().updated, true);
    const frame = handle.renderFrame(16);
    assert.equal(frame.rendered, true, frame.error ? String(frame.error) : 'frame rendered');
    assert.equal(frame.instanceCount, 1);
  } finally {
    handle.dispose();
  }
});
