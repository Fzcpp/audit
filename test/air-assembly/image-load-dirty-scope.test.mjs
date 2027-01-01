// IMGNARROW: image/svg batch readiness must not dirty the whole root with an
// unmasked (`mask: null`) record. Both readiness handlers publish decoded
// entries into the live resource map, which only the render-plan build reads:
// the style kernel never consults it and layout reads node attributes, not
// decoded entries. Survey M354 traced the old `handleDirty([{ node: root, mask:
// null }])` call to a full-tree style resolve + layout pass per readiness
// event during boot with many images.
//
// The fix requests one coalesced render-only repaint (`markRenderOnlyDirty`)
// per completed batch and keeps the boot `markRootDirty` STYLE-only fallback
// when a runtime lacks that hook. These tests pin:
//   1. an image batch ready emits zero `handleDirty` calls and one render-only
//      request, then the image still renders on the next frame;
//   2. an inline svg batch ready behaves the same and still emits its quad;
//   3. a runtime without `markRenderOnlyDirty` falls back to a root dirty
//      carrying the STYLE bit (never a null mask).
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAir1RuntimeAssembly } from './helpers.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  drainFrames,
  decodeDrawInstances,
  decodeNewInstances,
} from './helpers.mjs';
import { installSvgCoreForTest } from './real-core-test-helper.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

installSvgCoreForTest();

const WASM = readFontShaperWasm();
const IMAGE_HTML = '<img src="hero.png" style="display:block;width:40px;height:20px">'
  + '<div style="width:10px;height:10px;background:#ff0000"></div>';
const SVG_HTML = '<div><svg width="32" height="32" viewBox="0 0 32 32">'
  + '<rect x="0" y="0" width="32" height="32" fill="#ff0000"/></svg>'
  + '<div>Hi</div></div>';
const SVG_CSS = ['svg{width:32px;height:32px}'];

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

function spyRuntime(handle) {
  const runtime = handle.runtime;
  const dirtyCalls = [];
  const renderOnlyReasons = [];
  const originalHandleDirty = runtime.handleDirty;
  const originalMarkRenderOnlyDirty = runtime.markRenderOnlyDirty;
  runtime.handleDirty = (batch) => {
    dirtyCalls.push(Array.isArray(batch) ? batch.map((record) => ({ ...record })) : batch);
    return originalHandleDirty(batch);
  };
  if (typeof originalMarkRenderOnlyDirty === 'function') {
    runtime.markRenderOnlyDirty = (reason) => {
      renderOnlyReasons.push(reason === undefined ? null : String(reason));
      return originalMarkRenderOnlyDirty(reason);
    };
  }
  return { dirtyCalls, renderOnlyReasons };
}

test('IMGNARROW image batch ready emits no root null-mask dirty and still renders the image', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: (src) => Promise.resolve({ image: { src }, width: 40, height: 20 }),
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    images: ['hero.png'],
    html: IMAGE_HTML,
  });
  try {
    const { dirtyCalls, renderOnlyReasons } = spyRuntime(handle);
    const ready = await handle.ready;
    assert.equal(ready.ok, true, `ready failed: ${ready.error && ready.error.message}`);
    assert.equal(handle.imageState, 'ready');

    const nullMaskDirty = dirtyCalls.filter((batch) => Array.isArray(batch)
      && batch.some((record) => record && record.mask === null));
    assert.equal(nullMaskDirty.length, 0,
      'image readiness must not dirty the root with an unmasked (null) record');
    assert.equal(dirtyCalls.length, 0,
      'image readiness needs no style/layout dirty batch; the render plan reads the resource map');
    assert.deepEqual(renderOnlyReasons, ['image-ready'],
      'exactly one coalesced render-only repaint is requested per completed image batch');

    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.instanceCount, 2, 'image quad plus the red box render');
    const quads = decodeDrawInstances(gl)
      .filter((instance) => instance.params[0] === RENDER_KIND.TEXTURE_QUAD);
    assert.equal(quads.length, 1, 'the decoded image still emits its texture quad');
    assert.equal(handle.diagnostics().layoutCount, 1, 'one mount layout pass, no readiness relayout');
  } finally {
    closeHandle(handle);
  }
});

test('IMGNARROW inline svg batch ready emits no root null-mask dirty and still renders the svg quad', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: { width: 300, height: 200, dpr: 1 },
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: SVG_HTML,
    cssTexts: SVG_CSS,
  });
  try {
    const { dirtyCalls, renderOnlyReasons } = spyRuntime(handle);
    const ready = await handle.ready;
    assert.equal(ready.ok, true, `ready failed: ${ready.error && ready.error.message}`);
    assert.equal(handle.svgState, 'ready');

    const nullMaskDirty = dirtyCalls.filter((batch) => Array.isArray(batch)
      && batch.some((record) => record && record.mask === null));
    assert.equal(nullMaskDirty.length, 0,
      'svg readiness must not dirty the root with an unmasked (null) record');
    assert.equal(dirtyCalls.length, 0,
      'svg readiness needs no style/layout dirty batch; the render plan reads the resource map');
    assert.deepEqual(renderOnlyReasons, ['svg-ready'],
      'exactly one coalesced render-only repaint is requested per completed svg batch');

    const drained = drainFrames(platform);
    assert.ok(drained.steps >= 1, 'the render-only request queues a frame');
    assert.equal(handle.diagnostics().frameCount, 1);
    const svgQuads = decodeNewInstances(gl, 0)
      .filter((instance) => instance.params && instance.params[0] === RENDER_KIND.TEXTURE_QUAD);
    assert.equal(svgQuads.length, 1, 'the decoded inline svg still emits its texture quad');
    assert.equal(handle.diagnostics().layoutCount, 1, 'one mount layout pass, no readiness relayout');
  } finally {
    closeHandle(handle);
  }
});

test('IMGNARROW fallback without markRenderOnlyDirty keeps a STYLE-masked root dirty, never null', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: (src) => Promise.resolve({ image: { src }, width: 40, height: 20 }),
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    images: ['hero.png'],
    html: IMAGE_HTML,
  });
  try {
    const runtime = handle.runtime;
    delete runtime.markRenderOnlyDirty;
    const { dirtyCalls } = spyRuntime(handle);
    const ready = await handle.ready;
    assert.equal(ready.ok, true, `ready failed: ${ready.error && ready.error.message}`);

    const nullMaskDirty = dirtyCalls.filter((batch) => Array.isArray(batch)
      && batch.some((record) => record && record.mask === null));
    assert.equal(nullMaskDirty.length, 0,
      'fallback dirty must carry a mask, never an unmasked null record');
    const rootDirty = dirtyCalls.filter((batch) => Array.isArray(batch)
      && batch.some((record) => record && record.node === handle.root && record.mask === DIRTY.STYLE));
    assert.equal(rootDirty.length, 1,
      'fallback marks the root with the STYLE bit (boot markRootDirty convention)');

    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const quads = decodeDrawInstances(gl)
      .filter((instance) => instance.params[0] === RENDER_KIND.TEXTURE_QUAD);
    assert.equal(quads.length, 1, 'the image still renders after the fallback dirty');
  } finally {
    closeHandle(handle);
  }
});
