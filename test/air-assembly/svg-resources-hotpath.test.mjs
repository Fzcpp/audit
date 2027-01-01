// P3SVGRES M630: parsed svg resource descriptors cached across frames.
// Pure Node (no browser): repeated frame-entry sync() requests reuse a bounded
// per-loader descriptor cache; caller-owned arrays are fresh per call while
// cached descriptor records are frozen; different svg markup / currentColor
// mints distinct cache states; cache size stays within its hard cap.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  createAssemblySvgResources,
} from '../../src/air-assembly/svg-resources.mjs';
import { installSvgCoreForTest } from './real-core-test-helper.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import fs from 'node:fs';

installSvgCoreForTest();

// Kernel-only CSSOM: inline-style signatures route through the inline core
// adapter provider (same bind as svg-resources-size-color.test.mjs).
const SVG_INLINE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  ))),
  {},
).exports;
const SVG_INLINE_CORE_ADAPTER = createInlineCoreAdapter({
  exports: SVG_INLINE_CORE_EXPORTS,
  memory: SVG_INLINE_CORE_EXPORTS.memory,
});
const priorInlineProvider = getInlineCoreAdapterProvider();
setInlineCoreAdapterProvider(SVG_INLINE_CORE_ADAPTER);
test.after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
});

function buildLoader(html) {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = html;
  doc.body.appendChild(host);
  const decoded = [];
  const pipeline = {
    created: [],
    createImageTexture(spec) { this.created.push(spec); return spec; },
  };
  const decodeImage = async (src, meta) => {
    decoded.push({ src, meta });
    return { image: `img:${decoded.length}`, width: meta.width, height: meta.height };
  };
  const loader = createAssemblySvgResources({
    doc,
    texturePipeline: pipeline,
    decodeImage,
  });
  return { doc, host, decoded, pipeline, loader };
}

test('P3SVGRES: 30 identical frame syncs reuse one cached descriptor state', async () => {
  const { loader } = buildLoader(
    '<svg viewBox="0 0 24 24"><path d="M1 1h5" fill="#f00"/></svg>'
      + '<svg viewBox="0 0 32 32"><path d="M2 2h6" fill="#0f0"/></svg>',
  );
  try {
    const first = await loader.load();
    assert.equal(first.ok, true);
    const statsBefore = loader.descriptorCacheStats();
    assert.equal(statsBefore.maxEntries, 128, 'hard cap exposed');
    assert.equal(statsBefore.size, 1, 'one stable doc = one cached state');
    const missesAfterLoad = statsBefore.misses;

    let reference = null;
    for (let i = 0; i < 30; i += 1) {
      const summary = loader.sync();
      assert.equal(summary.ok, true);
      assert.equal(summary.pending, 0);
      assert.equal(summary.ready, 2);
      assert.equal(summary.error, 0);
      assert.equal(summary.entries.length, 2);
      const projected = summary.entries.map((e) => ({ ...e }));
      if (reference === null) {
        reference = projected;
        assert.ok(Object.isFrozen(summary.entries[0]),
          'cached descriptor records are frozen');
      } else {
        assert.deepEqual(projected, reference, `frame ${i} descriptors stable`);
      }
      // Cached records are frozen; the returned array is caller-owned, so
      // mutating it must never poison the cache.
      assert.throws(() => { summary.entries[0].key = 'tampered'; }, TypeError,
        'cached descriptor records are frozen');
      summary.entries.length = 0;
      summary.entries.push({ key: 'injected' });
    }
    const again = loader.sync();
    assert.deepEqual(again.entries.map((e) => ({ ...e })), reference,
      'caller mutation of the returned array does not leak into cache');
    assert.equal(again.entries.length, 2);

    const stats = loader.descriptorCacheStats();
    assert.equal(stats.size, 1, 'no new cache states from identical frames');
    assert.equal(stats.misses, missesAfterLoad, 'no re-parse misses after warm');
    assert.ok(stats.hits >= 31, `expected >=31 cache hits, got ${stats.hits}`);
  } finally {
    loader.dispose();
  }
});

test('P3SVGRES: different svg content and currentColor produce independent cache states', async () => {
  const { loader } = buildLoader(
    '<svg viewBox="0 0 24 24" style="color:#111111"><path d="M1 1h5" fill="currentColor"/></svg>'
      + '<svg viewBox="0 0 24 24" style="color:#222222"><path d="M1 1h5" fill="currentColor"/></svg>'
      + '<svg viewBox="0 0 24 24"><path d="M3 3h9" fill="#333333"/></svg>',
  );
  try {
    const loaded = await loader.load();
    assert.equal(loaded.ok, true);
    assert.equal(loaded.entries.length, 3);
    const keys = loaded.entries.map((e) => e.key);
    assert.equal(new Set(keys).size, 3, 'each svg/color keeps its own key');
    const byKey = new Map(loaded.entries.map((e) => [e.key, e]));
    assert.equal(byKey.get(keys[0]).status, 'ready');
    assert.equal(byKey.get(keys[0]).width, 24);
    assert.equal(byKey.get(keys[0]).height, 24);

    const baseStats = loader.descriptorCacheStats();
    assert.equal(baseStats.size, 1);

    // currentColor change on one svg re-registers a new entry and therefore
    // a new cache state; the other svgs keep their descriptors untouched.
    const svgNodes = [...loader.registry.entries.values()].map((e) => e.node);
    svgNodes[0].setAttribute('style', 'color:#444444');
    loader.registry.markDirty(svgNodes[0]);
    await loader.load();
    const afterDirty = loader.sync();
    assert.equal(afterDirty.ok, true);
    assert.equal(afterDirty.entries.length, 3);
    const changed = afterDirty.entries.find((e) => !keys.includes(e.key));
    assert.ok(changed, 'recolored currentColor svg minted a new descriptor key');
    for (const stale of keys.slice(1)) {
      assert.ok(afterDirty.entries.some((e) => e.key === stale),
        'untouched svgs keep their original descriptors');
    }
    const statsAfter = loader.descriptorCacheStats();
    assert.ok(statsAfter.size >= 2, 'recolor produced a distinct cache state');
    assert.ok(statsAfter.misses > baseStats.misses);

    // Repeating the new state hits the cache again.
    const misses = statsAfter.misses;
    for (let i = 0; i < 10; i += 1) loader.sync();
    assert.equal(loader.descriptorCacheStats().misses, misses);
  } finally {
    loader.dispose();
  }
});

test('P3SVGRES: descriptor cache size stays bounded under svg content churn', async () => {
  const { loader } = buildLoader(
    '<svg viewBox="0 0 24 24"><path d="M1 1h5" fill="#f00"/></svg>',
  );
  try {
    await loader.load();
    const svgNode = [...loader.registry.entries.values()][0].node;
    assert.equal(loader.descriptorCacheStats().size, 1);
    for (let i = 0; i < 160; i += 1) {
      // Each data-attr change is a silent subtree mutation: refresh() bumps
      // the entry version and re-registers a new key => new cache state.
      svgNode.setAttribute('data-frame', String(i));
      const synced = loader.sync();
      await Promise.all(synced.pendingPromises);
      loader.sync();
    }
    const stats = loader.descriptorCacheStats();
    assert.equal(stats.maxEntries, 128);
    assert.ok(stats.size <= stats.maxEntries,
      `cache size ${stats.size} must not exceed ${stats.maxEntries}`);
    assert.ok(stats.misses > 128, `expected churn misses, got ${stats.misses}`);
    // The final stable state is cached: repeated frames hit without misses.
    const missesBefore = stats.misses;
    for (let i = 0; i < 10; i += 1) loader.sync();
    const settled = loader.descriptorCacheStats();
    assert.equal(settled.misses, missesBefore, 'stable frames add no misses');
    assert.ok(settled.hits > stats.hits, 'stable frames hit the cache');
    assert.ok(settled.size <= settled.maxEntries);
  } finally {
    loader.dispose();
  }
});

test('P3SVGRES: descriptorCacheStats is non-enumerable and dispose clears the cache', async () => {
  const { loader } = buildLoader(
    '<svg viewBox="0 0 24 24"><path d="M1 1h5" fill="#f00"/></svg>',
  );
  try {
    await loader.load();
    loader.sync();
    assert.equal(Object.prototype.propertyIsEnumerable.call(loader, 'descriptorCacheStats'), false);
    assert.ok(!Object.keys(loader).includes('descriptorCacheStats'),
      'existing facade key surface unchanged');
    assert.equal(loader.descriptorCacheStats().size, 1);
    loader.dispose();
    assert.equal(loader.descriptorCacheStats().size, 0, 'dispose clears cached descriptors');
    assert.equal(loader.descriptorCacheStats().hits, 0);
  } finally {
    loader.dispose();
  }
});
