import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { createCanvasTexturePresenter, PRESENTER_QUAD_VERTEX_SHADER, PRESENTER_QUAD_FRAGMENT_SHADER } from '../../src/air-canvas-host/texture-presenter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createTextureManager,
  TEXTURE_QUAD_VERTEX_SHADER,
  TEXTURE_QUAD_FRAGMENT_SHADER,
} from '../../src/air-texture/texture-manager.mjs';
import {
  GL,
  createMockGL,
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';

const DIST_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const distV5Exports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(DIST_V5_URL)))),
  {},
).exports;
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(
  createValueCoreAdapter({ exports: distV5Exports, memory: distV5Exports.memory }),
);
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const here = dirname(fileURLToPath(import.meta.url));

test('texture-presenter carries no self-managed GL upload or quad program implementation', () => {
  const source = readFileSync(join(here, '../../src/air-canvas-host/texture-presenter.mjs'), 'utf8');
  for (const method of ['texStorage2D', 'texSubImage2D', 'pixelStorei', 'createShader', 'compileShader', 'linkProgram', 'createProgram', 'bufferData', 'drawArrays']) {
    const directCall = new RegExp(`(?:\\bgl|\\btargetGl)\\.${method}\\s*\\(`);
    assert.equal(directCall.test(source), false, `texture-presenter must not call ${method} directly`);
  }
  assert.equal(source.includes('../air-texture/texture-manager.mjs'), true, 'presenter imports the shared texture manager module');
  assert.equal(PRESENTER_QUAD_VERTEX_SHADER, TEXTURE_QUAD_VERTEX_SHADER, 'presenter re-exports the manager quad vertex shader');
  assert.equal(PRESENTER_QUAD_FRAGMENT_SHADER, TEXTURE_QUAD_FRAGMENT_SHADER, 'presenter re-exports the manager quad fragment shader');
});

function spyManager(gl) {
  const base = createTextureManager({ gl });
  const calls = [];
  const manager = {
    createTexture(opts) {
      calls.push({ op: 'createTexture', opts });
      return base.createTexture(opts);
    },
    updateSubTexture(id, update) {
      calls.push({ op: 'updateSubTexture', id, update });
      return base.updateSubTexture(id, update);
    },
    release(id) {
      calls.push({ op: 'release', id });
      return base.release(id);
    },
    has(id) { return base.has(id); },
    getTextureHandle(id) { return base.getTextureHandle(id); },
    savePrimaryBinding() { return base.savePrimaryBinding(); },
    restorePrimaryBinding(saved) { return base.restorePrimaryBinding(saved); },
    invalidateBindCache() { return base.invalidateBindCache(); },
  };
  return { manager, calls };
}

test('presenter default path owns an air-texture manager: numeric texId, manager create/update/release', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const host = createFakeHostCanvas(32, 24);
  const r1 = presenter.upload(host, { frameId: 1 });
  assert.equal(r1.uploaded, true);
  assert.equal(typeof r1.texId, 'number', 'default presenter texId is a manager texId');
  assert.notEqual(r1.texId, r1.handle, 'manager texId is distinct from the GL handle');
  assert.equal(presenter.getTextureHandle(), r1.handle);
  assert.equal(gl.callsTo('texStorage2D').length, 1);
  assert.equal(gl.callsTo('texSubImage2D').length, 1);
  assert.equal(gl.callsTo('texSubImage2D')[0].args.length, 7, 'creation uploads via the 7-arg source overload');

  gl.resetCalls();
  presenter.upload(host, { frameId: 2 });
  assert.equal(gl.callsTo('texStorage2D').length, 0, 'same-size re-upload reuses immutable manager storage');
  assert.equal(gl.callsTo('texSubImage2D').length, 1);
  assert.equal(gl.callsTo('texSubImage2D')[0].args.length, 7);

  const handle = presenter.getTextureHandle();
  presenter.dispose();
  assert.equal(handle.deleted, true, 'dispose releases the manager-owned GL texture');
});

test('presenter dirty sub-rect upload is delegated to manager.updateSubTexture with the cropped patch source', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 100, height: 80 });
  const ctx = backend.getContext(el, '2d');
  const { manager, calls } = spyManager(gl);
  const presenter = createCanvasTexturePresenter({ gl, backend, textureManager: manager });

  const r1 = presenter.upload(el, { backend });
  assert.equal(r1.uploaded, true);
  const create = calls.find((c) => c.op === 'createTexture');
  assert.ok(create, 'presenter allocated through the injected manager');
  assert.equal(create.opts.source, backend.getHostCanvas(el), 'createTexture received the resolved backing canvas');
  assert.equal(create.opts.flipY, false);
  assert.equal(create.opts.premultiplyAlpha, false);
  assert.equal(calls.filter((c) => c.op === 'updateSubTexture').length, 0, 'first upload happens inside createTexture');

  ctx.fillStyle = '#ff0000';
  ctx.fillRect(10, 12, 20, 16);
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.deepEqual(res.dirtyRect, { x: 10, y: 12, width: 20, height: 16 });
  const updates = calls.filter((c) => c.op === 'updateSubTexture');
  assert.equal(updates.length, 1, 'dirty sub-rect upload went through manager.updateSubTexture once');
  const update = updates[0].update;
  assert.equal(update.x, 10);
  assert.equal(update.y, 12);
  assert.equal(update.width, 20);
  assert.equal(update.height, 16);
  assert.ok(update.source && typeof update.source === 'object', 'sub-rect upload passes the cropped patch source');
  assert.equal(update.source.width, 20);
  assert.equal(update.source.height, 16);
  assert.notEqual(update.source, backend.getHostCanvas(el), 'sub-rect upload sends the cropped patch, not the full canvas');
  assert.equal(presenter.getStats().subRectUploads, 1);

  // Resize releases the old manager texture and re-creates through the manager.
  const oldTexId = res.texId;
  el.setAttribute('width', '120');
  el.setAttribute('height', '90');
  backend.getContext(el, '2d');
  const rResize = presenter.upload(el, { backend, frameId: 9 });
  assert.equal(rResize.resized, true);
  assert.equal(calls.some((c) => c.op === 'release' && c.id === oldTexId), true, 'resize releases the previous manager texId');
});

test('presenter dirtySubRect:false uploads the full canvas through manager.updateSubTexture', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 60, height: 40 });
  const ctx = backend.getContext(el, '2d');
  const { manager, calls } = spyManager(gl);
  const presenter = createCanvasTexturePresenter({ gl, backend, textureManager: manager, dirtySubRect: false });
  presenter.upload(el, { backend });
  ctx.fillRect(4, 5, 8, 9);
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.equal(res.dirtyRect, undefined);
  const updates = calls.filter((c) => c.op === 'updateSubTexture');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].update.x, 0);
  assert.equal(updates[0].update.y, 0);
  assert.equal(updates[0].update.width, 60);
  assert.equal(updates[0].update.height, 40);
  assert.equal(updates[0].update.source, backend.getHostCanvas(el), 'full upload passes the canvas source');
});

test('presenter upload preserves unit 0 and non-default unit bindings with the internal manager', () => {
  const gl = createMockGL();
  const unit0Tex = gl.createTexture();
  const unit2Tex = gl.createTexture();
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, unit0Tex);
  gl.activeTexture(GL.TEXTURE0 + 2);
  gl.bindTexture(GL.TEXTURE_2D, unit2Tex);
  gl.activeTexture(GL.TEXTURE0 + 5);
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);

  const presenter = createCanvasTexturePresenter({ gl, unit: 2 });
  presenter.upload(createFakeHostCanvas(20, 10), { frameId: 1 });
  assert.equal(gl.activeUnit, 5, 'caller active unit restored');
  assert.equal(gl.boundByUnit.get(0), unit0Tex, 'unit 0 binding preserved');
  assert.equal(gl.boundByUnit.get(2), unit2Tex, 'unit 2 binding preserved');
  assert.equal(gl.getParameter(GL.UNPACK_FLIP_Y_WEBGL), true, 'caller UNPACK_FLIP_Y restored');
});
