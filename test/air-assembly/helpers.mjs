import fs from 'node:fs';
import { setDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';

export { createMockGL2, fetchInstancedAttribute };

/**
 * Wrap a mock GL2 with the minimal framebuffer/render-target surface the M548 backdrop blur pass
 * uses (default FBO pool + blur programs) while inheriting the base mock's instanced-draw recording.
 * Lets assembly tests pass `createBackdropBlurPass({ gl })` without a custom blur hook or external
 * page-0 texture shim.
 */
export function createBackdropCapableGL2(baseGl = createMockGL2({})) {
  const gl = Object.create(baseGl);
  const state = { drawFb: null, readFb: null, nextId: 1, passDraws: [] };
  gl.FRAMEBUFFER = baseGl.FRAMEBUFFER === undefined ? 0x8d40 : baseGl.FRAMEBUFFER;
  gl.DRAW_FRAMEBUFFER = baseGl.DRAW_FRAMEBUFFER === undefined ? 0x8ca9 : baseGl.DRAW_FRAMEBUFFER;
  gl.READ_FRAMEBUFFER = baseGl.READ_FRAMEBUFFER === undefined ? 0x8ca8 : baseGl.READ_FRAMEBUFFER;
  gl.FRAMEBUFFER_BINDING = 0x8ca6;
  gl.DRAW_FRAMEBUFFER_BINDING = 0x8ca6;
  gl.READ_FRAMEBUFFER_BINDING = 0x8ca8;
  gl.COLOR_ATTACHMENT0 = 0x8ce0;
  gl.FRAMEBUFFER_COMPLETE = 0x8cd5;
  gl.RENDERBUFFER = 0x8d41;
  gl.DEPTH24_STENCIL8 = 0x88f0;
  gl.DEPTH_STENCIL_ATTACHMENT = 0x821a;
  gl.bindFramebuffer = (target, framebuffer) => {
    if (target === gl.READ_FRAMEBUFFER) state.readFb = framebuffer || null;
    else if (target === gl.DRAW_FRAMEBUFFER) state.drawFb = framebuffer || null;
    else {
      state.drawFb = framebuffer || null;
      state.readFb = framebuffer || null;
    }
  };
  const inheritedGetParameter = baseGl.getParameter;
  gl.getParameter = (pname) => {
    if (pname === gl.DRAW_FRAMEBUFFER_BINDING || pname === gl.FRAMEBUFFER_BINDING) return state.drawFb;
    if (pname === gl.READ_FRAMEBUFFER_BINDING) return state.readFb;
    return typeof inheritedGetParameter === 'function' ? inheritedGetParameter.call(baseGl, pname) : undefined;
  };
  gl.createFramebuffer = () => ({ __mockFramebuffer: true, id: state.nextId++, attachments: new Map() });
  gl.deleteFramebuffer = () => {};
  gl.framebufferTexture2D = (target, attachment, _textarget, texture) => {
    const fb = target === gl.READ_FRAMEBUFFER ? state.readFb : state.drawFb;
    if (fb && fb.attachments) fb.attachments.set(attachment, texture);
  };
  gl.framebufferRenderbuffer = () => {};
  gl.checkFramebufferStatus = () => gl.FRAMEBUFFER_COMPLETE;
  gl.drawBuffers = () => {};
  gl.createRenderbuffer = () => ({ __mockRenderbuffer: true, id: state.nextId++ });
  gl.bindRenderbuffer = () => {};
  gl.renderbufferStorage = () => {};
  gl.deleteRenderbuffer = () => {};
  gl.texImage2D = () => {};
  gl.copyTexSubImage2D = () => {};
  gl.blitFramebuffer = () => {};
  gl.drawArrays = (mode, first, count) => {
    state.passDraws.push({ mode, first, count });
    return undefined;
  };
  gl.uniform1fv = () => {};
  gl.uniform4f = () => {};
  gl.__backdropState = state;
  return gl;
}

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const LAYOUT_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);

export function readFontShaperWasm() {
  return new Uint8Array(fs.readFileSync(WASM_URL));
}

export function readLayoutWasm() {
  return new Uint8Array(fs.readFileSync(LAYOUT_WASM_URL));
}

setDefaultLayoutWasmSource(readLayoutWasm());

// Minimal valid TrueType font builder (same deterministic fixture shape used by air-font tests).
// By default maps A(65)->glyph1 adv=600, V(86)->glyph2 adv=620, U+4E00->glyph3 adv=1000;
// hhea ascent=800, descent=-200, lineGap=0; kern (1,2) = -50 units.
// `codePoints` / `advances` (parallel arrays) build subset faces (e.g. Latin-only vs CJK-only);
// default output is byte-identical to the original fixed three-glyph fixture.
export function buildTestTtf({
  unitsPerEm = 1000,
  codePoints = [65, 86, 0x4e00],
  advances = [600, 620, 1000],
  ascent = 800,
  descent = -200,
} = {}) {
  const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
  const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
  const pushU32 = (arr, v) => {
    arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  };
  const bytesOf = (fn) => { const out = []; fn(out); return Uint8Array.from(out); };

  const glyphs = codePoints
    .map((cp, index) => ({ cp, adv: advances[index] !== undefined ? Number(advances[index]) : 600 }))
    .sort((a, b) => a.cp - b.cp);
  const glyphCount = glyphs.length;
  const segCount = glyphCount + 1;
  let pow = 1;
  let entrySelector = 0;
  while (pow * 2 <= segCount) { pow *= 2; entrySelector += 1; }
  const searchRange = pow * 2;
  const rangeShift = segCount * 2 - searchRange;
  const cmapLength = 16 + 8 * segCount;

  const cmap = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 2);
    pushU16(b, 3); pushU16(b, 1); pushU32(b, 20);
    pushU16(b, 0); pushU16(b, 3); pushU32(b, 20);
    pushU16(b, 4); pushU16(b, cmapLength); pushU16(b, 0);
    pushU16(b, segCount * 2); pushU16(b, searchRange); pushU16(b, entrySelector); pushU16(b, rangeShift);
    for (const g of glyphs) pushU16(b, g.cp);
    pushU16(b, 0xffff);
    pushU16(b, 0);
    for (const g of glyphs) pushU16(b, g.cp);
    pushU16(b, 0xffff);
    for (let i = 0; i < glyphCount; i += 1) pushI16(b, (i + 1) - glyphs[i].cp);
    pushI16(b, 1);
    for (let i = 0; i < segCount; i += 1) pushU16(b, 0);
  });

  const head = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU32(b, 0x00010000); pushU32(b, 0); pushU32(b, 0x5f0f3cf5);
    pushU16(b, 0x0003); pushU16(b, unitsPerEm);
    pushU32(b, 0); pushU32(b, 0); pushU32(b, 0); pushU32(b, 0);
    pushI16(b, 0); pushI16(b, -200); pushI16(b, 1000); pushI16(b, 800);
    pushU16(b, 0); pushU16(b, 8); pushI16(b, 2); pushI16(b, 0); pushI16(b, 0);
  });

  const hhea = bytesOf((b) => {
    pushU32(b, 0x00010000);
    pushI16(b, ascent); pushI16(b, descent); pushI16(b, 0);
    pushU16(b, 1000); pushI16(b, 0); pushI16(b, 0); pushI16(b, 1000);
    pushI16(b, 1); pushI16(b, 0); pushI16(b, 0);
    for (let i = 0; i < 4; i += 1) pushI16(b, 0);
    pushI16(b, 0); pushU16(b, glyphCount + 1);
  });

  const maxp = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU16(b, glyphCount + 1);
    for (let i = 0; i < 13; i += 1) pushU16(b, 0);
  });

  const hmtx = bytesOf((b) => {
    pushU16(b, 500); pushI16(b, 0);
    for (const g of glyphs) { pushU16(b, g.adv); pushI16(b, 0); }
  });

  const loca = bytesOf((b) => {
    for (let i = 0; i <= glyphCount + 1; i += 1) pushU16(b, 0);
  });

  const kern = bytesOf((b) => {
    if (glyphCount >= 2) {
      pushU16(b, 0); pushU16(b, 1);
      pushU16(b, 0); pushU16(b, 26); pushU16(b, 1);
      pushU16(b, 2); pushU16(b, 12); pushU16(b, 1); pushU16(b, 0);
      pushU16(b, 1); pushU16(b, 2); pushI16(b, -50);
      pushU16(b, 2); pushU16(b, 1); pushI16(b, -30);
    } else {
      pushU16(b, 0); pushU16(b, 0);
    }
  });

  const tables = [
    ['cmap', cmap],
    ['glyf', new Uint8Array(0)],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['kern', kern],
  ].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const numTables = tables.length;
  const headerSize = 12 + numTables * 16;
  let total = headerSize;
  const offsets = [];
  for (const [, data] of tables) {
    const aligned = (data.byteLength + 3) & ~3;
    offsets.push(total);
    total += aligned;
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, numTables, false);
  dv.setUint16(6, 64, false);
  dv.setUint16(8, 0, false);
  dv.setUint16(10, 0, false);
  tables.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k += 1) out[rec + k] = tag.charCodeAt(k);
    dv.setUint32(rec + 8, offsets[i], false);
    dv.setUint32(rec + 12, data.byteLength, false);
    out.set(data, offsets[i]);
  });
  return out;
}

export function makeFakeGlyph(codePoint, font) {
  const f = font && typeof font === 'object' ? font : {};
  const sizePx = Number.isFinite(Number(f.sizePx)) && Number(f.sizePx) > 0 ? Number(f.sizePx) : 16;
  const width = Math.ceil(sizePx) + 4;
  const height = Math.ceil(sizePx) + 4;
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 31 + codePoint) & 0xff;
  const family = f.family || 'font';
  const weight = f.weight === undefined ? 400 : Number(f.weight);
  const style = f.style || 'normal';
  const key = `${family}|${weight}|${style}|${sizePx}|${codePoint}`;
  return {
    key,
    codePoint,
    family,
    weight,
    style,
    sizePx,
    width,
    height,
    bearingX: 2,
    baselineY: height - 2,
    padding: 2,
    data,
    advancePx: sizePx * 0.5,
  };
}

export function createFakePlatform(options = {}) {
  const state = {
    viewport: { ...(options.viewport || { width: 800, height: 600, dpr: 1 }) },
    gl: options.gl || createMockGL2({}),
    queue: new Map(),
    nextFrameId: 1,
    clock: options.startTime === undefined ? 1000 : options.startTime,
    published: [],
    rasterizeCalls: [],
    loadFontCalls: [],
    fetchCalls: [],
    decodeImageCalls: [],
    cancelledFrames: [],
    inputSubscribers: [],
    resizeSubscribers: [],
  };
  let platform;
  platform = {
    __state: state,
    getScreenCanvas() {
      if (!state.canvas) state.canvas = { id: 'air-canvas', width: state.viewport.width, height: state.viewport.height };
      return state.canvas;
    },
    getWebGL2Context() {
      if (typeof options.getWebGL2Context === 'function') return options.getWebGL2Context(platform);
      return state.gl;
    },
    getViewport() {
      return { ...state.viewport };
    },
    now() {
      state.clock += 1;
      return state.clock;
    },
    requestFrame(cb) {
      if (typeof options.requestFrame === 'function') return options.requestFrame(cb, state);
      const id = state.nextFrameId;
      state.nextFrameId += 1;
      state.queue.set(id, cb);
      return id;
    },
    cancelFrame(id) {
      state.cancelledFrames.push(id);
      state.queue.delete(id);
    },
    loadFont(family, bytes) {
      state.loadFontCalls.push({ family, bytes });
      if (typeof options.loadFont === 'function') return options.loadFont(family, bytes);
      return Promise.resolve({ family });
    },
    rasterizeGlyph(codePoint, font) {
      state.rasterizeCalls.push({ codePoint, font: font && typeof font === 'object' ? { ...font } : font });
      if (typeof options.rasterizeGlyph === 'function') return options.rasterizeGlyph(codePoint, font);
      return makeFakeGlyph(codePoint, font);
    },
    decodeImage(src) {
      state.decodeImageCalls.push(src);
      if (typeof options.decodeImage === 'function') return options.decodeImage(src);
      return Promise.resolve({ image: { src }, width: 1, height: 1 });
    },
    fetchBytes(url) {
      state.fetchCalls.push(url);
      if (typeof options.fetchBytes === 'function') return Promise.resolve(options.fetchBytes(url));
      return Promise.resolve(new Uint8Array([0]));
    },
    onInput(cb) {
      state.inputSubscribers.push(cb);
      return () => {
        const idx = state.inputSubscribers.indexOf(cb);
        if (idx >= 0) state.inputSubscribers.splice(idx, 1);
      };
    },
    onResize(cb) {
      state.resizeSubscribers.push(cb);
      return () => {
        const idx = state.resizeSubscribers.indexOf(cb);
        if (idx >= 0) state.resizeSubscribers.splice(idx, 1);
      };
    },
    createDocumentShim(factory) {
      return typeof factory === 'function' ? factory(platform) : {};
    },
  };
  if (options.publishDiagnostics !== false) {
    platform.publishDiagnostics = (snapshot) => {
      state.published.push(snapshot);
      return snapshot;
    };
  }
  return platform;
}

/** Invoke queued frame callbacks (including ones queued while draining). */
export function drainFrames(platform, options = {}) {
  const state = platform && platform.__state ? platform.__state : null;
  if (!state) throw new TypeError('drainFrames requires a fake platform from createFakePlatform');
  const maxSteps = options.maxSteps === undefined ? 40 : options.maxSteps;
  const results = [];
  let steps = 0;
  while (state.queue.size > 0 && steps < maxSteps) {
    const first = state.queue.entries().next().value;
    const [id, cb] = first;
    state.queue.delete(id);
    steps += 1;
    state.clock += 1;
    results.push(cb(state.clock));
  }
  return { steps, results, remaining: state.queue.size };
}

/** Update the fake platform viewport and notify all onResize subscribers. */
export function emitResize(platform, viewport) {
  const state = platform && platform.__state ? platform.__state : null;
  if (!state) throw new TypeError('emitResize requires a fake platform from createFakePlatform');
  state.viewport = { ...(viewport || state.viewport) };
  let notified = 0;
  for (const cb of [...state.resizeSubscribers]) {
    notified += 1;
    cb({ ...state.viewport });
  }
  return notified;
}

export function createFakeBrowserEnv(options = {}) {
  const gl = options.gl || createMockGL2({});
  const state = {
    gl,
    raf: new Map(),
    nextRafId: 1,
    clock: options.startTime === undefined ? 2000 : options.startTime,
    width: options.width === undefined ? 640 : options.width,
    height: options.height === undefined ? 480 : options.height,
    dpr: options.dpr === undefined ? 1 : options.dpr,
    fontFaces: [],
    fontFacesAdded: [],
    fillTexts: [],
    offscreenCanvasCount: 0,
    record: {
      createdTags: [],
      getContextCalls: [],
      rafCalls: 0,
      cafCalls: [],
      fetchCalls: [],
      appended: [],
    },
  };
  const make2dContext = (canvas) => {
    const ctx = {
      font: '',
      textBaseline: '',
      textAlign: '',
      fillStyle: '',
      clearRect() {},
      fillText(text, x, y) {
        state.fillTexts.push({ text, x, y, font: ctx.font, canvas });
      },
      getImageData(sx, sy, w, h) {
        const data = new Uint8ClampedArray(w * h * 4);
        for (let py = 0; py < h; py += 1) {
          for (let px = 0; px < w; px += 1) {
            const coverage = px > 1 && py > 1 && px < w - 1 && py < h - 1 ? 200 : 0;
            data[(py * w + px) * 4 + 3] = coverage;
          }
        }
        return { data, width: w, height: h };
      },
    };
    return ctx;
  };
  if (typeof options.FontFace === 'function') {
    state.FontFaceCtor = options.FontFace;
  } else if (options.FontFace === null) {
    state.FontFaceCtor = undefined;
  } else {
    state.FontFaceCtor = class FakeFontFace {
      constructor(family, source) {
        this.family = family;
        this.source = source;
        this.status = 'unloaded';
        state.fontFaces.push(this);
      }
      load() {
        this.status = 'loaded';
        return Promise.resolve(this);
      }
    };
  }
  const realDocument = options.realDocument || {
    fonts: {
      add(face) {
        state.fontFacesAdded.push(face);
        return face;
      },
    },
    createElement(tag) {
      if (tag !== 'canvas') return { tagName: String(tag).toUpperCase() };
      state.offscreenCanvasCount += 1;
      const canvas = {
        tagName: 'CANVAS',
        width: 0,
        height: 0,
        getContext(type) {
          if (type !== '2d') return null;
          if (!canvas._ctx2d) canvas._ctx2d = make2dContext(canvas);
          return canvas._ctx2d;
        },
      };
      return canvas;
    },
  };
  const env = {
    document: {
      createElement(tag) {
        state.record.createdTags.push(tag);
        if (tag === 'canvas') {
          return {
            tagName: 'CANVAS',
            id: '',
            width: 300,
            height: 150,
            getContext(type, attrs) {
              state.record.getContextCalls.push({ type, attrs });
              if (type === 'webgl2') return options.webgl2 === null ? null : gl;
              return null;
            },
            addEventListener() {},
            removeEventListener() {},
            getBoundingClientRect() {
              return { left: 0, top: 0, width: state.width, height: state.height };
            },
          };
        }
        return { tagName: String(tag).toUpperCase(), addEventListener() {}, removeEventListener() {} };
      },
      body: {
        children: [],
        appendChild(node) {
          this.children.push(node);
          node.parentNode = this;
          state.record.appended.push(node && node.tagName ? node.tagName : 'node');
          return node;
        },
      },
    },
    window: {
      innerWidth: state.width,
      innerHeight: state.height,
      devicePixelRatio: state.dpr,
      addEventListener() {},
      removeEventListener() {},
    },
    performance: {
      now() {
        state.clock += 1;
        return state.clock;
      },
    },
    requestAnimationFrame(cb) {
      state.record.rafCalls += 1;
      const id = state.nextRafId;
      state.nextRafId += 1;
      state.raf.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      state.record.cafCalls.push(id);
      state.raf.delete(id);
    },
    globalThis: {},
    realDocument,
    fetch(url) {
      state.record.fetchCalls.push(url);
      return Promise.resolve({
        ok: true,
        arrayBuffer() {
          return Promise.resolve(new Uint8Array([9, 8, 7]).buffer);
        },
      });
    },
  };
  if (state.FontFaceCtor !== undefined) env.FontFace = state.FontFaceCtor;
  function drainBrowserFrames(maxSteps = 20) {
    const results = [];
    let steps = 0;
    while (state.raf.size > 0 && steps < maxSteps) {
      const first = state.raf.entries().next().value;
      const [id, cb] = first;
      state.raf.delete(id);
      steps += 1;
      state.clock += 1;
      results.push(cb(state.clock));
    }
    return { steps, results, remaining: state.raf.size };
  }
  return { env, state, record: state.record, gl, drainBrowserFrames };
}

const INSTANCE_ATTR_LOCATIONS = Object.freeze([
  ['posSize', 1],
  ['matLoc1', 2],
  ['matLoc2', 3],
  ['radius', 4],
  ['color', 5],
  ['params', 6],
  ['extra', 7],
  ['borderColor', 8],
  ['clip', 9],
  ['uv', 10],
]);

/** Decode every instanced draw recorded by the mock GL into plain instance field arrays. */
export function decodeDrawInstances(gl, drawFilter = null) {
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced' && (!drawFilter || drawFilter(d)));
  return decodeDrawList(draws);
}

/** Decode instanced draws recorded at or after draw index `fromDraw` (for per-frame assertions). */
export function decodeNewInstances(gl, fromDraw = 0) {
  const draws = gl.state.draws.slice(fromDraw).filter((d) => d.type === 'drawArraysInstanced');
  return decodeDrawList(draws);
}

/** Total instances submitted by instanced draws at or after draw index `fromDraw`. */
export function countNewDrawInstances(gl, fromDraw = 0) {
  let count = 0;
  const draws = gl.state.draws.slice(fromDraw).filter((d) => d.type === 'drawArraysInstanced');
  for (const draw of draws) count += draw.instances;
  return count;
}

function decodeDrawList(draws) {
  const out = [];
  for (const draw of draws) {
    for (let i = 0; i < draw.instances; i += 1) {
      const entry = {};
      for (const [name, location] of INSTANCE_ATTR_LOCATIONS) {
        entry[name] = fetchInstancedAttribute(draw, location, i);
      }
      out.push(entry);
    }
  }
  return out;
}

function bytesOfPixels(pixels) {
  if (pixels instanceof Uint8Array) return pixels;
  if (pixels instanceof ArrayBuffer) return new Uint8Array(pixels);
  if (ArrayBuffer.isView(pixels)) return new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  return null;
}

/**
 * Replay the mock GL call log into simulated GPU texture memory per GL texture handle:
 * texStorage2D allocates zeroed storage, texSubImage2D writes the uploaded bytes into it.
 * Returns Map<handle, { handle, width, height, bytesPerPixel, internalFormat, memory, uploads }>.
 */
export function replayGpuTextures(gl) {
  const textures = new Map();
  const bindings = new Map();
  let activeUnit = gl.TEXTURE0;
  for (const call of gl.calls) {
    const { method, args } = call;
    if (method === 'activeTexture') {
      activeUnit = args[0];
    } else if (method === 'createTexture') {
      textures.set(call.result, {
        handle: call.result,
        width: 0,
        height: 0,
        bytesPerPixel: 1,
        internalFormat: 0,
        memory: new Uint8Array(0),
        uploads: 0,
      });
    } else if (method === 'bindTexture') {
      if (args[0] === gl.TEXTURE_2D) {
        if (args[1]) bindings.set(activeUnit, args[1]);
        else bindings.delete(activeUnit);
      }
    } else if (method === 'deleteTexture') {
      textures.delete(args[0]);
    } else if (method === 'texStorage2D') {
      const rec = textures.get(bindings.get(activeUnit));
      if (!rec) continue;
      const internalFormat = args[2];
      const width = args[3];
      const height = args[4];
      const bpp = internalFormat === gl.RGBA8 ? 4 : (internalFormat === gl.RGBA32F ? 16 : 1);
      rec.internalFormat = internalFormat;
      rec.width = width;
      rec.height = height;
      rec.bytesPerPixel = bpp;
      rec.memory = new Uint8Array(width * height * bpp);
    } else if (method === 'texSubImage2D') {
      const rec = textures.get(bindings.get(activeUnit));
      if (!rec) continue;
      const x = args[2];
      const y = args[3];
      const w = args[4];
      const h = args[5];
      const pixels = bytesOfPixels(args[8]);
      if (!pixels || rec.width === 0 || rec.height === 0) continue;
      const bpp = rec.bytesPerPixel;
      const rowBytes = w * bpp;
      for (let row = 0; row < h; row += 1) {
        const srcStart = row * rowBytes;
        const dstStart = ((y + row) * rec.width + x) * bpp;
        if (srcStart + rowBytes > pixels.length || dstStart + rowBytes > rec.memory.length) break;
        rec.memory.set(pixels.subarray(srcStart, srcStart + rowBytes), dstStart);
      }
      rec.uploads += 1;
    }
  }
  return textures;
}

/** Read a tightly packed w*h (1 byte per pixel, r8) rect out of a simulated GPU texture memory. */
export function readGpuR8Region(textureRecord, x, y, w, h) {
  const out = new Uint8Array(w * h);
  if (!textureRecord || textureRecord.bytesPerPixel !== 1) return out;
  for (let row = 0; row < h; row += 1) {
    const srcStart = (y + row) * textureRecord.width + x;
    if (srcStart + w > textureRecord.memory.length) break;
    out.set(textureRecord.memory.subarray(srcStart, srcStart + w), row * w);
  }
  return out;
}

/** Read a w*h (1 byte per pixel, r8) rect out of an atlas page CPU buffer. */
export function readCpuR8Region(data, pageWidth, x, y, w, h) {
  const out = new Uint8Array(w * h);
  for (let row = 0; row < h; row += 1) {
    const srcStart = (y + row) * pageWidth + x;
    out.set(data.subarray(srcStart, srcStart + w), row * w);
  }
  return out;
}

export function countNonZeroBytes(bytes) {
  let count = 0;
  for (let i = 0; i < bytes.length; i += 1) if (bytes[i] !== 0) count += 1;
  return count;
}

export function countRegionMismatches(a, b) {
  let mismatches = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) if (a[i] !== b[i]) mismatches += 1;
  return mismatches + Math.abs(a.length - b.length);
}

export function approx(actual, expected, eps = 1e-5) {
  return Math.abs(actual - expected) <= eps;
}

export function colorMatches(color, expectedRgba, eps = 0.01) {
  if (!Array.isArray(color) || color.length < 4) return false;
  for (let i = 0; i < 4; i += 1) {
    if (!approx(color[i], expectedRgba[i], eps)) return false;
  }
  return true;
}

export function assertClose(assert, actual, expected, eps = 1e-4, message = '') {
  assert.ok(Number.isFinite(actual), `${message} expected finite number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${message} expected ${actual} ~= ${expected} (eps ${eps})`);
}

// Phase F W3.2 test adapter: the runtime assembly no longer compiles CSS text
// at runtime (precompiledRules is required, non-empty cssTexts rejected). Tests
// that pass cssTexts to exercise assembly behavior bake them offline here; the
// fail-closed contract itself is covered by m228-prebake-fail-closed and
// precompiled-boot-wiring, which import the real factory.
import {
  createAir1RuntimeAssembly as createRealAir1RuntimeAssembly,
} from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';

const CORE_V5_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
let coreModuleCache = null;
function defaultUnifiedCoreBinding() {
  if (coreModuleCache === null) coreModuleCache = new WebAssembly.Module(fs.readFileSync(CORE_V5_WASM_URL));
  const instance = new WebAssembly.Instance(coreModuleCache, {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

const EXPLICIT_LAYOUT_BINDING_KEYS = Object.freeze([
  'layoutCore', 'core', 'unifiedCore',
  'layoutExports', 'wasmExports', 'layoutWasmExports', 'exports', 'coreExports',
  'layoutInstance', 'wasmInstance', 'layoutWasmInstance', 'instance',
  'layoutWasmBytes', 'layoutWasmModule', 'wasmBytes', 'wasmModule',
]);

function hasExplicitLayoutBinding(rest) {
  for (const key of EXPLICIT_LAYOUT_BINDING_KEYS) {
    if (rest[key] !== undefined && rest[key] !== null) return true;
  }
  const layoutOptions = rest.layoutOptions;
  if (layoutOptions && typeof layoutOptions === 'object') {
    for (const key of EXPLICIT_LAYOUT_BINDING_KEYS) {
      if (layoutOptions[key] !== undefined && layoutOptions[key] !== null) return true;
    }
  }
  return false;
}

// Opt-out sentinel for fail-closed tests: pass `...NO_DEFAULT_UNIFIED_CORE`
// when the test asserts construction fails without a unified core. The harness
// strips the flag before forwarding options so the real assembly receives no
// layout/core binding at all and throws its documented typed error.
export const NO_DEFAULT_UNIFIED_CORE = Object.freeze({ noDefaultUnifiedCore: true });
const NO_DEFAULT_UNIFIED_CORE_KEY = 'noDefaultUnifiedCore';

function wantsDefaultUnifiedCore(options) {
  try {
    return options[NO_DEFAULT_UNIFIED_CORE_KEY] !== true;
  } catch (_flagReadError) {
    return true;
  }
}

function stripHarnessFlags(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return options;
  if (!Object.prototype.hasOwnProperty.call(options, NO_DEFAULT_UNIFIED_CORE_KEY)) return options;
  const copy = {};
  for (const key of Object.keys(options)) {
    if (key === NO_DEFAULT_UNIFIED_CORE_KEY) continue;
    try {
      copy[key] = options[key];
    } catch (_optionReadError) {
      return options;
    }
  }
  return copy;
}

// M273: the legacy 0.5em/1.2em deterministic metric fallback is gone; assembly tests
// that only pass shaper bytes get a baked FontAsset covering the code points in their
// markup. Metrics mirror the old legacy fallback geometry (0.5em advance, 0.8em/0.2em
// ascent/descent) so generic render/layout tests keep their baseline boxes.
const DEFAULT_TEST_FONT_ASSET_CACHE = new Map();

function collectCodePointsForDefaultTestFontAsset(sources) {
  const seen = new Set();
  // Cover printable ASCII up front: tests mutate textContent at runtime (A -> AB)
  // after the initial HTML was scanned.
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
        // ignore unserializable test documents
      }
    }
  }
  return Array.from(seen).sort((a, b) => a - b);
}

function defaultTestFontAssetFor(sources) {
  const codePoints = collectCodePointsForDefaultTestFontAsset(sources);
  if (codePoints.length === 0) return null;
  const key = codePoints.join(',');
  let bytes = DEFAULT_TEST_FONT_ASSET_CACHE.get(key);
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
    DEFAULT_TEST_FONT_ASSET_CACHE.set(key, bytes);
  }
  return bytes;
}

function collectInlineStyleTextsFromHtml(html) {
  const out = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  const source = String(html);
  let match;
  while ((match = re.exec(source)) !== null) out.push(match[1]);
  return out;
}

function shouldInjectDefaultTestFontAsset(options, hasCoreBinding) {
  const hasFontSource = (options.fontAsset !== undefined && options.fontAsset !== null)
    || (options.fontAssets !== undefined && options.fontAssets !== null)
    || (options.fontBytes !== undefined && options.fontBytes !== null)
    || (options.fontFaces !== undefined && options.fontFaces !== null)
    || (options.fontFamilies !== undefined && options.fontFamilies !== null)
    || (options.metricsProvider !== undefined && options.metricsProvider !== null);
  const hasShaperSource = hasCoreBinding
    || (options.shaper !== undefined && options.shaper !== null)
    || (options.shaperExports !== undefined && options.shaperExports !== null);
  return !hasFontSource && hasShaperSource;
}

export function createAir1RuntimeAssembly(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return createRealAir1RuntimeAssembly(options);
  const normalizedOptions = stripHarnessFlags(options);
  const injectDefaultUnifiedCore = wantsDefaultUnifiedCore(options);
  let precompiledRules;
  let cssTexts;
  let html;
  let doc;
  try {
    precompiledRules = normalizedOptions.precompiledRules;
    cssTexts = normalizedOptions.cssTexts;
    html = normalizedOptions.html;
    doc = normalizedOptions.doc;
  } catch {
    return createRealAir1RuntimeAssembly(normalizedOptions);
  }
  if (cssTexts !== undefined && cssTexts !== null) {
    if (!Array.isArray(cssTexts) || !cssTexts.every((entry) => typeof entry === 'string')) {
      return createRealAir1RuntimeAssembly(normalizedOptions);
    }
  }
  if (precompiledRules !== undefined) {
    const restPre = {};
    for (const key of Object.keys(normalizedOptions)) {
      try {
        restPre[key] = normalizedOptions[key];
      } catch {
        return createRealAir1RuntimeAssembly(normalizedOptions);
      }
    }
    const hasCoreBinding = injectDefaultUnifiedCore || hasExplicitLayoutBinding(restPre);
    if (shouldInjectDefaultTestFontAsset(normalizedOptions, hasCoreBinding)) {
      const defaultAsset = defaultTestFontAssetFor([html, cssTexts, doc]);
      if (defaultAsset) restPre.fontAsset = defaultAsset;
    }
    if (injectDefaultUnifiedCore && !hasExplicitLayoutBinding(restPre)) {
      restPre.unifiedCore = defaultUnifiedCoreBinding();
    }
    if (restPre.precompiledRules !== null && !(restPre.precompiledRules instanceof Uint8Array)) {
      restPre.precompiledRules = encodePrecompiledRules(restPre.precompiledRules);
    }
    return createRealAir1RuntimeAssembly(restPre);
  }
  const injected = Array.isArray(cssTexts) ? cssTexts : [];
  const derived = doc !== undefined && doc !== null
    ? []
    : collectInlineStyleTextsFromHtml(typeof html === 'string' ? html : '');
  const texts = [...derived, ...injected];
  const baked = texts.length > 0
    ? bakeCssTextsToPrecompiledTable(texts)
    : { bytes: encodePrecompiledRules({ version: 1, rules: [] }), keyframes: [] };
  const rest = {};
  for (const key of Object.keys(normalizedOptions)) {
    if (key === 'cssTexts' || key === 'precompiledRules') continue;
    try {
      rest[key] = normalizedOptions[key];
    } catch {
      return createRealAir1RuntimeAssembly(normalizedOptions);
    }
  }
  const hasCoreBinding = injectDefaultUnifiedCore || hasExplicitLayoutBinding(rest);
  if (shouldInjectDefaultTestFontAsset(normalizedOptions, hasCoreBinding)) {
    const defaultAsset = defaultTestFontAssetFor([html, texts, doc]);
    if (defaultAsset) rest.fontAsset = defaultAsset;
  }
  if (injectDefaultUnifiedCore && !hasExplicitLayoutBinding(rest)) {
    rest.unifiedCore = defaultUnifiedCoreBinding();
  }
  if (baked.keyframes.length > 0 && rest.keyframesOf === undefined && rest.getKeyframes === undefined) {
    rest.keyframesOf = baked.keyframes;
  }
  return createRealAir1RuntimeAssembly({ ...rest, precompiledRules: baked.bytes });
}
