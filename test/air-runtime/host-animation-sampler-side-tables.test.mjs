// M419 S3b-B1: host-animation-sampler accepts kernel-decoded style side tables
// (12 typed tables + decoded string pools) without rejecting pool fields.
//
// Regression coverage:
//   - plain 12-array side tables (JS resolver shape) keep working;
//   - kernel-decoded containers carrying string pools (resources /
//     fontFamilies / keyframes / properties / gridLineNames) are accepted and
//     produce the same sample contract as the plain container;
//   - the explicit `{ tables, stringPools }` wrapper form stays equivalent;
//   - partially-pooled containers are accepted;
//   - malformed containers (no tables) still fail closed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { SIDE_TABLE_KIND } from '../../src/air-contracts/style-side-tables-core.mjs';
import { createAnimKernelAdapter } from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { createHostAnimationSampler } from '../../src/air-runtime/host-animation-sampler.mjs';

const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const V3_CORE = instantiate(V3_WASM);

function emptyTables() {
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = [];
  return tables;
}

function withSampler(fn) {
  const adapter = createAnimKernelAdapter({ core: V3_CORE });
  const sampler = createHostAnimationSampler({ core: V3_CORE });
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
