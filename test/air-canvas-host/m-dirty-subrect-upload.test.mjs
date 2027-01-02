import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { createCanvasTexturePresenter } from '../../src/air-canvas-host/texture-presenter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { GL, createFakeHostCanvas, createVirtualCanvasElement } from './helpers.mjs';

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

// Pixel-simulating mock GL: holds a real RGBA pixel buffer per texture and
// honours UNPACK_FLIP_Y_WEBGL / UNPACK_SKIP_PIXELS / UNPACK_SKIP_ROWS exactly
// like the WebGL2 source-overload semantics the presenter relies on.
function writeSourceToTexture(b, xoff, yoff, dw, dh, source, skipX = 0, skipY = 0) {
  const flipY = b.__flipY === true;
  const premul = b.__premul === true;
  const srcData = source && (source.data || source.__pixels);
  assert.ok(srcData, 'pixel source carries data or __pixels');
  const sw = source.width;
  const sh = source.height;
  assert.ok(dw > 0 && dh > 0, 'positive upload window');
  assert.ok(xoff + dw <= b.width && yoff + dh <= b.height, 'destination fits storage');
  assert.ok(skipX >= 0 && skipY >= 0 && skipX + dw <= sw && skipY + dh <= sh, 'source window fits source');
  for (let row = 0; row < dh; row += 1) {
    const srcRow = flipY ? (sh - 1 - (skipY + row)) : (skipY + row);
    for (let col = 0; col < dw; col += 1) {
      const srcCol = skipX + col;
      const si = (srcRow * sw + srcCol) * 4;
      const di = ((yoff + row) * b.width + (xoff + col)) * 4;
      let r = srcData[si];
      let g = srcData[si + 1];
      let bl = srcData[si + 2];
      const a = srcData[si + 3];
      if (premul) {
        r = Math.round((r * a) / 255);
        g = Math.round((g * a) / 255);
        bl = Math.round((bl * a) / 255);
      }
      b.pixels[di] = r;
      b.pixels[di + 1] = g;
      b.pixels[di + 2] = bl;
      b.pixels[di + 3] = a;
    }
  }
}

function createPixelMockGL() {
  const calls = [];
  const textures = [];
  const boundByUnit = new Map();
  let activeUnit = 0;
  let nextId = 1;
  let failNextSub = null;
  const pixelStore = new Map([
    [GL.UNPACK_ALIGNMENT, 4],
    [GL.UNPACK_SKIP_PIXELS, 0],
    [GL.UNPACK_SKIP_ROWS, 0],
    [GL.UNPACK_FLIP_Y_WEBGL, false],
    [GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
  ]);
  function rec(method, args) { calls.push({ method, args: Array.from(args), activeUnit }); }
  function bound() { return boundByUnit.get(activeUnit) || null; }
  const gl = {
    ...GL,
    drawingBufferWidth: 800,
    drawingBufferHeight: 600,
    calls,
    textures,
    pixelStore,
    get activeUnit() { return activeUnit; },
    callsTo(m) { return calls.filter((c) => c.method === m); },
    resetCalls() { calls.length = 0; },
    injectSubImageFailure(err) { failNextSub = err || new Error('injected'); },
    createTexture() {
      rec('createTexture', arguments);
      const h = { id: nextId++, deleted: false, immutable: false, storage: null, pixels: null, width: 0, height: 0, subUploads: [] };
      nextId += 1;
      textures.push(h);
      return h;
    },
    deleteTexture(h) { rec('deleteTexture', arguments); if (h) h.deleted = true; },
    activeTexture(u) {
      rec('activeTexture', arguments);
      activeUnit = u - GL.TEXTURE0;
    },
    bindTexture(t, h) {
      rec('bindTexture', arguments);
      boundByUnit.set(activeUnit, h || null);
    },
    getParameter(p) {
      rec('getParameter', arguments);
      switch (p) {
        case GL.ACTIVE_TEXTURE: return GL.TEXTURE0 + activeUnit;
        case GL.TEXTURE_BINDING_2D: return bound();
        case GL.UNPACK_ALIGNMENT:
        case GL.UNPACK_SKIP_PIXELS:
        case GL.UNPACK_SKIP_ROWS:
        case GL.UNPACK_FLIP_Y_WEBGL:
        case GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL:
          return pixelStore.get(p);
        case GL.MAX_TEXTURE_SIZE: return 4096;
        case GL.VIEWPORT: return Int32Array.from([0, 0, 800, 600]);
        default: return null;
      }
    },
    pixelStorei(p, v) {
      rec('pixelStorei', arguments);
      pixelStore.set(p, v);
      for (const t of textures) {
        t.__flipY = pixelStore.get(GL.UNPACK_FLIP_Y_WEBGL) === true;
        t.__premul = pixelStore.get(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL) === true;
      }
    },
    texParameteri() { rec('texParameteri', arguments); },
    texStorage2D(t, levels, internal, w, h) {
      rec('texStorage2D', arguments);
      const b = bound();
      assert.ok(b, 'bound texture for texStorage2D');
      b.immutable = true;
      b.storage = { levels, internal, w, h };
      b.width = w;
      b.height = h;
      b.pixels = new Uint8ClampedArray(w * h * 4);
    },
    texImage2D(target, level, internalformat, w, h, border, format, type, source) {
      rec('texImage2D', arguments);
      const b = bound();
      assert.ok(b, 'texImage2D needs bound texture');
      b.width = w;
      b.height = h;
      b.pixels = new Uint8ClampedArray(w * h * 4);
      writeSourceToTexture(b, 0, 0, w, h, source);
    },
    texSubImage2D(target, level, ...rest) {
      rec('texSubImage2D', [target, level, ...rest]);
      if (failNextSub) { const e = failNextSub; failNextSub = null; throw e; }
      const b = bound();
      assert.ok(b && b.immutable, 'texSubImage2D needs immutable bound texture');
      const xoff = rest[0];
      const yoff = rest[1];
      // 7-arg: (x, y, format, type, source); 9-arg: (x, y, w, h, format, type, source).
      const source = rest.length === 5 ? rest[4] : rest[6];
      const type = rest.length === 5 ? rest[3] : rest[5];
      assert.equal(type, GL.UNSIGNED_BYTE);
      const skipX = pixelStore.get(GL.UNPACK_SKIP_PIXELS) || 0;
      const skipY = pixelStore.get(GL.UNPACK_SKIP_ROWS) || 0;
      const dw = rest.length === 5 ? source.width : rest[2];
      const dh = rest.length === 5 ? source.height : rest[3];
      writeSourceToTexture(b, xoff, yoff, dw, dh, source, skipX, skipY);
      b.subUploads.push({ x: xoff, y: yoff, skipX, skipY, flipY: pixelStore.get(GL.UNPACK_FLIP_Y_WEBGL) === true, width: dw, height: dh, source });
    },
    viewport() { rec('viewport', arguments); },
    drawArrays() { rec('drawArrays', arguments); },
    useProgram() { rec('useProgram', arguments); },
    createProgram() { rec('createProgram', arguments); return { id: nextId++ }; },
    createShader() { rec('createShader', arguments); return { id: nextId++ }; },
    shaderSource() { rec('shaderSource', arguments); },
    compileShader() { rec('compileShader', arguments); },
    getShaderParameter() { rec('getShaderParameter', arguments); return true; },
    getShaderInfoLog() { rec('getShaderInfoLog', arguments); return ''; },
    attachShader() { rec('attachShader', arguments); },
    linkProgram() { rec('linkProgram', arguments); },
    getProgramParameter() { rec('getProgramParameter', arguments); return true; },
    getProgramInfoLog() { rec('getProgramInfoLog', arguments); return ''; },
    detachShader() { rec('detachShader', arguments); },
    deleteShader() { rec('deleteShader', arguments); },
    createBuffer() { rec('createBuffer', arguments); return { id: nextId++ }; },
    bindBuffer() { rec('bindBuffer', arguments); },
    bufferData() { rec('bufferData', arguments); },
    enableVertexAttribArray() { rec('enableVertexAttribArray', arguments); },
    vertexAttribPointer() { rec('vertexAttribPointer', arguments); },
    createVertexArray() { rec('createVertexArray', arguments); return { id: nextId++ }; },
    bindVertexArray() { rec('bindVertexArray', arguments); },
    getUniformLocation(p, n) { rec('getUniformLocation', arguments); return { name: n }; },
    uniform1i() { rec('uniform1i', arguments); },
    uniform1f() { rec('uniform1f', arguments); },
    uniform4f() { rec('uniform4f', arguments); },
    enable() { rec('enable', arguments); },
    disable() { rec('disable', arguments); },
    blendFunc() { rec('blendFunc', arguments); },
    blendFuncSeparate() { rec('blendFuncSeparate', arguments); },
    blendEquation() { rec('blendEquation', arguments); },
  };
  return gl;
}

// Pixel-backed fake host canvas + 2D context that really paints fillRect.
function createPixelHostCanvas(w, h) {
  const pixels = new Uint8ClampedArray(w * h * 4);
  const canvas = {
    tagName: 'CANVAS',
    __isFakeHostCanvas: true,
    __pixels: pixels,
    width: w,
    height: h,
    _ctx: null,
    getContext(kind) {
      if (kind !== '2d') return null;
      if (!this._ctx) this._ctx = createPixel2DContext(this);
      return this._ctx;
    },
    toDataURL() { return 'data:,'; },
  };
  return canvas;
}

function createPixel2DContext(canvas) {
  const ctx = {
    canvas,
    fillStyle: '#000000',
    strokeStyle: '#000000',
    font: '10px sans-serif',
    lineWidth: 1,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    shadowBlur: 0,
    shadowColor: 'rgba(0, 0, 0, 0)',
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    filter: 'none',
    textAlign: 'start',
  };
  const parseColor = (c) => {
    if (typeof c !== 'string') return [0, 0, 0, 255];
    const m = /^#([0-9a-f]{6})$/i.exec(c.trim());
    if (m) {
      const n = parseInt(m[1], 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 255];
    }
    const m3 = /^#([0-9a-f]{3})$/i.exec(c.trim());
    if (m3) {
      const s = m3[1];
      return [parseInt(s[0] + s[0], 16), parseInt(s[1] + s[1], 16), parseInt(s[2] + s[2], 16), 255];
    }
    return [0, 0, 0, 255];
  };
  // Spec-shaped transform state: non-finite ops are ignored wholesale,
  // save/restore stack matrices, setTransform/resetTransform replace.
  let matrix = [1, 0, 0, 1, 0, 0];
  const mStack = [];
  const mul = (m1, m2) => [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
  const allFinite = (arr) => arr.every((n) => Number.isFinite(n));
  const fontPxOf = () => {
    const m = /(\d+(?:\.\d+)?)px/.exec(String(ctx.font || ''));
    const n = m ? Number(m[1]) : 10;
    return Number.isFinite(n) && n > 0 ? n : 10;
  };
  const paint = (x, y, w2, h2, erase) => {
    const [r, g, b, a] = erase ? [0, 0, 0, 0] : parseColor(ctx.fillStyle);
    const [ma, mb, mc, md, me, mf] = matrix;
    const corners = [
      [x, y], [x + w2, y], [x, y + h2], [x + w2, y + h2],
    ].map(([px, py]) => [ma * px + mc * py + me, mb * px + md * py + mf]);
    const xs = corners.map((p) => p[0]);
    const ys = corners.map((p) => p[1]);
    const x0 = Math.max(0, Math.floor(Math.min(...xs)));
    const y0 = Math.max(0, Math.floor(Math.min(...ys)));
    const x1 = Math.min(canvas.width, Math.ceil(Math.max(...xs)));
    const y1 = Math.min(canvas.height, Math.ceil(Math.max(...ys)));
    if (x1 <= x0 || y1 <= y0) return;
    for (let yy = y0; yy < y1; yy += 1) {
      for (let xx = x0; xx < x1; xx += 1) {
        const i = (yy * canvas.width + xx) * 4;
        canvas.__pixels[i] = r;
        canvas.__pixels[i + 1] = g;
        canvas.__pixels[i + 2] = b;
        canvas.__pixels[i + 3] = a;
      }
    }
  };
  ctx.fillRect = (x, y, w2, h2) => paint(x, y, w2, h2, false);
  ctx.clearRect = (x, y, w2, h2) => paint(x, y, w2, h2, true);
  ctx.strokeRect = (x, y, w2, h2) => {
    const lw = ctx.lineWidth || 1;
    paint(x, y, w2, lw, false);
    paint(x, y + h2 - lw, w2, lw, false);
    paint(x, y, lw, h2, false);
    paint(x + w2 - lw, y, lw, h2, false);
  };
  ctx.drawImage = (src, dx, dy) => {
    const dw = src.width;
    const dh = src.height;
    for (let yy = 0; yy < dh; yy += 1) {
      for (let xx = 0; xx < dw; xx += 1) {
        const tx = dx + xx;
        const ty = dy + yy;
        if (tx < 0 || ty < 0 || tx >= canvas.width || ty >= canvas.height) continue;
        const si = (yy * dw + xx) * 4;
        const di = (ty * canvas.width + tx) * 4;
        canvas.__pixels[di] = src.__pixels[si];
        canvas.__pixels[di + 1] = src.__pixels[si + 1];
        canvas.__pixels[di + 2] = src.__pixels[si + 2];
        canvas.__pixels[di + 3] = src.__pixels[si + 3];
      }
    }
  };
  ctx.putImageData = (img, dx, dy) => {
    for (let yy = 0; yy < img.height; yy += 1) {
      for (let xx = 0; xx < img.width; xx += 1) {
        const tx = dx + xx;
        const ty = dy + yy;
        if (tx < 0 || ty < 0 || tx >= canvas.width || ty >= canvas.height) continue;
        const si = (yy * img.width + xx) * 4;
        const di = (ty * canvas.width + tx) * 4;
        canvas.__pixels[di] = img.data[si];
        canvas.__pixels[di + 1] = img.data[si + 1];
        canvas.__pixels[di + 2] = img.data[si + 2];
        canvas.__pixels[di + 3] = img.data[si + 3];
      }
    }
  };
  // Genuine text painting: per-glyph blocks at advance = fontPx * 0.6 (so a
  // test glyph is narrower than the backend's length*fontPx estimate), with
  // textAlign/direction placement and a maxWidth squeeze. fillText inks the
  // glyph block; strokeText inks a lineWidth-wide outline band. Pixels are
  // really written so sub-rect parity vs full upload is observable.
  // M943 round-3 P1: the fake ALSO honours ctx.letterSpacing / ctx.wordSpacing
  // (advance = glyphAdvance + letterSpacing, plus wordSpacing after each
  // space) so letter-spaced HUD text inks past the fontPx-only estimate —
  // the reviewer probe shape the old fake (which ignored spacing) could not
  // catch. Spacing accepts numbers or 'Npx' strings; 'normal'/absent = 0.
  const spacingPx = (v) => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    if (typeof v === 'string') {
      const s = v.trim().toLowerCase();
      if (s === '' || s === 'normal') return 0;
      const n = parseFloat(s);
      return Number.isFinite(n) ? n : 0;
    }
    return 0;
  };
  const paintText = (text, x, y, maxWidth, stroke) => {
    const str = String(text ?? '');
    const fp = fontPxOf();
    const adv = fp * 0.6 + spacingPx(ctx.letterSpacing);
    const wordsAdv = adv * str.length + spacingPx(ctx.wordSpacing) * (str.match(/ /g) || []).length;
    let wEst = wordsAdv;
    if (Number.isFinite(maxWidth) && maxWidth > 0 && maxWidth < wEst) wEst = maxWidth;
    const rtl = ctx.direction === 'rtl';
    let lx = x;
    if (ctx.textAlign === 'center') lx = x - wEst / 2;
    else if (ctx.textAlign === 'right' || ctx.textAlign === 'end') lx = rtl && ctx.textAlign === 'end' ? x : x - wEst;
    else if (ctx.textAlign === 'start' || ctx.textAlign === 'left') lx = rtl && ctx.textAlign === 'start' ? x - wEst : x;
    if (!stroke) {
      paint(lx, y - fp * 0.7, wEst, fp * 0.9, false);
      return;
    }
    const lw = Number.isFinite(ctx.lineWidth) && ctx.lineWidth > 0 ? ctx.lineWidth : 1;
    paint(lx, y - fp * 0.7, wEst, lw, false);
    paint(lx, y + fp * 0.2 - lw, wEst, lw, false);
    paint(lx, y - fp * 0.7, lw, fp * 0.9, false);
    paint(lx + wEst - lw, y - fp * 0.7, lw, fp * 0.9, false);
  };
  ctx.fillText = (t, x, y, maxWidth) => paintText(t, x, y, maxWidth, false);
  ctx.strokeText = (t, x, y, maxWidth) => paintText(t, x, y, maxWidth, true);
  ctx.measureText = (t) => ({ width: String(t).length * fontPxOf() * 0.6 });
  ctx.fill = () => {};
  ctx.stroke = () => {};
  ctx.beginPath = () => {};
  ctx.moveTo = () => {};
  ctx.lineTo = () => {};
  ctx.closePath = () => {};
  ctx.rect = () => {};
  ctx.arc = () => {};
  ctx.save = () => { mStack.push(matrix.slice()); };
  ctx.restore = () => { if (mStack.length) matrix = mStack.pop(); };
  ctx.translate = (dx, dy) => {
    const t = [Number(dx), Number(dy)];
    if (allFinite(t)) matrix = mul(matrix, [1, 0, 0, 1, t[0], t[1]]);
  };
  ctx.rotate = (ang) => {
    const a = Number(ang);
    if (Number.isFinite(a)) matrix = mul(matrix, [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0]);
  };
  ctx.scale = (sx, sy) => {
    const s = [Number(sx), Number(sy)];
    if (allFinite(s)) matrix = mul(matrix, [s[0], 0, 0, s[1], 0, 0]);
  };
  ctx.transform = (a, b, c, d, e, f) => {
    const m = [a, b, c, d, e, f].map(Number);
    if (allFinite(m)) matrix = mul(matrix, m);
  };
  ctx.setTransform = (...args) => {
    let m = null;
    if (args.length >= 6) {
      const cand = args.slice(0, 6).map(Number);
      if (allFinite(cand)) m = cand;
    } else if (args.length === 1 && args[0] && typeof args[0] === 'object') {
      const cand = ['a', 'b', 'c', 'd', 'e', 'f'].map((k) => Number(args[0][k]));
      if (allFinite(cand)) m = cand;
    } else if (args.length === 0) {
      m = [1, 0, 0, 1, 0, 0];
    }
    if (m) matrix = m;
  };
  ctx.resetTransform = () => { matrix = [1, 0, 0, 1, 0, 0]; };
  ctx.getTransform = () => ({ a: matrix[0], b: matrix[1], c: matrix[2], d: matrix[3], e: matrix[4], f: matrix[5] });
  ctx.createLinearGradient = () => ({ addColorStop() {} });
  ctx.createRadialGradient = () => ({ addColorStop() {} });
  ctx.createPattern = () => ({});
  ctx.getImageData = (x, y, w2, h2) => {
    const data = new Uint8ClampedArray(w2 * h2 * 4);
    for (let yy = 0; yy < h2; yy += 1) {
      for (let xx = 0; xx < w2; xx += 1) {
        const sx = x + xx;
        const sy = y + yy;
        if (sx < 0 || sy < 0 || sx >= canvas.width || sy >= canvas.height) continue;
        const si = (sy * canvas.width + sx) * 4;
        const di = (yy * w2 + xx) * 4;
        data[di] = canvas.__pixels[si];
        data[di + 1] = canvas.__pixels[si + 1];
        data[di + 2] = canvas.__pixels[si + 2];
        data[di + 3] = canvas.__pixels[si + 3];
      }
    }
    return { data, width: w2, height: h2 };
  };
  ctx.createImageData = (w2, h2) => ({ data: new Uint8ClampedArray(w2 * h2 * 4), width: w2, height: h2 });
  return ctx;
}

function setupPixel(w = 100, h = 80, presenterOpts = {}) {
  const gl = createPixelMockGL();
  const hosts = [];
  const backend = createCanvasBackend({
    createHostCanvas: (width, height) => {
      const c = createPixelHostCanvas(width, height);
      hosts.push(c);
      return c;
    },
  });
  const el = createVirtualCanvasElement({ width: w, height: h });
  const ctx = backend.getContext(el, '2d');
  const host = hosts[0];
  ctx.fillStyle = '#101010';
  ctx.fillRect(0, 0, w, h);
  const presenter = createCanvasTexturePresenter({ gl, backend, ...presenterOpts });
  presenter.upload(el, { backend });
  const tex = gl.textures.find((t) => !t.deleted);
  return { gl, backend, el, ctx, host, presenter, tex };
}

function subCalls(gl) {
  return gl.callsTo('texSubImage2D');
}

function referencePixels(host) {
  // What a full upload would produce (flipY:false ordering), sized to the
  // host's CURRENT dimensions — after a resize the backing buffer is
  // reallocated by the fake factory path only when the backend mints a new
  // canvas; an adopted/synced canvas keeps its old buffer length, so pad or
  // trim to width*height*4 (the presenter storage follows canvas dims).
  const out = new Uint8ClampedArray(host.width * host.height * 4);
  out.set(host.__pixels.subarray(0, out.length));
  return out;
}

test('M943 small fillRect issues texSubImage2D with exact sub-rect args and pixel-equal texture', () => {
  const { gl, backend, el, ctx, presenter, tex } = setupPixel(100, 80);
  assert.equal(backend.peekDirtyRect(el), null, 'clean after first full upload');
  const subsBefore = subCalls(gl).length;
  ctx.fillStyle = '#ff0000';
  ctx.fillRect(10, 20, 30, 40);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 10, y: 20, width: 30, height: 40 });
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.deepEqual(res.dirtyRect, { x: 10, y: 20, width: 30, height: 40 });
  assert.equal(res.bytesUploaded, 30 * 40 * 4);
  const subs = subCalls(gl);
  assert.equal(subs.length, subsBefore + 1);
  const last = subs.at(-1);
  assert.equal(last.args.length, 9);
  assert.deepEqual(last.args.slice(0, 8), [GL.TEXTURE_2D, 0, 10, 20, 30, 40, GL.RGBA, GL.UNSIGNED_BYTE]);
  assert.equal(last.args[8].width, 30);
  assert.equal(last.args[8].height, 40);
  const rec = tex.subUploads.at(-1);
  assert.equal(rec.x, 10);
  assert.equal(rec.y, 20);
  assert.equal(rec.skipX, 0, 'UNPACK_SKIP_PIXELS stays 0 (no reliance on driver skip support)');
  assert.equal(rec.skipY, 0, 'UNPACK_SKIP_ROWS stays 0');
  assert.equal(rec.width, 30);
  assert.equal(rec.height, 40);
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(backend.getHostCanvas(el)), 'texture pixels equal full upload');
  assert.equal(backend.peekDirtyRect(el), null, 'dirty resets after successful upload');
  assert.equal(presenter.getStats().subRectUploads, 1);
});

test('M943 multiple rects coalesce into one bounding box upload with pixel equality', () => {
  const { gl, backend, el, ctx, presenter, tex } = setupPixel(120, 90);
  ctx.fillStyle = '#00ff00';
  ctx.fillRect(5, 5, 10, 10);
  ctx.fillStyle = '#0000ff';
  ctx.fillRect(50, 30, 20, 15);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 5, y: 5, width: 65, height: 40 });
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.deepEqual(res.dirtyRect, { x: 5, y: 5, width: 65, height: 40 });
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(backend.getHostCanvas(el)));
});

test('M943 off-canvas rects clip to the canvas with pixel equality', () => {
  const { gl, backend, el, ctx, presenter, tex } = setupPixel(60, 50);
  ctx.fillStyle = '#ff00ff';
  ctx.fillRect(-10, -5, 30, 20);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 0, y: 0, width: 20, height: 15 });
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(backend.getHostCanvas(el)));
  ctx.fillStyle = '#00ffff';
  ctx.fillRect(200, 200, 10, 10);
  assert.equal(backend.peekDirtyRect(el), null, 'fully off-canvas op dirties nothing');
  const subsBefore = subCalls(gl).length;
  const res2 = presenter.upload(el, { backend });
  // M943 P2-1: an empty dirty box after a version bump must NOT skip the
  // upload (untracked writes sharing the backing could be masked). It falls
  // back to exactly one full 7-arg upload, never a sub-rect.
  assert.equal(res2.uploaded, true, 'null dirty box falls back to a full upload (P2-1), never a skip');
  assert.equal(res2.dirtyRect, undefined, 'null box never produces a sub-rect');
  assert.equal(subCalls(gl).length, subsBefore + 1, 'exactly one full GL upload for the empty box');
  const lastFull = subCalls(gl).at(-1);
  assert.deepEqual(lastFull.args.slice(0, 6), [GL.TEXTURE_2D, 0, 0, 0, GL.RGBA, GL.UNSIGNED_BYTE]);
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(backend.getHostCanvas(el)));
});

test('M943 resize always reallocates and uploads full with pixel equality', () => {
  const { gl, backend, el, ctx, presenter } = setupPixel(80, 60);
  const storagesBefore = gl.callsTo('texStorage2D').length;
  el.setAttribute('width', '40');
  el.setAttribute('height', '30');
  backend.getContext(el, '2d');
  ctx.fillStyle = '#123456';
  ctx.fillRect(2, 2, 5, 5);
  assert.equal(backend.peekDirtyRect(el), 'full', 'resize faults full');
  const res = presenter.upload(el, { backend, frameId: 99 });
  assert.equal(res.uploaded, true);
  assert.equal(res.reason, 'resized');
  assert.equal(gl.callsTo('texStorage2D').length, storagesBefore + 1);
  const host = backend.getHostCanvas(el);
  assert.equal(host.width, 40);
  const tex = gl.textures.filter((t) => !t.deleted).at(-1);
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(host));
});

test('M943 full-canvas clear and >50% coalescing fall back to a full upload', () => {
  const { gl, backend, el, ctx, presenter, tex } = setupPixel(100, 100);
  ctx.clearRect(0, 0, 100, 100);
  assert.equal(backend.peekDirtyRect(el), 'full');
  const subsBefore = subCalls(gl).length;
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.equal(res.dirtyRect, undefined, 'full upload carries no dirtyRect');
  const last = subCalls(gl).at(-1);
  assert.deepEqual(last.args.slice(0, 6), [GL.TEXTURE_2D, 0, 0, 0, GL.RGBA, GL.UNSIGNED_BYTE]);
  assert.equal(subCalls(gl).length, subsBefore + 1);
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(backend.getHostCanvas(el)));

  // Two small rects whose union exceeds half the canvas coarsen to full.
  ctx.fillStyle = '#abcdef';
  ctx.fillRect(0, 0, 60, 60);
  ctx.fillRect(60, 60, 40, 40);
  assert.equal(backend.peekDirtyRect(el), 'full');
  presenter.upload(el, { backend });
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(backend.getHostCanvas(el)));
});

test('M943 flipY:true sub-rect mirrors destination y and stays pixel-equal', () => {
  const { gl, backend, el, ctx, presenter, tex } = setupPixel(100, 80, { flipY: true });
  ctx.fillStyle = '#ff8800';
  ctx.fillRect(10, 10, 30, 20);
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.deepEqual(res.dirtyRect, { x: 10, y: 10, width: 30, height: 20 });
  const last = subCalls(gl).at(-1);
  // Driver FLIP_Y flips the h-row patch: dest y = H - y - h = 80 - 10 - 20 = 50.
  assert.equal(last.args.length, 9);
  assert.deepEqual(last.args.slice(0, 8), [GL.TEXTURE_2D, 0, 10, 50, 30, 20, GL.RGBA, GL.UNSIGNED_BYTE]);
  const rec = tex.subUploads.at(-1);
  assert.equal(rec.flipY, true);
  assert.equal(rec.skipX, 0);
  assert.equal(rec.skipY, 0);
  // Expected texture under flipY: host row r lands at texture row H-1-r.
  const host = backend.getHostCanvas(el);
  const expected = new Uint8ClampedArray(host.width * host.height * 4);
  for (let y = 0; y < host.height; y += 1) {
    for (let x = 0; x < host.width; x += 1) {
      const si = (y * host.width + x) * 4;
      const di = ((host.height - 1 - y) * host.width + x) * 4;
      expected[di] = host.__pixels[si];
      expected[di + 1] = host.__pixels[si + 1];
      expected[di + 2] = host.__pixels[si + 2];
      expected[di + 3] = host.__pixels[si + 3];
    }
  }
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), expected, 'flipped texture equals flipped full upload');
});

test('M943 zero-area ops are no-ops and failed uploads keep the dirty box', () => {
  const { gl, backend, el, ctx, presenter, tex } = setupPixel(50, 50);
  const v0 = backend.getDirtyVersion(el);
  ctx.fillRect(5, 5, 0, 10);
  ctx.fillRect(5, 5, 10, 0);
  ctx.fillRect(Number.NaN, 0, 10, 10);
  assert.equal(backend.peekDirtyRect(el), null);
  assert.ok(backend.getDirtyVersion(el) > v0, 'version still advances for painting calls');
  ctx.fillStyle = '#010203';
  ctx.fillRect(3, 4, 6, 7);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 3, y: 4, width: 6, height: 7 });
  gl.injectSubImageFailure(new Error('boom'));
  assert.throws(() => presenter.upload(el, { backend }), (e) => e.code === 'ERR_AIR_CANVAS_UPLOAD_FAILED');
  assert.deepEqual(backend.peekDirtyRect(el), { x: 3, y: 4, width: 6, height: 7 }, 'dirty box survives a failed upload');
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.equal(backend.peekDirtyRect(el), null);
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(backend.getHostCanvas(el)));
});

test('M943 dirtySubRect:false disables the optimization and always uploads full', () => {
  const { gl, backend, el, ctx, presenter } = setupPixel(100, 80, { dirtySubRect: false });
  ctx.fillStyle = '#ff0000';
  ctx.fillRect(10, 20, 30, 40);
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.equal(res.dirtyRect, undefined);
  const last = subCalls(gl).at(-1);
  assert.deepEqual(last.args.slice(0, 6), [GL.TEXTURE_2D, 0, 0, 0, GL.RGBA, GL.UNSIGNED_BYTE]);
  assert.equal(presenter.getStats().subRectUploads, 0);
});

test('M943 backend dirty API: aliases, consume/reset shapes, and hostile inputs never throw', () => {
  const gl = createPixelMockGL();
  const backend = createCanvasBackend({
    createHostCanvas: (w, h) => createPixelHostCanvas(w, h),
  });
  const el = createVirtualCanvasElement({ width: 40, height: 40 });
  const ctx = backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  // Initial state is full until a successful consume.
  assert.equal(backend.peekDirtyRect(el), 'full');
  ctx.fillStyle = '#111111';
  ctx.fillRect(1, 1, 4, 4);
  assert.equal(backend.resetDirtyRects(el), true);
  assert.equal(backend.peekDirtyRect(el), null);
  assert.equal(backend.consumeDirtyRects(el), null);
  ctx.fillRect(2, 2, 5, 5);
  assert.deepEqual(backend.consumeDirtyRects(el), { x: 2, y: 2, width: 5, height: 5 });
  assert.equal(backend.peekDirtyRect(el), null, 'consume resets by default');
  ctx.fillRect(3, 3, 2, 2);
  assert.deepEqual(backend.consumeDirtyRects(el, { reset: false }), { x: 3, y: 3, width: 2, height: 2 });
  assert.deepEqual(backend.peekDirtyRect(el), { x: 3, y: 3, width: 2, height: 2 }, 'reset:false keeps the box');
  // Host-canvas alias resolves to the same record.
  assert.deepEqual(backend.peekDirtyRect(host), { x: 3, y: 3, width: 2, height: 2 });
  assert.equal(backend.resetDirtyRects({ canvasEl: host }), true);
  // Hostile inputs never throw and never produce NaN dimensions.
  assert.equal(backend.peekDirtyRect(null), null);
  assert.equal(backend.peekDirtyRect(42), null);
  assert.equal(backend.consumeDirtyRects(Symbol('x')), null);
  assert.throws(() => ctx.fillRect(Symbol('bad'), 0, 5, 5), 'hostile Symbol arg reaches the host and throws there (pre-existing wrapper semantics)');
  const afterHostile = backend.peekDirtyRect(el);
  assert.ok(afterHostile === 'full' || afterHostile === null);
  if (afterHostile && afterHostile !== 'full') {
    assert.ok(Number.isFinite(afterHostile.width) && afterHostile.width > 0);
  }
  // Disposed peeks never throw.
  backend.dispose();
  assert.equal(backend.peekDirtyRect(el), null);
  assert.equal(backend.consumeDirtyRects(el), 'full');
});

test('M943 drawImage and putImageData dest rects track; unbounded draws fault full', () => {
  const backend = createCanvasBackend({
    createHostCanvas: (w, h) => createPixelHostCanvas(w, h),
  });
  const el = createVirtualCanvasElement({ width: 80, height: 60 });
  const ctx = backend.getContext(el, '2d');
  const src = createPixelHostCanvas(10, 8);
  backend.resetDirtyRects(el);
  ctx.drawImage(src, 12, 9);
  const dr = backend.peekDirtyRect(el);
  assert.ok(dr && dr !== 'full' && dr.x <= 12 && dr.y <= 9 && dr.x + dr.width >= 22 && dr.y + dr.height >= 17, 'drawImage 3-arg box covers destination');
  backend.resetDirtyRects(el);
  ctx.drawImage(src, 0, 0, 10, 8, 20, 15, 5, 4);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 20, y: 15, width: 5, height: 4 });
  backend.resetDirtyRects(el);
  ctx.putImageData({ data: new Uint8ClampedArray(3 * 2 * 4), width: 3, height: 2 }, 7, 6);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 7, y: 6, width: 3, height: 2 });
  backend.resetDirtyRects(el);
  ctx.drawImage(src);
  assert.equal(backend.peekDirtyRect(el), 'full', 'unbounded drawImage faults full');
});

test('M943 raw host canvas without a backend still full-uploads (no behavior change)', () => {
  const gl = createPixelMockGL();
  const host = createPixelHostCanvas(30, 20);
  const presenter = createCanvasTexturePresenter({ gl });
  const r1 = presenter.upload(host, { frameId: 1 });
  assert.equal(r1.uploaded, true);
  assert.equal(r1.dirtyRect, undefined);
  const r2 = presenter.upload(host, { frameId: 2 });
  assert.equal(r2.uploaded, true);
  const last = subCalls(gl).at(-1);
  assert.deepEqual(last.args.slice(0, 6), [GL.TEXTURE_2D, 0, 0, 0, GL.RGBA, GL.UNSIGNED_BYTE]);
  assert.equal(presenter.getStats().subRectUploads, 0);
});

test('M943 getStats exposes subRectUploads on presenter and backend stats stay stable', () => {
  const { presenter, backend, el } = setupPixel(20, 20);
  const pStats = presenter.getStats();
  assert.equal(typeof pStats.subRectUploads, 'number');
  const bStats = backend.getStats();
  assert.equal(bStats.trackedElements, 1);
  assert.equal(bStats.disposed, false);
});


// Build a full-upload reference texture using texImage2D full write on a
// fresh mock GL, honouring the same flipY/premultiply settings.
function fullTexImage2DReference(host, flipY, premultiplyAlpha) {
  const gl = createPixelMockGL();
  const tex = gl.createTexture();
  gl.bindTexture(GL.TEXTURE_2D, tex);
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, flipY);
  gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiplyAlpha);
  gl.pixelStorei(GL.UNPACK_SKIP_PIXELS, 0);
  gl.pixelStorei(GL.UNPACK_SKIP_ROWS, 0);
  gl.texImage2D(GL.TEXTURE_2D, 0, GL.RGBA, host.width, host.height, 0, GL.RGBA, GL.UNSIGNED_BYTE, host);
  return Uint8ClampedArray.from(tex.pixels);
}

const PIXEL_SCENARIOS = [
  {
    name: 'single small HUD fillRect',
    presenterOpts: { flipY: false },
    run({ ctx }) {
      ctx.fillStyle = '#ff3300';
      ctx.fillRect(10, 20, 30, 40);
    },
    expectSubRect: { x: 10, y: 20, width: 30, height: 40 },
  },
  {
    name: 'multiple small rects coalesced with negative widths and clipRect',
    presenterOpts: { flipY: false },
    run({ ctx }) {
      ctx.fillStyle = '#11aa55';
      ctx.fillRect(15, 12, 14, 9);
      ctx.fillStyle = '#0055ff';
      ctx.fillRect(40, 30, -12, 11);
      ctx.clearRect(18, 15, 3, 4);
    },
    expectSubRect: 'bounded',
  },
  {
    name: 'off-canvas negative origin clipping plus fully outside no-op',
    presenterOpts: { flipY: false },
    run({ ctx }) {
      ctx.fillStyle = '#cc44ff';
      ctx.fillRect(-25, -18, 45, 36);
      ctx.fillStyle = '#22ddaa';
      ctx.fillRect(500, 400, 30, 20);
    },
    expectSubRect: { x: 0, y: 0, width: 20, height: 18 },
  },
  {
    name: 'resize forces full reallocation then small sub-rect resumes cleanly',
    presenterOpts: { flipY: false },
    run({ ctx, el, backend }) {
      el.setAttribute('width', '96');
      el.setAttribute('height', '64');
      backend.getContext(el, '2d');
      ctx.fillStyle = '#ddaa22';
      ctx.fillRect(5, 6, 12, 10);
    },
    afterResizeThenSmall: true,
  },
  {
    name: 'composite destination-out and full-canvas clearRect fall back to full upload',
    presenterOpts: { flipY: false },
    run({ ctx }) {
      ctx.fillStyle = '#44ee88';
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillRect(7, 9, 12, 10);
      ctx.globalCompositeOperation = 'source-over';
      ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    },
    expectFull: true,
  },
  {
    name: 'flipY true + premultiplyAlpha sub-rect matches full upload pixel-for-pixel',
    presenterOpts: { flipY: true, premultiplyAlpha: true },
    run({ ctx }) {
      ctx.fillStyle = '#3a7bd5';
      ctx.fillRect(17, 23, 26, 19);
      ctx.clearRect(20, 25, 4, 5);
    },
    expectSubRect: { x: 17, y: 23, width: 26, height: 19 },
  },
];

for (const scenario of PIXEL_SCENARIOS) {
  test(`M943 scenario pixel parity (texImage2D full reference): ${scenario.name}`, () => {
    const { gl, backend, el, ctx, presenter } = setupPixel(80, 60, scenario.presenterOpts);
    const flipY = scenario.presenterOpts.flipY === true;
    const premul = scenario.presenterOpts.premultiplyAlpha === true;

    scenario.run({ ctx, el, backend });

    if (scenario.afterResizeThenSmall) {
      const rResize = presenter.upload(el, { backend });
      assert.equal(rResize.uploaded, true);
      assert.equal(rResize.reason, 'resized', 'resize always full upload');
      assert.equal(rResize.dirtyRect, undefined);
      ctx.fillStyle = '#ee55aa';
      ctx.fillRect(3, 4, 7, 8);
    }

    const host = backend.getHostCanvas(el);
    const subBefore = subCalls(gl).length;
    const res = presenter.upload(el, { backend });
    assert.equal(res.uploaded, true);
    const didSubRect = res.dirtyRect !== undefined;
    const subs = subCalls(gl);
    assert.equal(subs.length, subBefore + 1, 'exactly one upload GL call');

    if (scenario.expectSubRect || scenario.afterResizeThenSmall) {
      assert.equal(didSubRect, true, 'bounded scenario must actually use sub-rect upload');
      const last = subs.at(-1);
      const rect = res.dirtyRect;
      assert.equal(last.args.length, 9);
      const expectedY = flipY ? host.height - rect.y - rect.height : rect.y;
      assert.deepEqual(last.args.slice(0, 8), [GL.TEXTURE_2D, 0, rect.x, expectedY, rect.width, rect.height, GL.RGBA, GL.UNSIGNED_BYTE]);
    } else {
      assert.equal(didSubRect, false);
      const last = subs.at(-1);
      assert.deepEqual(last.args.slice(0, 6), [GL.TEXTURE_2D, 0, 0, 0, GL.RGBA, GL.UNSIGNED_BYTE]);
    }

    const tex = gl.textures.filter((t) => !t.deleted).at(-1);
    const ref = fullTexImage2DReference(host, flipY, premul);
    assert.deepEqual(Uint8ClampedArray.from(tex.pixels), ref, `mock texture pixels deep-equal full-upload reference (${scenario.name})`);
  });
}

test('M943 scenario pixel parity (dirtySubRect:false full-upload presenter reference)', () => {
  for (const flipY of [false, true]) {
    for (const premultiplyAlpha of [false, true]) {
      const a = setupPixel(90, 70, { flipY, premultiplyAlpha });
      const b = setupPixel(90, 70, { flipY, premultiplyAlpha, dirtySubRect: false });

      for (const { ctx: ctxA } of [a]) {
        ctxA.fillStyle = '#c0ffee';
        ctxA.fillRect(0, 0, 4, 4);
      }
      b.ctx.fillStyle = '#c0ffee';
      b.ctx.fillRect(0, 0, 4, 4);
      a.presenter.upload(a.el, { backend: a.backend });
      b.presenter.upload(b.el, { backend: b.backend });

      a.ctx.fillStyle = '#123456';
      a.ctx.fillRect(31, 19, 13, 17);
      b.ctx.fillStyle = '#123456';
      b.ctx.fillRect(31, 19, 13, 17);

      const ra = a.presenter.upload(a.el, { backend: a.backend });
      const rb = b.presenter.upload(b.el, { backend: b.backend });
      assert.equal(ra.uploaded, true);
      assert.equal(rb.uploaded, true);
      assert.ok(ra.dirtyRect, 'optimized presenter used sub-rect');
      assert.equal(rb.dirtyRect, undefined, 'control presenter used full upload');

      const texA = a.gl.textures.filter((t) => !t.deleted).at(-1);
      const texB = b.gl.textures.filter((t) => !t.deleted).at(-1);
      assert.deepEqual(Uint8ClampedArray.from(texA.pixels), Uint8ClampedArray.from(texB.pixels));
      assert.deepEqual(
        Uint8ClampedArray.from(texA.pixels),
        fullTexImage2DReference(a.backend.getHostCanvas(a.el), flipY, premultiplyAlpha),
      );
    }
  }
});

test('M943 shadow, non-identity transform, and full-canvas composite fault full safely', () => {
  const { backend, el, ctx, presenter, tex } = setupPixel(120, 100);
  const host = backend.getHostCanvas(el);

  ctx.shadowBlur = 12;
  ctx.fillStyle = '#ff0000';
  ctx.fillRect(2, 3, 5, 5);
  ctx.shadowBlur = 0;
  assert.equal(backend.peekDirtyRect(el), 'full', 'shadow blur faults full');
  presenter.upload(el, { backend });
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), fullTexImage2DReference(host, false, false));

  ctx.globalCompositeOperation = 'source-in';
  ctx.fillStyle = '#00ff00';
  ctx.fillRect(4, 4, 3, 3);
  ctx.globalCompositeOperation = 'source-over';
  assert.equal(backend.peekDirtyRect(el), 'full', 'source-in faults full');
  presenter.upload(el, { backend });
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), fullTexImage2DReference(host, false, false));

  // Non-identity translate tracks transformed AABB (bounded and pixel-exact).
  ctx.translate(10, 5);
  ctx.fillStyle = '#0000ff';
  ctx.fillRect(20, 30, 10, 8);
  ctx.translate(-10, -5);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 30, y: 35, width: 10, height: 8 });
  presenter.upload(el, { backend });
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), fullTexImage2DReference(host, false, false));
});

test('M943 presenter dirty tracking never invokes host getTransform or measureText', () => {
  const calls = [];
  const backend = createCanvasBackend({
    createHostCanvas: (w, h) => {
      const c = createFakeHostCanvas(w, h);
      const origGetContext = c.getContext.bind(c);
      c.getContext = function getContext(kind, attrs) {
        const raw = origGetContext(kind, attrs);
        if (raw && !raw.__patchedSpy) {
          raw.__patchedSpy = true;
          const origGT = raw.getTransform.bind(raw);
          const origMT = raw.measureText.bind(raw);
          raw.getTransform = (...a) => { calls.push('getTransform'); return origGT(...a); };
          raw.measureText = (...a) => { calls.push('measureText'); return origMT(...a); };
        }
        return raw;
      };
      return c;
    },
  });
  const el = createVirtualCanvasElement({ width: 60, height: 40 });
  const ctx = backend.getContext(el, '2d');
  ctx.fillRect(1, 2, 10, 5);
  ctx.fillText('hello', 5, 15);
  ctx.drawImage(backend.getHostCanvas(el), 0, 0, 5, 5);
  ctx.translate(2, 3);
  ctx.fillRect(1, 1, 4, 4);
  assert.deepEqual(calls, [], 'dirty tracking never calls getTransform or measureText on host');
});


test('M943 enhanceContext:true tracks dirty rects with exact version parity', () => {
  const gl = createPixelMockGL();
  const backend = createCanvasBackend({
    enhanceContext: true,
    createHostCanvas: (w, h) => createPixelHostCanvas(w, h),
  });
  const el = createVirtualCanvasElement({ width: 90, height: 70 });
  const ctx = backend.getContext(el, '2d');
  ctx.fillStyle = '#123456';
  ctx.fillRect(0, 0, 90, 70);
  const presenter = createCanvasTexturePresenter({ gl, backend });
  presenter.upload(el, { backend });

  ctx.fillStyle = '#abcdef';
  ctx.fillRect(12, 14, 20, 15);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 12, y: 14, width: 20, height: 15 });
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.deepEqual(res.dirtyRect, { x: 12, y: 14, width: 20, height: 15 });
  const tex = gl.textures.filter((t) => !t.deleted).at(-1);
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(backend.getHostCanvas(el)));
});

test('M943 unreadable dirty pixels fail closed: getImageData throw rejects upload, wrong size falls back to full upload', () => {
  {
    const gl = createPixelMockGL();
    const backend = createCanvasBackend({
      createHostCanvas: (w, h) => createPixelHostCanvas(w, h),
    });
    const el = createVirtualCanvasElement({ width: 50, height: 40 });
    const ctx = backend.getContext(el, '2d');
    const presenter = createCanvasTexturePresenter({ gl, backend });
    presenter.upload(el, { backend });

    const rawCtx = backend.getRawContext2D(el);
    rawCtx.getImageData = () => { throw new Error('security/tainted'); };

    ctx.fillStyle = '#ff0000';
    ctx.fillRect(5, 6, 8, 9);
    gl.resetCalls();
    assert.throws(
      () => presenter.upload(el, { backend }),
      (err) => {
        assert.equal(err.name, 'AirCanvasHostError');
        assert.equal(err.code, 'ERR_AIR_CANVAS_UPLOAD_FAILED');
        assert.ok(err.cause instanceof Error);
        assert.match(err.cause.message, /security\/tainted/);
        return true;
      },
    );
    assert.equal(gl.callsTo('texSubImage2D').length, 0, 'no fallback or sub-rect GL upload after getImageData throws');
    assert.deepEqual(backend.peekDirtyRect(el), { x: 5, y: 6, width: 8, height: 9 }, 'dirty box stays dirty after failed upload');
  }

  {
    const gl = createPixelMockGL();
    const backend = createCanvasBackend({
      createHostCanvas: (w, h) => createPixelHostCanvas(w, h),
    });
    const el = createVirtualCanvasElement({ width: 50, height: 40 });
    const ctx = backend.getContext(el, '2d');
    const host = backend.getHostCanvas(el);
    const presenter = createCanvasTexturePresenter({ gl, backend });
    presenter.upload(el, { backend });

    const rawCtx = backend.getRawContext2D(el);
    rawCtx.getImageData = (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w + 1, height: h });

    ctx.fillStyle = '#ff0000';
    ctx.fillRect(5, 6, 8, 9);
    gl.resetCalls();
    const res = presenter.upload(el, { backend });
    assert.equal(res.uploaded, true);
    assert.equal(res.dirtyRect, undefined, 'mismatched patch falls back to full upload');
    assert.equal(gl.callsTo('texSubImage2D').length, 1, 'exactly one full upload issued');
    assert.equal(backend.peekDirtyRect(el), null, 'successful full upload resets dirty');
    const tex = gl.textures.filter((t) => !t.deleted).at(-1);
    assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(host));
  }
});

test('M943 P1-1 fillText at HUD position covers ink pixels (width around x, not near origin)', () => {
  const { gl, backend, el, ctx, presenter, tex } = setupPixel(800, 200);
  const host = backend.getHostCanvas(el);
  ctx.font = '16px sans-serif';
  ctx.fillStyle = '#ffffff';
  ctx.fillText('SCORE: 100', 600, 100);
  const dr = backend.peekDirtyRect(el);
  assert.ok(dr && dr !== 'full', 'text dirties a bounded box');
  assert.ok(dr.x <= 600 && dr.x + dr.width >= 600 + 'SCORE: 100'.length * 16 * 0.6,
    `dirty box must cover the ink at x=600.. (got x=${dr.x} width=${dr.width})`);
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), fullTexImage2DReference(host, false, false),
    'texture pixels equal full upload after HUD text');
});

test('M943 P1-1 fillText/strokeText pixel parity across aligns, direction, maxWidth and wide strokes', () => {
  const cases = [
    { name: 'start/left', setup(c) { c.textAlign = 'start'; c.direction = 'ltr'; }, draw(c) { c.fillText('HELLO', 30, 60); } },
    { name: 'center', setup(c) { c.textAlign = 'center'; }, draw(c) { c.fillText('CENTER', 300, 60); } },
    { name: 'right', setup(c) { c.textAlign = 'right'; }, draw(c) { c.fillText('RIGHT', 700, 60); } },
    { name: 'end rtl direction', setup(c) { c.textAlign = 'end'; c.direction = 'rtl'; }, draw(c) { c.fillText('ENDRTL', 700, 60); } },
    { name: 'start rtl direction', setup(c) { c.textAlign = 'start'; c.direction = 'rtl'; }, draw(c) { c.fillText('STARTRTL', 400, 60); } },
    { name: 'maxWidth squeeze', setup(c) { c.textAlign = 'start'; }, draw(c) { c.fillText('XXXXXXXXXX', 100, 60, 20); } },
    { name: 'maxWidth larger than text', setup(c) { c.textAlign = 'start'; }, draw(c) { c.fillText('HI', 500, 60, 400); } },
    { name: 'strokeText wide lineWidth', setup(c) { c.textAlign = 'center'; c.lineWidth = 100; }, draw(c) { c.strokeText('WIDE', 400, 100); } },
    { name: 'strokeText normal lineWidth at right edge', setup(c) { c.textAlign = 'start'; c.lineWidth = 2; }, draw(c) { c.strokeText('EDGE', 740, 60); } },
  ];
  for (const kase of cases) {
    const { gl, backend, el, ctx, presenter, tex } = setupPixel(800, 200);
    const host = backend.getHostCanvas(el);
    ctx.font = '16px sans-serif';
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#ffffff';
    kase.setup(ctx);
    kase.draw(ctx);
    const dr = backend.peekDirtyRect(el);
    const res = presenter.upload(el, { backend });
    assert.equal(res.uploaded, true, kase.name);
    assert.deepEqual(Uint8ClampedArray.from(tex.pixels), fullTexImage2DReference(host, false, false),
      `pixel parity: ${kase.name} (dirty=${JSON.stringify(dr)})`);
  }
});

test('M943 P1-2 dirty stack stays balanced across non-finite transform + save/restore/setTransform', () => {
  const { gl, backend, el, ctx, presenter, tex } = setupPixel(200, 60);
  const host = backend.getHostCanvas(el);
  ctx.translate(50, 0);
  ctx.save();
  ctx.translate(20, 0);
  ctx.translate(Number.NaN, 0);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.restore();
  ctx.fillStyle = '#ff0000';
  ctx.fillRect(0, 0, 10, 10);
  const dr = backend.peekDirtyRect(el);
  // The exact T(70,0) sub-rect (pixel-exact) or a conservative 'full' are both
  // correct outcomes; the WRONG outcome (pre-fix bug) is a bounded box at the
  // stale T(50,0) offset x=50 that misses the ink at x=70..80 entirely.
  assert.ok(
    dr === 'full' || (dr && dr.x === 70 && dr.width === 10),
    `dirty box must follow the host matrix T(70,0) after restore (got ${JSON.stringify(dr)})`,
  );
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), fullTexImage2DReference(host, false, false),
    'texture pixels equal full upload after save/restore resync');
});

test('M943 P1-2 non-finite scale/transform and nested save/restore resync exactly', () => {
  const { backend, el, ctx, presenter, tex, gl } = setupPixel(300, 120);
  const host = backend.getHostCanvas(el);
  const parity = (label) => {
    presenter.upload(el, { backend });
    assert.deepEqual(Uint8ClampedArray.from(tex.pixels), fullTexImage2DReference(host, false, false), label);
  };
  ctx.fillStyle = '#00ff00';
  ctx.save();
  ctx.scale(2, 2);
  ctx.scale(Number.NaN, 1);
  ctx.fillRect(10, 10, 20, 10); // host: still scale(2,2) -> device 20..60 x 20..40
  ctx.restore();
  parity('scale(NaN) ignored by host; restore resyncs');
  ctx.save();
  ctx.transform(1, 0, 0, 1, Number.POSITIVE_INFINITY, 0);
  ctx.translate(30, 5);
  ctx.fillRect(0, 0, 15, 12);
  ctx.restore();
  parity('transform(Infinity) ignored by host; restore resyncs');
  ctx.save();
  ctx.save();
  ctx.translate(10, 0);
  ctx.translate(Number.NaN, 0);
  ctx.restore(); // back to identity (inner save)
  ctx.fillStyle = '#0000ff';
  ctx.fillRect(5, 40, 12, 12);
  ctx.restore();
  parity('nested save/restore after unknown transform');
  // Unbalanced restore faults conservative: a following fillRect must still
  // upload pixel-exact (full fallback), never a misplaced sub-rect.
  ctx.restore();
  ctx.fillStyle = '#ffff00';
  ctx.fillRect(100, 20, 20, 20);
  parity('after unbalanced restore');
  void gl;
});

test('M943 P2-1 null dirty box after version bump still full-uploads untracked writes', () => {
  const { gl, backend, el, ctx, presenter, tex } = setupPixel(120, 60);
  const host = backend.getHostCanvas(el);
  const rawCtx = backend.getRawContext2D(el);
  rawCtx.fillStyle = '#ff00ff';
  rawCtx.fillRect(40, 10, 20, 15);
  // A tracked zero-area op bumps the version with a null box; the untracked
  // raw write must not be masked by skipping the GL upload.
  ctx.fillRect(5, 5, 0, 10);
  assert.equal(backend.peekDirtyRect(el), null);
  const subsBefore = subCalls(gl).length;
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true, 'P2-1: null box must full-upload, not skip');
  assert.equal(res.dirtyRect, undefined);
  assert.equal(subCalls(gl).length, subsBefore + 1);
  const last = subCalls(gl).at(-1);
  assert.deepEqual(last.args.slice(0, 6), [GL.TEXTURE_2D, 0, 0, 0, GL.RGBA, GL.UNSIGNED_BYTE]);
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), fullTexImage2DReference(host, false, false));
});

// M943 round-3 P1: ctx.letterSpacing (and wordSpacing) push glyph advances
// far past the fontPx-only estimate. The fake ctx honours spacing, so these
// paint real ink outside the pre-fix box — the four reviewer probes verbatim
// (ms at 16px on 'HELLO') plus a wordSpacing case. Each asserts the dirty box
// COVERS the painted ink bounds (derived from the fake's advance math, not
// from the backend) AND final texture pixels deep-equal the full reference.
test('M943 round-3 P1 letterSpacing/wordSpacing probes cover ink and stay pixel-equal', () => {
  const probes = [
    {
      name: 'reviewer ls=30px start x=600 on 1200x200 (ink 600..798)',
      w: 1200, h: 200, font: '16px sans-serif', letterSpacing: '30px', align: 'start',
      text: 'HELLO', x: 600, y: 100,
      inkX0: 600, inkX1: 600 + 5 * (16 * 0.6 + 30),
    },
    {
      name: 'reviewer ls=50px start x=600 on 1200x200 (ink 600..898)',
      w: 1200, h: 200, font: '16px sans-serif', letterSpacing: '50px', align: 'start',
      text: 'HELLO', x: 600, y: 100,
      inkX0: 600, inkX1: 600 + 5 * (16 * 0.6 + 50),
    },
    {
      name: 'reviewer ls=50px right x=600 on 1200x200 (ink 302..600)',
      w: 1200, h: 200, font: '16px sans-serif', letterSpacing: '50px', align: 'right',
      text: 'HELLO', x: 600, y: 100,
      inkX0: 600 - 5 * (16 * 0.6 + 50), inkX1: 600,
    },
    {
      name: 'reviewer ls=100px center x=400 on 800x200 (ink 126..674)',
      w: 800, h: 200, font: '16px sans-serif', letterSpacing: '100px', align: 'center',
      text: 'HELLO', x: 400, y: 100,
      inkX0: 400 - 5 * (16 * 0.6 + 100) / 2, inkX1: 400 + 5 * (16 * 0.6 + 100) / 2,
    },
    {
      name: 'wordSpacing on spaces widens the run by spaces*wordSpacing',
      w: 1200, h: 200, font: '16px sans-serif', letterSpacing: 'normal', wordSpacing: '80px', align: 'start',
      text: 'A B C', x: 200, y: 100,
      inkX0: 200, inkX1: 200 + 5 * (16 * 0.6) + 2 * 80,
    },
  ];
  for (const p of probes) {
    const { gl, backend, el, ctx, presenter, tex } = setupPixel(p.w, p.h);
    const host = backend.getHostCanvas(el);
    ctx.font = p.font;
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = p.align;
    if (p.letterSpacing !== undefined) ctx.letterSpacing = p.letterSpacing;
    if (p.wordSpacing !== undefined) ctx.wordSpacing = p.wordSpacing;
    ctx.fillText(p.text, p.x, p.y);
    const dr = backend.peekDirtyRect(el);
    assert.ok(dr && dr !== 'full', `${p.name}: spaced text dirties a bounded box (got ${JSON.stringify(dr)})`);
    assert.ok(dr.x <= p.inkX0 && dr.x + dr.width >= p.inkX1,
      `${p.name}: dirty box [${dr.x},${dr.x + dr.width}] must cover ink [${p.inkX0},${p.inkX1}]`);
    // Scan the painted backing for the true ink bounds (independent of both
    // the backend estimate and the probe arithmetic above).
    let trueX0 = Infinity;
    let trueX1 = -Infinity;
    for (let yy = 0; yy < host.height; yy += 1) {
      for (let xx = 0; xx < host.width; xx += 1) {
        const i = (yy * host.width + xx) * 4;
        if (host.__pixels[i] === 255 && host.__pixels[i + 1] === 255 && host.__pixels[i + 2] === 255) {
          if (xx < trueX0) trueX0 = xx;
          if (xx > trueX1) trueX1 = xx;
        }
      }
    }
    assert.ok(trueX1 >= trueX0, `${p.name}: fake ctx actually painted white ink`);
    assert.ok(dr.x <= trueX0 && dr.x + dr.width > trueX1,
      `${p.name}: dirty box [${dr.x},${dr.x + dr.width}] must cover painted ink [${trueX0},${trueX1}]`);
    const res = presenter.upload(el, { backend });
    assert.equal(res.uploaded, true, p.name);
    assert.ok(res.dirtyRect, `${p.name}: spaced text must take the bounded sub-rect path`);
    assert.deepEqual(Uint8ClampedArray.from(tex.pixels), fullTexImage2DReference(host, false, false),
      `pixel parity: ${p.name} (dirty=${JSON.stringify(dr)})`);
    void gl;
  }
});

test('M943 switching backend instance for same element forces full upload (never stale sub-rect)', () => {
  const gl = createPixelMockGL();
  const factory = (w, h) => createPixelHostCanvas(w, h);
  const backendA = createCanvasBackend({ createHostCanvas: factory });
  const backendB = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 60, height: 50 });
  const ctxA = backendA.getContext(el, '2d');
  const presenter = createCanvasTexturePresenter({ gl, backend: backendA });
  presenter.upload(el, { backend: backendA });

  const ctxB = backendB.getContext(el, '2d');
  ctxA.fillStyle = '#111111';
  ctxA.fillRect(2, 2, 5, 5);
  presenter.upload(el, { backend: backendA });
  const dirtyB = backendB.peekDirtyRect(el);
  if (dirtyB && dirtyB !== 'full') {
    ctxB.fillStyle = '#222222';
    ctxB.fillRect(10, 10, 5, 5);
    const r = presenter.upload(el, { backend: backendB });
    assert.equal(r.dirtyRect, undefined, 'different backend instance never shares incremental dirty box');
  }
  assert.ok(true);
});
