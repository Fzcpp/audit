export function createListenerTarget(log, label) {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
      if (log) log.push({ op: 'add', label, type });
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
      if (log) log.push({ op: 'remove', label, type });
    },
    dispatch(type, ev) {
      const arr = (listeners.get(type) || []).slice();
      for (const fn of arr) fn(ev);
      return arr.length;
    },
    listenerTypes() {
      return [...listeners.keys()].sort();
    },
    listenerCount(type) {
      if (type !== undefined) return (listeners.get(type) || []).length;
      let n = 0;
      for (const arr of listeners.values()) n += arr.length;
      return n;
    },
  };
}

export const MOCK_GL_CONSTANTS = Object.freeze({
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  STENCIL_TEST: 0x0b90,
  BLEND: 0x0be2,
  ONE: 1,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  SRC_ALPHA: 0x0302,
  FRAMEBUFFER: 0x8d40,
  VIEWPORT: 0x0ba2,
  SCISSOR_TEST: 0x0c11,
  COLOR_WRITEMASK: 0x0c23,
  DEPTH_WRITEMASK: 0x0b72,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  FRAMEBUFFER_BINDING: 0x8ca6,
  DITHER: 0x0bd0,
  POLYGON_OFFSET_FILL: 0x8037,
  SAMPLE_ALPHA_TO_COVERAGE: 0x809e,
  SAMPLE_COVERAGE: 0x80a0,
  RASTERIZER_DISCARD: 0x8c89,
});

export function createMockGl(options = {}) {
  const calls = [];
  const initial = new Map([
    [MOCK_GL_CONSTANTS.VIEWPORT, [0, 0, 1280, 720]],
    [MOCK_GL_CONSTANTS.SCISSOR_TEST, false],
    [MOCK_GL_CONSTANTS.BLEND, false],
    [MOCK_GL_CONSTANTS.BLEND_SRC_RGB, MOCK_GL_CONSTANTS.ONE],
    [MOCK_GL_CONSTANTS.BLEND_DST_RGB, 0],
    [MOCK_GL_CONSTANTS.BLEND_SRC_ALPHA, MOCK_GL_CONSTANTS.ONE],
    [MOCK_GL_CONSTANTS.BLEND_DST_ALPHA, 0],
    [MOCK_GL_CONSTANTS.COLOR_WRITEMASK, [true, true, true, true]],
    [MOCK_GL_CONSTANTS.DEPTH_WRITEMASK, true],
    [MOCK_GL_CONSTANTS.DEPTH_TEST, true],
    [MOCK_GL_CONSTANTS.CULL_FACE, true],
    [MOCK_GL_CONSTANTS.STENCIL_TEST, false],
    [MOCK_GL_CONSTANTS.FRAMEBUFFER_BINDING, { id: 'initial-fbo' }],
  ]);
  const state = new Map(initial);
  const gl = {
    ...MOCK_GL_CONSTANTS,
    drawingBufferWidth: options.drawingBufferWidth ?? 1280,
    drawingBufferHeight: options.drawingBufferHeight ?? 720,
    canvas: { width: options.canvasWidth ?? 640, height: options.canvasHeight ?? 360 },
    calls,
    state,
    viewport(...args) {
      calls.push(['viewport', ...args]);
      state.set(MOCK_GL_CONSTANTS.VIEWPORT, args.slice(0, 4));
    },
    enable(cap) {
      calls.push(['enable', cap]);
      state.set(cap, true);
    },
    disable(cap) {
      calls.push(['disable', cap]);
      state.set(cap, false);
    },
    blendFuncSeparate(...args) {
      calls.push(['blendFuncSeparate', ...args]);
      state.set(MOCK_GL_CONSTANTS.BLEND_SRC_RGB, args[0]);
      state.set(MOCK_GL_CONSTANTS.BLEND_DST_RGB, args[1]);
      state.set(MOCK_GL_CONSTANTS.BLEND_SRC_ALPHA, args[2]);
      state.set(MOCK_GL_CONSTANTS.BLEND_DST_ALPHA, args[3]);
    },
    colorMask(...args) {
      calls.push(['colorMask', ...args]);
      state.set(MOCK_GL_CONSTANTS.COLOR_WRITEMASK, args.slice(0, 4).map(Boolean));
    },
    depthMask(v) {
      calls.push(['depthMask', v]);
      state.set(MOCK_GL_CONSTANTS.DEPTH_WRITEMASK, !!v);
    },
    bindFramebuffer(target, fb) {
      calls.push(['bindFramebuffer', target, fb]);
      state.set(MOCK_GL_CONSTANTS.FRAMEBUFFER_BINDING, fb);
    },
    getParameter(p) {
      calls.push(['getParameter', p]);
      const v = state.get(p);
      if (Array.isArray(v)) return v.slice();
      return v;
    },
  };
  return gl;
}

export function createFake2dContext(options = {}) {
  const calls = [];
  const ctx = {
    calls,
    font: '',
    textBaseline: '',
    textAlign: '',
    fillStyle: '',
    clearRect(...args) { calls.push(['clearRect', ...args]); },
    fillText(text, x, y) { calls.push(['fillText', text, x, y]); },
    getImageData(sx, sy, sw, sh) {
      calls.push(['getImageData', sx, sy, sw, sh]);
      if (options.invalidImageData) return { width: sw, height: sh, data: new Uint8ClampedArray(2) };
      const data = new Uint8ClampedArray(sw * sh * 4);
      for (let i = 0; i < sw * sh; i += 1) {
        data[i * 4] = 10;
        data[i * 4 + 1] = 20;
        data[i * 4 + 2] = 30;
        data[i * 4 + 3] = options.alphaAt ? (options.alphaAt(i, sw, sh) & 0xff) : ((i * 7 + 3) & 0xff);
      }
      return { width: sw, height: sh, data };
    },
  };
  return ctx;
}

export function createFakeEnv(options = {}) {
  const record = {
    createdTags: [],
    canvases: [],
    appended: [],
    getContextCalls: [],
    listenerLog: [],
    fetchCalls: [],
    createImageBitmapCalls: [],
    observers: [],
    observerObserved: [],
    observerDisconnected: [],
    fontFaceCtorCalls: [],
    fontsAdded: [],
    rafCalls: [],
    cafCalls: [],
    glyphCanvases: [],
    glyphCanvasRequests: [],
  };
  const defaultGl = createMockGl();
  const currentTime = { value: options.now ?? 1000 };

  function makeCanvas() {
    const lt = createListenerTarget(record.listenerLog, 'canvas');
    const canvas = {
      tagName: 'CANVAS',
      id: '',
      width: options.canvasWidth ?? 300,
      height: options.canvasHeight ?? 150,
      parentNode: null,
      addEventListener: lt.addEventListener,
      removeEventListener: lt.removeEventListener,
      dispatch: lt.dispatch,
      listenerTypes: lt.listenerTypes,
      listenerCount: lt.listenerCount,
      getBoundingClientRect() {
        const r = typeof options.rect === 'function' ? options.rect() : options.rect;
        return r || { left: 10, top: 20, width: 320, height: 200 };
      },
      getContext(type, attrs) {
        record.getContextCalls.push({ type, attrs, canvas });
        if (type === 'webgl2') {
          if (options.webgl2 === 'null') return null;
          return options.webgl2 || defaultGl;
        }
        if (type === '2d') return null;
        return null;
      },
    };
    return canvas;
  }

  const doc = {
    body: {
      children: [],
      appendChild(node) {
        this.children.push(node);
        node.parentNode = this;
        record.appended.push(node);
        return node;
      },
    },
    head: {
      children: [],
      appendChild(node) {
        this.children.push(node);
        node.parentNode = this;
        record.appended.push(node);
        return node;
      },
    },
    fonts: {
      add(face) { record.fontsAdded.push(face); },
    },
    createElement(tag) {
      record.createdTags.push(tag);
      if (tag === 'canvas') {
        const canvas = makeCanvas();
        record.canvases.push(canvas);
        return canvas;
      }
      throw new Error(`helpers: unexpected env.document.createElement(${tag})`);
    },
  };

  const windowTarget = createListenerTarget(record.listenerLog, 'window');
  const win = {
    innerWidth: options.innerWidth ?? 800,
    innerHeight: options.innerHeight ?? 600,
    devicePixelRatio: 'devicePixelRatio' in options ? options.devicePixelRatio : 2,
    addEventListener: windowTarget.addEventListener,
    removeEventListener: windowTarget.removeEventListener,
    dispatch: windowTarget.dispatch,
    listenerTypes: windowTarget.listenerTypes,
    listenerCount: windowTarget.listenerCount,
  };

  class FakeFontFace {
    constructor(family, source) {
      record.fontFaceCtorCalls.push({ family, source });
      this.family = family;
      this.source = source;
      this.loadCalls = 0;
      this.status = 'unloaded';
    }
    load() {
      this.loadCalls += 1;
      if (options.fontFaceLoadError) return Promise.reject(options.fontFaceLoadError);
      this.status = 'loaded';
      return Promise.resolve(this);
    }
  }

  class FakeResizeObserver {
    constructor(cb) {
      this.callback = cb;
      this.observed = [];
      this.disconnected = false;
      record.observers.push(this);
    }
    observe(target) {
      this.observed.push(target);
      record.observerObserved.push(target);
    }
    unobserve(target) {
      this.observed = this.observed.filter((t) => t !== target);
    }
    disconnect() {
      this.disconnected = true;
      record.observerDisconnected.push(this);
    }
    trigger() {
      this.callback([{ target: this.observed[0] }], this);
    }
  }

  const env = {
    document: doc,
    realDocument: doc,
    window: win,
    globalThis: {},
    performance: {
      now() {
        return currentTime.value;
      },
    },
    requestAnimationFrame(cb) {
      record.rafCalls.push(cb);
      return record.rafCalls.length * 10;
    },
    cancelAnimationFrame(id) {
      record.cafCalls.push(id);
    },
    fetch: async (url) => {
      record.fetchCalls.push(url);
      if (options.fetchImpl) return options.fetchImpl(url);
      return {
        ok: true,
        status: 200,
        blob: async () => ({ kind: 'blob', url }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      };
    },
    createImageBitmap: async (input) => {
      record.createImageBitmapCalls.push(input);
      if (options.createImageBitmapImpl) return options.createImageBitmapImpl(input);
      return { width: 64, height: 32, bitmapOf: input };
    },
    FontFace: FakeFontFace,
    offscreenCanvasFactory(width, height) {
      record.glyphCanvasRequests.push({ width, height });
      if (options.glyphCanvasFactory) return options.glyphCanvasFactory(width, height, record);
      const ctx = options.glyphCtxFactory ? options.glyphCtxFactory(width, height) : createFake2dContext({ width, height });
      const canvas = {
        width,
        height,
        getContext(type) {
          if (type !== '2d') return null;
          return options.glyphNo2d ? null : ctx;
        },
      };
      record.glyphCanvases.push({ canvas, ctx, width, height });
      return canvas;
    },
    __setTime(value) {
      currentTime.value = value;
    },
    __record: record,
    __gl: defaultGl,
  };

  if (options.noResizeObserver) {
    delete env.ResizeObserver;
  } else {
    env.ResizeObserver = FakeResizeObserver;
  }
  if (options.noFetch) delete env.fetch;
  if (options.noCreateImageBitmap) delete env.createImageBitmap;
  if (options.noFontFace) delete env.FontFace;
  if (options.noOffscreenFactory) delete env.offscreenCanvasFactory;
  if (options.encodeDecodeImage) env.decodeImage = options.encodeDecodeImage;
  if (options.Blob) env.Blob = options.Blob;

  return env;
}
