import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createGlyphAtlas } from '../../src/air-font/glyph-atlas.mjs';
import { invalidateAtlasContent, trackAtlasMutations } from '../../src/air-assembly/atlas-tracker.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createAir1RuntimeAssembly as createRealAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { createAssemblyTexturePipeline } from '../../src/air-assembly/texture-pipeline.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  replayGpuTextures,
  readGpuR8Region,
  readCpuR8Region,
  countNonZeroBytes,
  countRegionMismatches,
  decodeNewInstances,
} from './helpers.mjs';

const CORE_V5_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
let coreModuleCache = null;
function kernelCoreBinding() {
  if (coreModuleCache === null) coreModuleCache = new WebAssembly.Module(fs.readFileSync(CORE_V5_URL));
  const instance = new WebAssembly.Instance(coreModuleCache, {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

const DEFAULT_FONT_ASSET_CACHE = new Map();
function collectCodePoints(sources) {
  const seen = new Set();
  for (let cp = 0x20; cp <= 0x7e; cp += 1) seen.add(cp);
  const addString = (value) => {
    if (typeof value !== 'string') return;
    for (const ch of value) {
      const cp = ch.codePointAt(0);
      if (!Number.isInteger(cp) || cp < 0x20 || (cp >= 0xd800 && cp <= 0xdfff)) continue;
      seen.add(cp);
    }
  };
  for (const source of sources) {
    if (Array.isArray(source)) {
      for (const item of source) addString(item);
    } else if (typeof source === 'string') {
      addString(source);
    } else if (source && typeof source === 'object') {
      try {
        addString(JSON.stringify(source));
      } catch {
        // ignore unserializable documents
      }
    }
  }
  return Array.from(seen).sort((a, b) => a - b);
}

function defaultTestFontAssetFor(sources) {
  const codePoints = collectCodePoints(sources);
  if (codePoints.length === 0) return null;
  const key = codePoints.join(',');
  let bytes = DEFAULT_FONT_ASSET_CACHE.get(key);
  if (!bytes) {
    bytes = encodeFontAsset({
      version: 2,
      unitsPerEm: 1000,
      fontSizePx: 1000,
      ascenderUnits: 800,
      descenderUnits: 200,
      lineGapUnits: 0,
      faceIndex: 0,
      fontHash: 0x05ec1735,
      codePoints,
      advancesUnits: codePoints.map(() => 500),
    });
    DEFAULT_FONT_ASSET_CACHE.set(key, bytes);
  }
  return bytes;
}

function collectInlineStyleTexts(html) {
  const out = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  const source = String(html);
  let match;
  while ((match = re.exec(source)) !== null) out.push(match[1]);
  return out;
}

function shouldInjectDefaultTestFontAsset(options) {
  const hasFontSource = (options.fontAsset !== undefined && options.fontAsset !== null)
    || (options.fontAssets !== undefined && options.fontAssets !== null)
    || (options.fontBytes !== undefined && options.fontBytes !== null)
    || (options.fontFaces !== undefined && options.fontFaces !== null)
    || (options.fontFamilies !== undefined && options.fontFamilies !== null)
    || (options.metricsProvider !== undefined && options.metricsProvider !== null);
  const shaperBytes = options.shaperWasmBytes;
  const hasShaperBytes = shaperBytes !== undefined && shaperBytes !== null
    && (shaperBytes.byteLength === undefined || shaperBytes.byteLength > 0);
  const hasShaperSource = hasShaperBytes
    || (options.shaper !== undefined && options.shaper !== null)
    || (options.shaperExports !== undefined && options.shaperExports !== null);
  return !hasFontSource && hasShaperSource;
}

function createAir1RuntimeAssembly(options = {}) {
  const html = typeof options.html === 'string' ? options.html : '';
  const injected = Array.isArray(options.cssTexts) ? options.cssTexts : [];
  const texts = [...collectInlineStyleTexts(html), ...injected];
  const baked = bakeCssTextsToPrecompiledTable(texts);
  const rest = {};
  for (const key of Object.keys(options)) {
    if (key === 'cssTexts' || key === 'precompiledRules') continue;
    rest[key] = options[key];
  }
  if (rest.unifiedCore === undefined) rest.unifiedCore = kernelCoreBinding();
  if (shouldInjectDefaultTestFontAsset(options)) {
    const asset = defaultTestFontAssetFor([html, texts, options.doc]);
    if (asset) rest.fontAsset = asset;
  }
  return createRealAir1RuntimeAssembly({ ...rest, precompiledRules: baked.bytes });
}

const WASM = readFontShaperWasm();

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

function makeAtlasGlyph(key, codePoint, width, height, fill) {
  const data = new Uint8Array(width * height).fill(fill);
  return {
    key,
    codePoint,
    width,
    height,
    data,
    bearingX: 0,
    baselineY: height,
    advancePx: width,
  };
}

function pageGpuRecord(gl, handle, pageIndex) {
  const glTexture = handle.textureManager.getTexture(pageIndex);
  assert.ok(glTexture, `GL texture handle for page ${pageIndex}`);
  const textures = replayGpuTextures(gl);
  const record = textures.get(glTexture);
  assert.ok(record, 'simulated GPU memory for glyph page texture');
  return record;
}

function assertGpuMatchesCpuPage(gl, handle, pageIndex = 0) {
  const page = handle.atlas.getPages()[pageIndex];
  assert.ok(page, `atlas page ${pageIndex} exists`);
  const record = pageGpuRecord(gl, handle, pageIndex);
  assert.equal(record.width, page.width);
  assert.equal(record.height, page.height);
  assert.equal(record.memory.length, page.data.length, 'GPU texture memory matches r8 page byte size');
  assert.equal(countRegionMismatches(record.memory, page.data), 0, 'GPU page bytes equal CPU atlas page bytes');
  return { page, record };
}

test('adding a glyph to an existing atlas page re-uploads the page texture and syncs GPU pixels (A -> AB)', () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div id="label" style="font-size: 20px; color: #ffffff; width: 200px; height: 40px">A</div>',
  });
  try {
    const first = handle.renderFrame(10);
    assert.equal(first.rendered, true);
    assert.equal(first.drawnGlyphs, 1);
    const infoA = handle.atlas.getGlyph(65);
    assert.ok(infoA, 'glyph A recorded in atlas');
    const firstState = assertGpuMatchesCpuPage(gl, handle, 0);
    const uploadsAfterFirst = firstState.record.uploads;
    assert.equal(uploadsAfterFirst, 1, 'initial page creation uploads once');
    assert.ok(handle.getStats().textures.totalGlyphUploads === 1);
    const coverageA = countNonZeroBytes(readCpuR8Region(firstState.page.data, firstState.page.width, infoA.x, infoA.y, infoA.width, infoA.height));
    assert.ok(coverageA > 0, 'glyph A has non-zero coverage bytes');

    handle.doc.getElementById('label').textContent = 'AB';
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, true);
    assert.equal(second.drawnGlyphs, 2);
    assert.equal(handle.atlas.getGlyph(65).pageIndex, 0);
    const infoB = handle.atlas.getGlyph(66);
    assert.ok(infoB, 'glyph B recorded in atlas');
    assert.equal(infoB.pageIndex, 0, 'glyph B landed on existing page 0');
    const secondState = assertGpuMatchesCpuPage(gl, handle, 0);
    assert.ok(secondState.record.uploads > uploadsAfterFirst, 'texSubImage2D re-upload fired for new glyph on existing page');
    assert.ok(handle.getStats().textures.totalGlyphUploads >= 2);
    const gpuB = readGpuR8Region(secondState.record, infoB.x, infoB.y, infoB.width, infoB.height);
    const cpuB = readCpuR8Region(secondState.page.data, secondState.page.width, infoB.x, infoB.y, infoB.width, infoB.height);
    assert.ok(countNonZeroBytes(gpuB) > 0, 'glyph B GPU rect contains coverage');
    assert.deepEqual(Array.from(gpuB), Array.from(cpuB), 'glyph B GPU rect matches CPU atlas page');
    const gpuA = readGpuR8Region(secondState.record, infoA.x, infoA.y, infoA.width, infoA.height);
    assert.ok(countNonZeroBytes(gpuA) > 0, 'glyph A GPU rect still intact');

    const uploadsBeforeClean = secondState.record.uploads;
    const third = handle.renderFrame(30);
    assert.equal(third.rendered, false);
    assert.equal(third.reason, 'clean');
    assert.equal(pageGpuRecord(gl, handle, 0).uploads, uploadsBeforeClean, 'clean frame does not re-upload');
    const directSync = handle.textureManager.sync();
    assert.equal(directSync.textureUploads, 0, 'unchanged atlas page is not re-uploaded by sync');
  } finally {
    closeHandle(handle);
  }
});

test('atlas.clear() followed by different text repacks page 0 and re-uploads GPU pixels', () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div id="label" style="font-size: 20px; color: #ffffff; width: 200px; height: 40px">A</div>',
  });
  try {
    assert.equal(handle.renderFrame(10).rendered, true);
    const oldPage = handle.atlas.getPages()[0];
    const uploadsBeforeClear = pageGpuRecord(gl, handle, 0).uploads;
    handle.atlas.clear();
    assert.equal(handle.atlas.getStats().pageCount, 0);
    handle.doc.getElementById('label').textContent = 'V';
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, true);
    assert.equal(second.drawnGlyphs, 1);
    const newPage = handle.atlas.getPages()[0];
    assert.ok(newPage);
    assert.notEqual(newPage, oldPage, 'clear() repack allocates a new page object');
    const infoV = handle.atlas.getGlyph(86);
    assert.ok(infoV, 'glyph V recorded after clear');
    const state = assertGpuMatchesCpuPage(gl, handle, 0);
    assert.ok(state.record.uploads > uploadsBeforeClear, 'cleared and repacked page re-uploaded to GPU');
    const gpuV = readGpuR8Region(state.record, infoV.x, infoV.y, infoV.width, infoV.height);
    assert.ok(countNonZeroBytes(gpuV) > 0, 'glyph V GPU rect contains coverage after clear repack');
    assert.deepEqual(
      Array.from(gpuV),
      Array.from(readCpuR8Region(state.page.data, state.page.width, infoV.x, infoV.y, infoV.width, infoV.height)),
    );
    handle.atlas.clear();
    handle.doc.getElementById('label').textContent = 'A';
    const third = handle.renderFrame(30);
    assert.equal(third.rendered, true);
    assertGpuMatchesCpuPage(gl, handle, 0);
  } finally {
    closeHandle(handle);
  }
});

test('evict-lru page eviction refilling the same page buffer triggers a full texture re-upload', () => {
  const gl = createMockGL2({});
  const atlas = createGlyphAtlas({
    maxWidth: 64,
    maxHeight: 64,
    padding: 2,
    maxPages: 1,
    overflowPolicy: 'evict-lru',
  });
  const pipeline = createAssemblyTexturePipeline({ gl, atlas });
  try {
    for (let i = 1; i <= 4; i += 1) {
      const added = atlas.addGlyph(makeAtlasGlyph(`g${i}`, 64 + i, 24, 24, i * 10));
      assert.ok(added, `glyph g${i} added`);
      const synced = pipeline.sync();
      assert.equal(synced.textureUploads, 1, `upload for g${i}`);
    }
    const page = atlas.getPages()[0];
    const handle = pipeline.getTexture(0);
    let textures = replayGpuTextures(gl);
    let record = textures.get(handle);
    assert.equal(record.uploads, 4);
    assert.equal(countRegionMismatches(record.memory, page.data), 0);
    assert.ok(record.memory.includes(10) && record.memory.includes(40), 'all four glyph fills present on GPU');
    assert.equal(pipeline.sync().textureUploads, 0, 'unchanged page sync performs no upload');

    const pageRefBefore = page;
    const dataRefBefore = page.data;
    const evicting = atlas.addGlyph(makeAtlasGlyph('g5', 69, 24, 24, 99));
    assert.ok(evicting, 'g5 placed by evicting the single page');
    assert.equal(atlas.hasGlyph('g1'), false, 'old page glyphs invalidated by eviction');
    assert.equal(atlas.getPages()[0], pageRefBefore, 'page object reused by eviction');
    assert.equal(atlas.getPages()[0].data, dataRefBefore, 'page pixel buffer reused by eviction');
    assert.equal(atlas.hasGlyph('g5'), true);

    const synced = pipeline.sync();
    assert.equal(synced.textureUploads, 1, 'eviction refill triggers re-upload');
    textures = replayGpuTextures(gl);
    record = textures.get(handle);
    assert.equal(record.uploads, 5);
    assert.equal(countRegionMismatches(record.memory, page.data), 0, 'GPU matches repacked page buffer');
    assert.equal(countNonZeroBytes(record.memory), 24 * 24, 'only g5 coverage remains on GPU');
    assert.equal(record.memory.includes(10), false, 'evicted glyph fill removed from GPU');
    assert.equal(record.memory.includes(40), false, 'evicted glyph fill removed from GPU');
    assert.ok(record.memory.includes(99), 'new glyph fill present on GPU');
    assert.equal(pipeline.sync().textureUploads, 0, 'second unchanged sync performs no upload');
  } finally {
    pipeline.dispose();
  }
});

test('in-place pixel overwrite requires explicit invalidation, then re-hashes and uploads', () => {
  const gl = createMockGL2({});
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, maxPages: 1 });
  const pipeline = createAssemblyTexturePipeline({ gl, atlas });
  try {
    assert.ok(atlas.addGlyph(makeAtlasGlyph('only', 65, 20, 20, 5)));
    assert.equal(pipeline.sync().textureUploads, 1);
    const page = atlas.getPages()[0];
    assert.equal(pipeline.sync().textureUploads, 0);
    // Same page object, same glyphCount, same shelf; only pixel bytes change in place.
    const hashesBeforeRaw = pipeline.getStats().contentHashes;
    page.data.fill(200);
    assert.equal(pipeline.sync().textureUploads, 0, 'raw out-of-band pixel edits are ignored until invalidated');
    assert.equal(pipeline.getStats().contentHashes, hashesBeforeRaw, 'uninvalidated raw edits trigger no hashing');
    invalidateAtlasContent(atlas, page);
    const directUpload = pipeline.sync();
    assert.equal(directUpload.textureUploads, 1, 'explicit invalidation re-hashes and uploads changed pixels');
    assert.equal(pipeline.getStats().contentHashes, hashesBeforeRaw + 1, 'invalidated page re-hashed once');
    const record = replayGpuTextures(gl).get(pipeline.getTexture(0));
    assert.equal(countRegionMismatches(record.memory, page.data), 0);
    assert.equal(countNonZeroBytes(record.memory), page.width * page.height);
    assert.equal(pipeline.sync().textureUploads, 0);
  } finally {
    pipeline.dispose();
  }
});

test('atlas mutation tracker hashes and uploads only pages whose content changed', () => {
  const gl = createMockGL2({});
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, maxPages: 4 });
  const pipeline = createAssemblyTexturePipeline({ gl, atlas });
  try {
    for (let i = 1; i <= 4; i += 1) {
      assert.ok(atlas.addGlyph(makeAtlasGlyph(`p0g${i}`, 64 + i, 24, 24, i * 10)));
      assert.equal(pipeline.sync().textureUploads, 1, `upload for page0 glyph ${i}`);
    }
    const page0 = atlas.getPages()[0];
    assert.equal(atlas.getPages().length, 1, 'four 24px glyphs fill page 0');
    let stats = pipeline.getStats();
    const hashesAfterFill = stats.contentHashes;
    const uploadsAfterFill = stats.totalGlyphUploads;
    assert.equal(hashesAfterFill, 4, 'one page hash per structural change');
    assert.equal(uploadsAfterFill, 4);

    assert.equal(pipeline.sync().textureUploads, 0, 'unchanged sync uploads nothing');
    stats = pipeline.getStats();
    assert.equal(stats.contentHashes, hashesAfterFill, 'unchanged sync hashes nothing');
    assert.equal(stats.totalGlyphUploads, uploadsAfterFill);

    assert.ok(atlas.addGlyph(makeAtlasGlyph('p1g1', 75, 24, 24, 80)));
    assert.equal(atlas.getPages().length, 2, 'fifth glyph allocates page 1');
    assert.equal(pipeline.sync().textureUploads, 1, 'only the new page is uploaded');
    stats = pipeline.getStats();
    assert.equal(stats.contentHashes, hashesAfterFill + 1, 'only the new page is hashed; untouched page 0 skipped');
    assert.equal(stats.totalGlyphUploads, uploadsAfterFill + 1);

    assert.ok(atlas.addGlyph(makeAtlasGlyph('p1g2', 76, 24, 24, 90)));
    assert.equal(pipeline.sync().textureUploads, 1, 'page 1 re-uploaded for its new glyph');
    stats = pipeline.getStats();
    assert.equal(stats.contentHashes, hashesAfterFill + 2, 'page 0 still not rehashed for page 1 mutations');
    assert.equal(stats.totalGlyphUploads, uploadsAfterFill + 2);
    const page1 = atlas.getPages()[1];
    assert.equal(page1.glyphCount, 2, 'page 1 holds the two new glyphs');

    const textures = replayGpuTextures(gl);
    for (const page of [page0, page1]) {
      const record = textures.get(pipeline.getTexture(page.pageIndex));
      assert.ok(record, `texture for page ${page.pageIndex}`);
      assert.equal(countRegionMismatches(record.memory, page.data), 0, 'GPU bytes match CPU page');
    }

    // Raw edit on page 1: page-scoped invalidation re-hashes and uploads only page 1.
    page1.data.fill(170);
    const hashesBeforePageInvalidation = stats.contentHashes;
    assert.equal(pipeline.sync().textureUploads, 0, 'raw edit without invalidation is ignored');
    assert.equal(pipeline.getStats().contentHashes, hashesBeforePageInvalidation, 'no hashing without invalidation');
    assert.equal(invalidateAtlasContent(atlas, page1), true);
    assert.equal(pipeline.sync().textureUploads, 1, 'page-scoped invalidation uploads changed page 1');
    stats = pipeline.getStats();
    assert.equal(stats.contentHashes, hashesBeforePageInvalidation + 1, 'page-scoped invalidation hashes only page 1');
    assert.equal(stats.totalGlyphUploads, uploadsAfterFill + 3);
    let record1 = replayGpuTextures(gl).get(pipeline.getTexture(1));
    assert.equal(countRegionMismatches(record1.memory, page1.data), 0, 'GPU matches raw-overwritten page 1');

    // Coarse invalidation re-hashes every page but still uploads only pages whose bytes changed.
    page0.data.fill(150);
    const hashesBeforeCoarse = stats.contentHashes;
    assert.equal(pipeline.invalidate(), true);
    assert.equal(pipeline.sync().textureUploads, 1, 'coarse invalidation uploads only the changed page');
    stats = pipeline.getStats();
    assert.equal(stats.contentHashes, hashesBeforeCoarse + 2, 'coarse invalidation re-hashes both pages');
    assert.equal(stats.totalGlyphUploads, uploadsAfterFill + 4, 'only page 0 re-uploaded after coarse invalidation');
    const texturesAfter = replayGpuTextures(gl);
    assert.equal(countRegionMismatches(texturesAfter.get(pipeline.getTexture(0)).memory, page0.data), 0);
    record1 = texturesAfter.get(pipeline.getTexture(1));
    assert.equal(countRegionMismatches(record1.memory, page1.data), 0, 'unchanged page 1 GPU bytes still match');
  } finally {
    pipeline.dispose();
  }
});

test('dirty rendered frames without atlas mutations perform zero pixel hashing and zero uploads', () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div id="card" style="width: 100px; height: 40px; background: #112233; font-size: 20px; color: #ffffff">A</div>',
  });
  try {
    const first = handle.renderFrame(10);
    assert.equal(first.rendered, true);
    assert.equal(first.drawnGlyphs, 1);
    const stats1 = handle.getStats().textures;
    assert.equal(stats1.totalGlyphUploads, 1, 'initial glyph page uploaded once');
    assert.equal(stats1.contentHashes, 1, 'initial glyph page hashed once');
    assert.equal(stats1.atlasGeneration, 1, 'one atlas mutation tracked for initial glyph');
    const drawCursor = gl.state.draws.length;

    const card = handle.doc.getElementById('card');
    for (const bg of ['#223344', '#334455', '#445566']) {
      const before = handle.getStats().textures;
      card.style.background = bg;
      assert.ok(handle.doc.dirtyPendingCount > 0, 'style write enqueues dirty record');
      const frame = handle.renderFrame(20);
      assert.equal(frame.rendered, true, 'style-only dirty frame still renders');
      assert.ok(frame.drawCalls > 0, 'dirty frame issues draw calls');
      const after = handle.getStats().textures;
      assert.equal(after.totalGlyphUploads, before.totalGlyphUploads, 'dirty frame uploads no glyph page');
      assert.equal(after.frameGlyphUploads, 0, 'no frame uploads reported');
      assert.equal(after.contentHashes, before.contentHashes, 'dirty frame hashes zero pages');
      assert.equal(after.atlasGeneration, before.atlasGeneration, 'no atlas mutation occurred');
    }
    assert.ok(gl.state.draws.length > drawCursor, 'dirty frames issued new GL draws');

    const beforeLayout = handle.getStats().textures;
    card.style.width = '150px';
    const resized = handle.renderFrame(30);
    assert.equal(resized.rendered, true, 'layout-affecting dirty frame renders');
    const afterLayout = handle.getStats().textures;
    assert.equal(afterLayout.totalGlyphUploads, beforeLayout.totalGlyphUploads);
    assert.equal(afterLayout.contentHashes, beforeLayout.contentHashes);

    const beforeText = handle.getStats().textures;
    const rasterCallsBefore = platform.__state.rasterizeCalls.length;
    card.textContent = 'AA';
    const textFrame = handle.renderFrame(40);
    assert.equal(textFrame.rendered, true, 'text update reusing cached glyph renders');
    assert.equal(textFrame.drawnGlyphs, 2, 'two cached glyphs emitted');
    const afterText = handle.getStats().textures;
    assert.equal(platform.__state.rasterizeCalls.length, rasterCallsBefore, 'cached glyph not re-rasterized');
    assert.equal(afterText.totalGlyphUploads, beforeText.totalGlyphUploads, 'cached-glyph text update uploads no page');
    assert.equal(afterText.contentHashes, beforeText.contentHashes, 'cached-glyph text update hashes zero pages');
    assert.equal(afterText.atlasGeneration, beforeText.atlasGeneration, 'cached-glyph text update mutates no atlas');
    assert.equal(handle.textureManager.sync().textureUploads, 0, 'direct sync after dirty frames uploads nothing');
    assert.equal(handle.getStats().textures.contentHashes, beforeText.contentHashes, 'direct sync hashes nothing');
  } finally {
    closeHandle(handle);
  }
});

test('assembly glyph texture upload is observable in GL calls after text mutation', () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div id="t" style="font-size: 20px; color: #fff; width: 200px; height: 40px">A</div>',
  });
  try {
    handle.renderFrame(10);
    const subImageCallsBefore = gl.callsOf('texSubImage2D').length;
    handle.doc.getElementById('t').textContent = 'AB';
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, true);
    const subImageCallsAfter = gl.callsOf('texSubImage2D').length;
    assert.ok(subImageCallsAfter > subImageCallsBefore, 'GL texSubImage2D issued for updated glyph page');
    const instances = decodeNewInstances(gl);
    const glyphInstances = instances.filter((i) => i.params[0] === RENDER_KIND.GLYPH);
    assert.ok(glyphInstances.length >= 2, 'both glyph quads submitted');
    for (const glyph of glyphInstances) {
      assert.ok(glyph.uv[2] > glyph.uv[0] && glyph.uv[3] > glyph.uv[1], 'glyph quad carries positive atlas UV rect');
    }
  } finally {
    closeHandle(handle);
  }
});

test('tracker on custom atlas without getPages preserves return values and exceptions', () => {
  const fakeAtlas = {
    addGlyph(x) {
      return { ok: true, x };
    },
    clear() {
      throw new Error('boom');
    },
  };
  const tracker = trackAtlasMutations(fakeAtlas);
  assert.ok(tracker, 'tracker installed on custom atlas');
  assert.equal(tracker.tracksPages, false, 'no getPages support detected');
  assert.deepEqual(fakeAtlas.addGlyph(42), { ok: true, x: 42 }, 'addGlyph return value preserved without getPages');
  assert.throws(() => fakeAtlas.clear(), /boom/, 'clear() exception propagates instead of being swallowed');
  const generationBefore = tracker.generation;
  const invalidationBefore = tracker.invalidation;
  fakeAtlas.addGlyph(7);
  assert.ok(tracker.invalidation > invalidationBefore, 'untracked mutations conservatively invalidate all pages');
  assert.ok(tracker.generation > generationBefore, 'untracked mutations advance generation');
});

test('tracker preserves addGlyph return value when getPages throws transiently', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, maxPages: 2 });
  const tracker = trackAtlasMutations(atlas);
  assert.equal(tracker.tracksPages, true, 'real atlas tracks pages');
  const originalGetPages = atlas.getPages;
  let throwNow = false;
  atlas.getPages = function stubbedGetPages() {
    if (throwNow) throw new Error('transient getPages failure');
    return originalGetPages.call(atlas);
  };
  try {
    throwNow = true;
    const result = atlas.addGlyph(makeAtlasGlyph('transientA', 65, 16, 16, 90));
    assert.ok(result, 'addGlyph return value preserved despite getPages throwing');
    assert.equal(result.width, 16, 'addGlyph succeeded while getPages threw');
    assert.equal(atlas.getGlyph('transientA').x, result.x, 'glyph recorded in atlas');
    const generationBefore = tracker.generation;
    atlas.addGlyph(makeAtlasGlyph('transientB', 66, 16, 16, 95));
    assert.ok(tracker.generation > generationBefore, 'generation advances on untracked mutation');
  } finally {
    atlas.getPages = originalGetPages;
    throwNow = false;
  }
  const after = atlas.addGlyph(makeAtlasGlyph('transientC', 67, 16, 16, 100));
  assert.ok(after, 'tracked addGlyph still returns a value after getPages restored');
  assert.equal(after.width, 16, 'tracked addGlyph result intact');
});

test('duplicate addGlyph on tracked atlas preserves return value without advancing generation', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, maxPages: 2 });
  const tracker = trackAtlasMutations(atlas);
  const first = atlas.addGlyph(makeAtlasGlyph('dup', 65, 16, 16, 50));
  assert.ok(first, 'first addGlyph returns a value');
  assert.equal(first.width, 16, 'first addGlyph result intact');
  const generationAfterFirst = tracker.generation;
  assert.ok(generationAfterFirst > 0, 'first mutation advances generation');
  const duplicate = atlas.addGlyph(makeAtlasGlyph('dup', 65, 16, 16, 50));
  assert.ok(duplicate, 'duplicate addGlyph returns cached glyph info');
  assert.equal(duplicate.width, 16, 'duplicate addGlyph result intact');
  assert.equal(tracker.generation, generationAfterFirst, 'duplicate addGlyph leaves generation unchanged');
});
