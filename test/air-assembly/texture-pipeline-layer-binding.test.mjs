import test from 'node:test';
import assert from 'node:assert/strict';

import { createAssemblyTexturePipeline } from '../../src/air-assembly/texture-pipeline.mjs';
import { IMAGE_PAGE_BASE } from '../../src/air-assembly/image-resources.mjs';

// Layer-binding correspondence (M1386): distinct image resources A, B, C must
// stay bound to their own textures by page / canonical URL / source identity.
// The classic failure this pins against is index-after-filter zipping: drop
// the failed resource B from the list, then pair the surviving textures
// [A, C] with the original slots [0, 1] so C silently renders with B's
// texture (wrong background layer / icon neighbor). Every assertion below
// verifies correspondence by resource identity (the tag recorded at upload
// time, the entry's src/key, and the per-page handle), never by position in
// a filtered array. Pure Node: fake texture manager + injected decoders.

function fakeManager({ failTags = new Set() } = {}) {
  let seq = 1;
  const created = new Map();
  const handles = new Map();
  return {
    created,
    tagOf(texId) {
      return created.get(texId)?.tag ?? null;
    },
    createTexture(opts) {
      const tag = opts.source?.id ?? (opts.data ? `data:${opts.data[0]}` : 'none');
      if (failTags.has(tag)) throw new Error(`upload boom ${tag}`);
      const texId = seq;
      seq += 1;
      created.set(texId, { texId, opts, tag });
      return texId;
    },
    release(texId) {
      return created.delete(texId);
    },
    getTextureHandle(texId) {
      if (!handles.has(texId)) handles.set(texId, { texId });
      return handles.get(texId);
    },
    updateSubTexture() {
      return true;
    },
  };
}

function decodeKeyOf(url) {
  const u = String(url);
  if (u.endsWith('a.png')) return 'a';
  if (u.endsWith('b.png')) return 'b';
  if (u.endsWith('c.png')) return 'c';
  return u;
}

test('sync createImageTexture binds A/B/C to their own textures by page and URL', () => {
  const manager = fakeManager();
  const pipeline = createAssemblyTexturePipeline({ gl: {}, manager });
  const pages = {
    a: IMAGE_PAGE_BASE + 0,
    b: IMAGE_PAGE_BASE + 1,
    c: IMAGE_PAGE_BASE + 2,
  };
  const entries = {
    a: pipeline.createImageTexture({ page: pages.a, width: 4, height: 4, src: 'layers/a.png', source: { id: 'A' } }),
    b: pipeline.createImageTexture({ page: pages.b, width: 4, height: 4, src: 'layers/b.png', source: { id: 'B' } }),
    c: pipeline.createImageTexture({ page: pages.c, width: 4, height: 4, src: 'layers/c.png', source: { id: 'C' } }),
  };

  assert.equal(manager.tagOf(entries.a.texId), 'A');
  assert.equal(manager.tagOf(entries.b.texId), 'B');
  assert.equal(manager.tagOf(entries.c.texId), 'C');
  assert.equal(new Set([entries.a.texId, entries.b.texId, entries.c.texId]).size, 3, 'three distinct GPU textures');
  assert.ok(entries.a.src.endsWith('a.png'));
  assert.ok(entries.c.src.endsWith('c.png'));
  assert.notEqual(entries.a.resourceKey, entries.c.resourceKey, 'resource keys differ per URL');

  for (const key of ['a', 'b', 'c']) {
    assert.equal(pipeline.getTexture(pages[key])?.texId, entries[key].texId, `page for ${key} resolves its own handle`);
    assert.equal(pipeline.textures(pages[key])?.texId, entries[key].texId);
  }

  // URL-keyed lookup resolves to the same record/page, not a positional neighbor.
  const byUrlC = pipeline.getImageTextureEntry('layers/c.png');
  assert.equal(byUrlC?.texId, entries.c.texId);
  assert.equal(byUrlC?.page, pages.c);
  const byUrlA = pipeline.getImageTextureEntry('layers/a.png');
  assert.equal(byUrlA?.texId, entries.a.texId);
  assert.equal(byUrlA?.page, pages.a);
  pipeline.dispose();
});

test('sync createImageTexture: failed upload of middle resource B leaves C bound to C, B page unbound', () => {
  const manager = fakeManager({ failTags: new Set(['B']) });
  const pipeline = createAssemblyTexturePipeline({ gl: {}, manager });
  const pA = IMAGE_PAGE_BASE + 10;
  const pB = IMAGE_PAGE_BASE + 11;
  const pC = IMAGE_PAGE_BASE + 12;

  const eA = pipeline.createImageTexture({ page: pA, width: 4, height: 4, src: 'a.png', source: { id: 'A' } });
  assert.throws(
    () => pipeline.createImageTexture({ page: pB, width: 4, height: 4, src: 'b.png', source: { id: 'B' } }),
    /upload boom B/,
  );
  const eC = pipeline.createImageTexture({ page: pC, width: 4, height: 4, src: 'c.png', source: { id: 'C' } });

  // The index-after-filter bug would give C the texture uploaded for the
  // slot after A (B's intended slot) or A's texture; C must carry tag C.
  assert.equal(manager.tagOf(eC.texId), 'C');
  assert.equal(manager.tagOf(eA.texId), 'A');
  assert.equal(pipeline.getTexture(pB), null, 'failed resource page stays unbound');
  assert.equal(pipeline.getTexture(pC)?.texId, eC.texId);
  assert.equal(pipeline.getTexture(pA)?.texId, eA.texId);
  assert.equal(pipeline.getImageTextureEntry('b.png'), null, 'failed URL has no live record');
  pipeline.dispose();
});

test('async loadImageTexture A/B/C out of order with B rejected: C binds C texture, never B slot', async () => {
  const deferreds = new Map();
  const decodeImage = (url) => {
    const key = decodeKeyOf(url);
    return new Promise((resolve, reject) => {
      deferreds.set(key, { resolve, reject });
    });
  };
  const manager = fakeManager();
  const pipeline = createAssemblyTexturePipeline({ gl: {}, manager, decodeImage });
  const pA = IMAGE_PAGE_BASE + 20;
  const pB = IMAGE_PAGE_BASE + 21;
  const pC = IMAGE_PAGE_BASE + 22;

  const pending = [
    pipeline.loadImageTexture({ page: pA, src: 'a.png' }),
    pipeline.loadImageTexture({ page: pB, src: 'b.png' }),
    pipeline.loadImageTexture({ page: pC, src: 'c.png' }),
  ];

  // Complete in reverse order: C first, B rejects, A last. Completion order
  // must not influence which texture each page binds.
  deferreds.get('c').resolve({ source: { id: 'C' }, width: 4, height: 4 });
  deferreds.get('b').reject(new Error('decode boom b'));
  deferreds.get('a').resolve({ source: { id: 'A' }, width: 4, height: 4 });

  const settled = await Promise.allSettled(pending);
  assert.equal(settled[0].status, 'fulfilled');
  assert.equal(settled[1].status, 'rejected');
  assert.equal(settled[2].status, 'fulfilled');

  const eA = settled[0].value;
  const eC = settled[2].value;
  assert.equal(manager.tagOf(eA.texId), 'A', 'A result carries A pixels');
  assert.equal(manager.tagOf(eC.texId), 'C', 'C result carries C pixels, not a shifted B/A texture');
  assert.notEqual(eA.texId, eC.texId);
  assert.equal(eA.page, pA);
  assert.equal(eC.page, pC);

  assert.equal(pipeline.getTexture(pA)?.texId, eA.texId);
  assert.equal(pipeline.getTexture(pC)?.texId, eC.texId);
  assert.equal(pipeline.getTexture(pB), null, 'rejected B page stays unbound');
  assert.equal(manager.tagOf(pipeline.getTexture(pC)?.texId), 'C');
  pipeline.dispose();
});

test('async loadImageTexture with failed middle spec: neighbors keep their own bindings', async () => {
  const manager = fakeManager();
  const pipeline = createAssemblyTexturePipeline({ gl: {}, manager });
  const pA = IMAGE_PAGE_BASE + 40;
  const pB = IMAGE_PAGE_BASE + 41;
  const pC = IMAGE_PAGE_BASE + 42;

  const settled = await Promise.allSettled([
    pipeline.loadImageTexture({ page: pA, src: 'a.png', source: { id: 'A' }, width: 4, height: 4 }),
    pipeline.loadImageTexture({ page: pB, src: 'b.png', failed: true }),
    pipeline.loadImageTexture({ page: pC, src: 'c.png', source: { id: 'C' }, width: 4, height: 4 }),
  ]);

  assert.equal(settled[0].status, 'fulfilled');
  assert.equal(settled[1].status, 'rejected');
  assert.equal(settled[2].status, 'fulfilled');
  assert.equal(manager.tagOf(settled[0].value.texId), 'A');
  assert.equal(manager.tagOf(settled[2].value.texId), 'C', 'C binds C after filtering failed B out of the batch');
  assert.equal(pipeline.getTexture(pB), null);
  assert.equal(pipeline.getTexture(pC)?.texId, settled[2].value.texId);
  pipeline.dispose();
});

test('releasing middle layer B does not shift C onto a neighbor texture', () => {
  const manager = fakeManager();
  const pipeline = createAssemblyTexturePipeline({ gl: {}, manager });
  const pA = IMAGE_PAGE_BASE + 50;
  const pB = IMAGE_PAGE_BASE + 51;
  const pC = IMAGE_PAGE_BASE + 52;
  const eA = pipeline.createImageTexture({ page: pA, width: 4, height: 4, src: 'a.png', source: { id: 'A' } });
  pipeline.createImageTexture({ page: pB, width: 4, height: 4, src: 'b.png', source: { id: 'B' } });
  const eC = pipeline.createImageTexture({ page: pC, width: 4, height: 4, src: 'c.png', source: { id: 'C' } });
  const handleCBefore = pipeline.getTexture(pC);

  assert.equal(pipeline.releaseImageTexture(pB), true);

  assert.equal(pipeline.getTexture(pB), null);
  assert.equal(pipeline.getTexture(pC), handleCBefore, 'C handle unchanged after B release');
  assert.equal(manager.tagOf(pipeline.getTexture(pC)?.texId), 'C');
  assert.equal(pipeline.getTexture(pA)?.texId, eA.texId);
  assert.equal(eC.texId !== eA.texId, true);
  pipeline.dispose();
});

test('externalTextures sparse bindings keep holes: page 1 stays null, page 2 keeps its own handle', () => {
  const manager = fakeManager();
  const hA = { handle: 'A' };
  const hC = { handle: 'C' };

  const withNull = createAssemblyTexturePipeline({
    gl: {},
    manager,
    externalTextures: [hA, null, hC],
  });
  assert.equal(withNull.getTexture(0), hA);
  assert.equal(withNull.getTexture(1), null, 'null slot is a hole, not a shift');
  assert.equal(withNull.getTexture(2), hC, 'C handle stays at index 2 after the hole');
  assert.equal(withNull.textures(2), hC);
  withNull.dispose();

  const sparse = [];
  sparse[0] = hA;
  sparse[2] = hC;
  const withHoles = createAssemblyTexturePipeline({
    gl: {},
    manager,
    externalTextures: sparse,
  });
  assert.equal(withHoles.getTexture(0), hA);
  assert.equal(withHoles.getTexture(1), null);
  assert.equal(withHoles.getTexture(2), hC);
  withHoles.dispose();
});

test('glyph atlas sync: missing middle page data does not shift later page handles', () => {
  const manager = fakeManager();
  const pages = [
    { pageIndex: 0, width: 4, height: 4, format: 'r8', data: new Uint8Array(16).fill(1) },
    { pageIndex: 1, width: 4, height: 4, format: 'r8', data: null },
    { pageIndex: 2, width: 4, height: 4, format: 'r8', data: new Uint8Array(16).fill(3) },
  ];
  const pipeline = createAssemblyTexturePipeline({
    gl: {},
    manager,
    atlas: { getPages: () => pages },
  });

  const { textures } = pipeline.sync();
  const h0 = textures(0);
  const h2 = textures(2);
  assert.ok(h0, 'page 0 has a handle');
  assert.equal(textures(1), undefined, 'page without pixel data has no handle');
  assert.ok(h2, 'page 2 still has a handle after the gap');
  assert.notEqual(h2, h0, 'page 2 handle is its own texture, not page 0 shifted');
  assert.equal(manager.created.size, 2, 'only pages with data uploaded textures');
  pipeline.dispose();
});
