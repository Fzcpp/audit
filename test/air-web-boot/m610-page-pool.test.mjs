import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { IMAGE_PAGE_BASE } from '../../src/air-assembly/image-resources.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  utf8Bytes,
} from './helpers.mjs';

const BASE = 'https://games.test/game/index.html';
const BOOT_PAGE_BASE = IMAGE_PAGE_BASE + 0x10000;

async function flushAsync(turns = 12) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function bytesResponse(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : utf8Bytes(String(bytes));
  const copy = view.slice();
  return {
    ok: true,
    status: 200,
    arrayBuffer: () => Promise.resolve(copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)),
  };
}

// Recording texture pipeline mirroring the real assembly pipeline contract:
// createImageTexture registers page -> entry and returns the EXISTING entry for an
// already-registered page, getTexture resolves the binding, and (only when
// `releaseHook` is set) releaseImageTexture deletes it. A missing release hook
// models today's createAssemblyTexturePipeline: no per-page release at all.
function createRecordingPipeline(options = {}) {
  const entries = new Map();
  const calls = { create: [], release: [] };
  const pipeline = {
    entries,
    calls,
    createImageTexture(spec) {
      calls.create.push({ ...spec });
      const existing = entries.get(spec.page);
      if (existing) return existing;
      const entry = { page: spec.page, width: spec.width, height: spec.height, texId: entries.size + 1 };
      entries.set(spec.page, entry);
      return entry;
    },
    getTexture(page) {
      const entry = entries.get(page);
      return entry ? { handle: entry.texId } : null;
    },
  };
  if (options.releaseHook === true) {
    pipeline.releaseImageTexture = (page) => {
      calls.release.push(page);
      return entries.delete(page);
    };
  }
  return pipeline;
}

function createPoolBoot({ html, pipeline }) {
  const env = createFakeEnv().env;
  env.fetch = () => Promise.resolve(bytesResponse(new Uint8Array([1, 2, 3])));
  env.decodeImage = (input) => Promise.resolve({ image: { id: String(input) }, width: 8, height: 8 });
  const inner = createStubAssemblyFactory();
  const createAssembly = async (assemblyOptions) => {
    const handle = await inner(assemblyOptions);
    handle.textureManager = pipeline;
    return handle;
  };
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html,
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly },
    },
  });
  return { boot, env };
}

function texturesOf(boot) {
  return boot.getDiagnostics().imageResources.textures;
}

test('m610: pruned doc image page is reused after pipeline-confirmed release', async () => {
  const pipeline = createRecordingPipeline({ releaseHook: true });
  const html = '<html><body><img id="a" src="a.png"><img id="b" src="b.png"></body></html>';
  const { boot } = createPoolBoot({ html, pipeline });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    const aRes = boot.resourceMap.get('a.png');
    const bRes = boot.resourceMap.get('b.png');
    assert.ok(aRes && bRes);
    // Allocation order follows the live-src set iteration; capture the actual
    // pages instead of assuming a.png is allocated first.
    const aPage = aRes.page;
    assert.equal(aPage >= BOOT_PAGE_BASE, true);
    assert.notEqual(aPage, bRes.page);
    assert.equal(texturesOf(boot).pages, 2, 'two live boot pages');

    // src churn: a.png -> c.png. The a.png keys are pruned, its page released.
    boot.doc.getElementById('a').setAttribute('src', 'c.png');
    await flushAsync();
    assert.equal(boot.render(32).rendered, true);
    assert.equal(boot.resourceMap.has('a.png'), false);
    const cRes = boot.resourceMap.get('c.png');
    assert.ok(cRes, 'replacement image synced');
    assert.equal(cRes.page, aPage, 'released page reused by the replacement image');
    assert.equal(aRes.page, null, 'released resource stamp cleared fail-closed');
    assert.equal(pipeline.calls.release.includes(aPage), true, 'pipeline release hook called');
    const tex = texturesOf(boot);
    assert.equal(tex.pages, 2, 'live page count bounded after churn');
    assert.equal(tex.reused >= 1, true, 'pool reuse counted');
    assert.equal(tex.highWater, 2, 'no fresh page minted for the churned image');
    assert.equal(tex.poolRetired, 0);
    assert.equal(pipeline.entries.size, 2, 'pipeline registry holds only live pages');
    // Distinct live resources never share a page.
    assert.notEqual(cRes.page, bRes.page);
  } finally {
    boot.dispose();
  }
});

test('m610: without a pipeline release hook the pruned page is retired, never reused', async () => {
  const pipeline = createRecordingPipeline({ releaseHook: false });
  const html = '<html><body><img id="a" src="a.png"></body></html>';
  const { boot } = createPoolBoot({ html, pipeline });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    const aRes = boot.resourceMap.get('a.png');
    assert.equal(aRes.page, BOOT_PAGE_BASE);

    boot.doc.getElementById('a').setAttribute('src', 'c.png');
    await flushAsync();
    assert.equal(boot.render(32).rendered, true);
    const cRes = boot.resourceMap.get('c.png');
    assert.ok(cRes);
    assert.notEqual(cRes.page, BOOT_PAGE_BASE, 'page still bound in the pipeline is never reused');
    assert.equal(cRes.page, BOOT_PAGE_BASE + 1, 'fresh page minted instead');
    assert.equal(aRes.page, null, 'stale stamp cleared so a returning src cannot resurrect it');
    const tex = texturesOf(boot);
    assert.equal(tex.pages, 1, 'only the live page remains counted');
    assert.equal(tex.poolRetired, 1, 'unreleased page retired');
    assert.equal(tex.reused, 0);
    assert.equal(pipeline.entries.has(BOOT_PAGE_BASE), true, 'pipeline keeps the retired binding (existing-entry semantics)');
    assert.equal(pipeline.entries.get(BOOT_PAGE_BASE).page, BOOT_PAGE_BASE);
  } finally {
    boot.dispose();
  }
});

test('m610: page survives until its last alias key is pruned (refcounted raw + resolved keys)', async () => {
  const pipeline = createRecordingPipeline({ releaseHook: true });
  const html = '<html><body><img id="a" src="a.png"></body></html>';
  const { boot } = createPoolBoot({ html, pipeline });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    const res = boot.resourceMap.get('a.png');
    const resolved = 'https://games.test/game/a.png';
    assert.equal(boot.resourceMap.get(resolved), res, 'raw and resolved keys share one resource');
    assert.equal(res.page, BOOT_PAGE_BASE);

    // Re-point the img: both keys prune in the same sync; the page must be
    // released exactly once, after the last key reference drops.
    boot.doc.getElementById('a').setAttribute('src', 'b.png');
    await flushAsync();
    assert.equal(boot.render(32).rendered, true);
    assert.equal(boot.resourceMap.has('a.png'), false);
    assert.equal(boot.resourceMap.has(resolved), false);
    assert.deepEqual(
      pipeline.calls.release.filter((page) => page === BOOT_PAGE_BASE),
      [BOOT_PAGE_BASE],
      'shared-alias page released exactly once',
    );
    assert.equal(boot.resourceMap.get('b.png').page, BOOT_PAGE_BASE, 'replacement reuses the released page');
  } finally {
    boot.dispose();
  }
});

test('m610: shared-alias resource page is released exactly once on prune (idempotent double-seen)', async () => {
  const pipeline = createRecordingPipeline({ releaseHook: true });
  const html = '<html><body><img id="a" src="a.png"></body></html>';
  const { boot } = createPoolBoot({ html, pipeline });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    const res = boot.resourceMap.get('a.png');
    const stolenPage = res.page;
    // Simulate foreign code restamping the resource record: boot must not treat
    // the page as owned by this resource at prune time... the resource object is
    // shared, so ownership is by identity: the page map must still point at it.
    // Instead verify the safe direction: after prune+release, a late duplicate
    // release attempt (stamp already cleared) is a no-op.
    boot.doc.getElementById('a').setAttribute('src', 'b.png');
    await flushAsync();
    assert.equal(boot.render(32).rendered, true);
    assert.equal(res.page, null);
    assert.deepEqual(
      pipeline.calls.release.filter((page) => page === stolenPage),
      [stolenPage],
      'page released exactly once even though the resource was seen twice (raw + alias keys)',
    );
    const tex = texturesOf(boot);
    assert.equal(tex.pages, 1);
    assert.equal(pipeline.entries.size, 1);
  } finally {
    boot.dispose();
  }
});

test('m610: 500-img churn keeps live pages and pipeline registry bounded', async () => {
  const pipeline = createRecordingPipeline({ releaseHook: true });
  const imgs = [];
  for (let i = 0; i < 500; i += 1) imgs.push(`<img id="im${i}" src="g0-${i}.png">`);
  const html = `<html><body>${imgs.join('')}</body></html>`;
  const { boot } = createPoolBoot({ html, pipeline });
  try {
    await boot.init();
    await flushAsync(24);
    assert.equal(boot.render(16).rendered, true);
    await flushAsync();
    let tex = texturesOf(boot);
    assert.equal(tex.pages, 500, '500 live boot pages after first sync');
    assert.equal(tex.highWater, 500);
    assert.equal(pipeline.entries.size, 500);
    const firstPages = new Set();
    for (let i = 0; i < 500; i += 1) {
      const res = boot.resourceMap.get(`g0-${i}.png`);
      assert.ok(res, `g0-${i}.png synced`);
      firstPages.add(res.page);
    }
    assert.equal(firstPages.size, 500, 'no two live resources share a page');

    // Churn round 1: every src rotates to a fresh batch.
    for (let i = 0; i < 500; i += 1) boot.doc.getElementById(`im${i}`).setAttribute('src', `g1-${i}.png`);
    await flushAsync(24);
    assert.equal(boot.render(32).rendered, true);
    tex = texturesOf(boot);
    assert.equal(tex.pages, 500, 'live pages bounded after churn round 1');
    assert.equal(tex.highWater, 500, 'churn minted no fresh pages');
    assert.equal(pipeline.entries.size, 500, 'pipeline registry bounded after churn round 1');
    assert.equal(boot.resourceMap.has('g0-0.png'), false, 'stale batch pruned');

    // Churn round 2 + a render between rounds to force further sync passes.
    for (let i = 0; i < 500; i += 1) boot.doc.getElementById(`im${i}`).setAttribute('src', `g2-${i}.png`);
    await flushAsync(24);
    assert.equal(boot.render(48).rendered, true);
    tex = texturesOf(boot);
    assert.equal(tex.pages, 500, 'live pages bounded after churn round 2');
    assert.equal(tex.highWater, 500, 'high-water stable across churn rounds');
    assert.equal(tex.reused >= 1000, true, 'churned uploads served from the reuse pool');
    assert.equal(tex.poolRetired, 0);
    assert.equal(pipeline.entries.size, 500);
    const livePages = new Set();
    for (let i = 0; i < 500; i += 1) {
      const res = boot.resourceMap.get(`g2-${i}.png`);
      assert.ok(res, `g2-${i}.png synced`);
      livePages.add(res.page);
      assert.equal(pipeline.entries.has(res.page), true, 'live page bound in pipeline');
    }
    assert.equal(livePages.size, 500, 'no two live resources share a page after churn');
  } finally {
    boot.dispose();
  }
});

test('m610: 500-img churn without pipeline release retires pages but never binds stale textures', async () => {
  const pipeline = createRecordingPipeline({ releaseHook: false });
  const imgs = [];
  for (let i = 0; i < 500; i += 1) imgs.push(`<img id="im${i}" src="h0-${i}.png">`);
  const html = `<html><body>${imgs.join('')}</body></html>`;
  const { boot } = createPoolBoot({ html, pipeline });
  try {
    await boot.init();
    await flushAsync(24);
    assert.equal(boot.render(16).rendered, true);
    let tex = texturesOf(boot);
    assert.equal(tex.pages, 500);
    assert.equal(tex.highWater, 500);

    for (let i = 0; i < 500; i += 1) boot.doc.getElementById(`im${i}`).setAttribute('src', `h1-${i}.png`);
    await flushAsync(24);
    assert.equal(boot.render(32).rendered, true);
    tex = texturesOf(boot);
    assert.equal(tex.pages, 500, 'live page count stays bounded');
    assert.equal(tex.reused, 0, 'no reuse while the pipeline cannot release');
    assert.equal(tex.poolRetired, 500, 'every churned page retired, none reused');
    assert.equal(tex.highWater, 1000, 'fresh pages minted; retired pages never handed out');
    // Every live resource is bound to a distinct pipeline entry (no stale binding).
    const livePages = new Set();
    for (let i = 0; i < 500; i += 1) {
      const res = boot.resourceMap.get(`h1-${i}.png`);
      assert.ok(res, `h1-${i}.png synced`);
      assert.equal(res.page >= BOOT_PAGE_BASE + 500, true, 'live pages are the fresh batch');
      livePages.add(res.page);
      assert.equal(pipeline.entries.has(res.page), true);
    }
    assert.equal(livePages.size, 500);
  } finally {
    boot.dispose();
  }
});

test('m610: dispose releases every live boot page through the pipeline hook', async () => {
  const pipeline = createRecordingPipeline({ releaseHook: true });
  const html = '<html><body><img id="a" src="a.png"><img id="b" src="b.png"></body></html>';
  const { boot } = createPoolBoot({ html, pipeline });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    const aRes = boot.resourceMap.get('a.png');
    const bRes = boot.resourceMap.get('b.png');
    assert.equal(texturesOf(boot).pages, 2);
    boot.dispose();
    assert.equal(aRes.page, null, 'dispose clears stamps');
    assert.equal(bRes.page, null);
    assert.deepEqual(
      [...pipeline.calls.release].sort((x, y) => x - y),
      [BOOT_PAGE_BASE, BOOT_PAGE_BASE + 1],
      'dispose released both live pages exactly once',
    );
    assert.equal(pipeline.entries.size, 0, 'pipeline registry empty after dispose release');
  } finally {
    boot.dispose();
  }
});
