// Test-only fixtures: strict WebGL2 mock (real WebGL2 API names only) and fake host 2D canvases.

export const GL = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  TEXTURE_BINDING_2D: 0x8069,
  ACTIVE_TEXTURE: 0x84e0,
  MAX_TEXTURE_SIZE: 0x0d33,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  LINEAR: 0x2601,
  NEAREST: 0x2600,
  CLAMP_TO_EDGE: 0x812f,
  REPEAT: 0x2900,
  RGBA: 0x1908,
  RGBA8: 0x8058,
  R8: 0x8229,
  RED: 0x1903,
  UNSIGNED_BYTE: 0x1401,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_ROWS: 0x0cf6,
  VIEWPORT: 0x0ba2,
  TRIANGLE_STRIP: 0x0005,
  TRIANGLES: 0x0004,
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  BLEND: 0x0be2,
  FRAMEBUFFER: 0x8d40,
});

const VALID_METHODS = new Set([
  'activeTexture', 'bindTexture', 'blendFunc', 'blendFuncSeparate', 'clear', 'clearColor',
  'colorMask', 'compileShader', 'createBuffer', 'createFramebuffer', 'createProgram',
  'createShader', 'createTexture', 'createVertexArray', 'deleteBuffer', 'deleteFramebuffer',
  'deleteProgram', 'deleteShader', 'deleteTexture', 'deleteVertexArray', 'disable', 'drawArrays',
  'drawArraysInstanced', 'drawElements', 'enable', 'finish', 'flush', 'getError', 'getParameter',
  'getProgramParameter', 'getShaderParameter', 'getUniformLocation', 'linkProgram', 'pixelStorei',
  'scissor', 'shaderSource', 'texImage2D', 'texParameteri', 'texStorage2D', 'texSubImage2D',
  'uniform1f', 'uniform1i', 'uniform2f', 'uniform4f', 'uniformMatrix4fv', 'useProgram', 'vertexAttribPointer',
  'bindBuffer', 'bindVertexArray', 'bufferData', 'bufferSubData', 'enableVertexAttribArray', 'viewport',
]);

function assertRealMethod(name) {
  if (!VALID_METHODS.has(name)) {
    throw new Error(`mock gl: non-WebGL2 method attempted: ${name}`);
  }
}

export function createMockGL(opts = {}) {
  const calls = [];
  const textures = [];
  const boundByUnit = new Map();
  const maxTextureSize = opts.maxTextureSize || 4096;
  let activeUnit = opts.activeUnit || 0;
  let nextHandleId = 1;
  let nextObjectId = 1;
  let failNextSubImage = null;
  let failNextTexStorage = null;
  let viewportState = [0, 0, 800, 600];

  const pixelStore = new Map([
    [GL.UNPACK_ALIGNMENT, 4],
    [GL.UNPACK_SKIP_PIXELS, 0],
    [GL.UNPACK_SKIP_ROWS, 0],
    [GL.UNPACK_FLIP_Y_WEBGL, false],
    [GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
  ]);

  function record(method, args) {
    assertRealMethod(method);
    calls.push({ method, args: Array.from(args), activeUnit });
  }

  function currentBound() {
    return boundByUnit.get(activeUnit) || null;
  }

  function requireBound(target, apiName) {
    if (target !== GL.TEXTURE_2D) {
      throw new Error(`mock gl: ${apiName} only supports TEXTURE_2D target, got ${String(target)}`);
    }
    const bound = currentBound();
    if (!bound || bound.deleted) {
      throw new Error(`mock gl: ${apiName} called without a live bound texture on unit ${activeUnit}`);
    }
    return bound;
  }

  const gl = {
    ...GL,
    drawingBufferWidth: 800,
    drawingBufferHeight: 600,
    calls,
    textures,
    boundByUnit,
    pixelStore,
    get activeUnit() {
      return activeUnit;
    },
    callsTo(method) {
      return calls.filter((c) => c.method === method);
    },
    resetCalls() {
      calls.length = 0;
    },
    injectSubImageFailure(err) {
      failNextSubImage = err || new Error('injected texSubImage2D failure');
    },
    injectTexStorageFailure(err) {
      failNextTexStorage = err || new Error('injected texStorage2D failure');
    },
    createTexture() {
      record('createTexture', arguments);
      const handle = {
        handleId: nextHandleId,
        deleted: false,
        immutable: false,
        storage: null,
        params: {},
        subUploads: [],
      };
      nextHandleId += 1;
      textures.push(handle);
      return handle;
    },
    deleteTexture(handle) {
      record('deleteTexture', arguments);
      if (handle) handle.deleted = true;
      for (const [unit, b] of boundByUnit.entries()) {
        if (b === handle) boundByUnit.set(unit, null);
      }
    },
    activeTexture(unitEnum) {
      record('activeTexture', arguments);
      if (typeof unitEnum !== 'number' || unitEnum < GL.TEXTURE0 || unitEnum >= GL.TEXTURE0 + 32) {
        throw new Error(`mock gl: invalid activeTexture enum ${String(unitEnum)}`);
      }
      activeUnit = unitEnum - GL.TEXTURE0;
    },
    bindTexture(target, handle) {
      record('bindTexture', arguments);
      if (target !== GL.TEXTURE_2D) {
        throw new Error(`mock gl: bindTexture unsupported target ${String(target)}`);
      }
      if (handle && handle.deleted) {
        throw new Error('mock gl: bindTexture called with deleted texture');
      }
      boundByUnit.set(activeUnit, handle || null);
    },
    getParameter(pname) {
      record('getParameter', arguments);
      switch (pname) {
        case GL.ACTIVE_TEXTURE:
          return GL.TEXTURE0 + activeUnit;
        case GL.TEXTURE_BINDING_2D:
          return currentBound();
        case GL.UNPACK_ALIGNMENT:
        case GL.UNPACK_SKIP_PIXELS:
        case GL.UNPACK_SKIP_ROWS:
        case GL.UNPACK_FLIP_Y_WEBGL:
        case GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL:
          return pixelStore.get(pname);
        case GL.MAX_TEXTURE_SIZE:
          return maxTextureSize;
        case GL.VIEWPORT:
          return Int32Array.from(viewportState);
        default:
          return null;
      }
    },
    pixelStorei(pname, value) {
      record('pixelStorei', arguments);
      if (!pixelStore.has(pname)) {
        throw new Error(`mock gl: unsupported pixelStorei pname ${String(pname)}`);
      }
      if (pname === GL.UNPACK_ALIGNMENT && ![1, 2, 4, 8].includes(value)) {
        throw new Error(`mock gl: invalid UNPACK_ALIGNMENT ${String(value)}`);
      }
      pixelStore.set(pname, value);
    },
    texParameteri(target, pname, value) {
      record('texParameteri', arguments);
      const bound = requireBound(target, 'texParameteri');
      bound.params[pname] = value;
    },
    texStorage2D(target, levels, internalformat, width, height) {
      record('texStorage2D', arguments);
      if (failNextTexStorage) {
        const err = failNextTexStorage;
        failNextTexStorage = null;
        throw err;
      }
      const bound = requireBound(target, 'texStorage2D');
      if (bound.immutable) {
        throw new Error('mock gl: INVALID_OPERATION texStorage2D on already-immutable texture');
      }
      if (!Number.isInteger(levels) || levels <= 0 || !Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
        throw new Error('mock gl: texStorage2D requires positive integer levels/width/height');
      }
      if (internalformat !== GL.RGBA8 && internalformat !== GL.R8) {
        throw new Error(`mock gl: unexpected internalformat ${String(internalformat)}`);
      }
      bound.immutable = true;
      bound.storage = { levels, internalformat, width, height };
    },
    texSubImage2D(target, level, ...rest) {
      record('texSubImage2D', [target, level, ...rest]);
      if (failNextSubImage) {
        const err = failNextSubImage;
        failNextSubImage = null;
        throw err;
      }
      const bound = requireBound(target, 'texSubImage2D');
      if (!bound.immutable || !bound.storage) {
        throw new Error('mock gl: texSubImage2D before texStorage2D');
      }
      if (rest.length !== 5 && rest.length !== 7) {
        throw new Error(`mock gl: unexpected texSubImage2D arg count ${rest.length + 2}`);
      }
      const format = rest[rest.length - 3];
      const type = rest[rest.length - 2];
      const source = rest[rest.length - 1];
      if (type !== GL.UNSIGNED_BYTE) {
        throw new Error('mock gl: only UNSIGNED_BYTE type supported in this mock');
      }
      if (!source || ArrayBuffer.isView(source) || Array.isArray(source)) {
        throw new Error('mock gl: source overload requires a canvas/image-like source object');
      }
      if (typeof source.width !== 'number' || typeof source.height !== 'number') {
        throw new Error('mock gl: source overload source missing numeric width/height');
      }
      if (rest.length === 5) {
        // 7-arg overload: (target, level, x, y, format, type, source)
        if (format !== GL.RGBA && format !== GL.RED) {
          throw new Error(`mock gl: unexpected format ${String(format)}`);
        }
        bound.subUploads.push({
          overload: '7-arg',
          x: rest[0],
          y: rest[1],
          width: source.width,
          height: source.height,
          format,
          type,
          source,
          unpack: Object.fromEntries(pixelStore),
          activeUnit,
        });
      } else {
        // 9-arg overload: (target, level, x, y, width, height, format, type, source)
        const [, , w, h] = [rest[0], rest[1], rest[2], rest[3]];
        if (w !== source.width || h !== source.height) {
          throw new Error('mock gl: 9-arg source upload width/height mismatch');
        }
        bound.subUploads.push({
          overload: '9-arg',
          x: rest[0],
          y: rest[1],
          width: w,
          height: h,
          format,
          type,
          source,
          unpack: Object.fromEntries(pixelStore),
          activeUnit,
        });
      }
    },
    viewport(x, y, w, h) {
      record('viewport', arguments);
      viewportState = [x, y, w, h];
    },
    drawArrays(mode, first, count) {
      record('drawArrays', arguments);
    },
    useProgram(p) {
      record('useProgram', arguments);
      gl.__program = p;
    },
    getUniformLocation(program, name) {
      record('getUniformLocation', arguments);
      return { programId: program && program.id, name };
    },
    uniform1i(loc, v) {
      record('uniform1i', arguments);
    },
    uniform1f(loc, v) {
      record('uniform1f', arguments);
    },
    uniform4f(loc, a, b, c, d) {
      record('uniform4f', arguments);
    },
    enable(cap) {
      record('enable', arguments);
    },
    disable(cap) {
      record('disable', arguments);
    },
    createProgram() {
      record('createProgram', arguments);
      return { id: nextObjectId++ };
    },
    createShader() {
      record('createShader', arguments);
      return { id: nextObjectId++ };
    },

  };

  return gl;
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function asciiToBase64(str) {
  let out = '';
  for (let i = 0; i < str.length; i += 3) {
    const b0 = str.charCodeAt(i) & 0xff;
    const b1 = i + 1 < str.length ? str.charCodeAt(i + 1) & 0xff : 0;
    const b2 = i + 2 < str.length ? str.charCodeAt(i + 2) & 0xff : 0;
    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < str.length ? B64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < str.length ? B64_ALPHABET[b2 & 63] : '=';
  }
  return out;
}

export function createFakeHostCanvas(initialWidth = 300, initialHeight = 150, opts = {}) {
  const contexts2d = [];
  const getContextCalls = [];
  const toDataURLCalls = [];
  let context2d = null;
  let contextMode = null;

  const canvas = {
    tagName: 'CANVAS',
    __isFakeHostCanvas: true,
    width: initialWidth,
    height: initialHeight,
    getContextCalls,
    toDataURLCalls,
    contexts2d,
    context2dAttempts: 0,
    failGetContext: opts.failGetContext || false,
    noToDataURL: Boolean(opts.noToDataURL),
    toDataURLThrows: opts.toDataURLThrows || null,
    getContext(kind, attrs) {
      getContextCalls.push({ kind, attrs: attrs === undefined ? undefined : { ...attrs } });
      this.context2dAttempts += 1;
      if (this.failGetContext) return null;
      if (kind === '2d') {
        if (contextMode && contextMode !== '2d') return null;
        contextMode = '2d';
        if (!context2d) {
          context2d = createFake2DContext(this, opts);
          contexts2d.push(context2d);
        }
        return context2d;
      }
      if (kind === 'webgl2' && opts.webgl2Context) {
        if (contextMode && contextMode !== 'webgl2') return null;
        contextMode = 'webgl2';
        return opts.webgl2Context;
      }
      return null;
    },
  };

  if (!canvas.noToDataURL) {
    canvas.toDataURL = function toDataURL(type, quality) {
      if (this.toDataURLThrows) throw this.toDataURLThrows;
      const mime = type || 'image/png';
      toDataURLCalls.push({ type, quality, mime });
      const ctx = context2d;
      const opCount = ctx ? ctx.ops.length : 0;
      const payload = `${this.width}x${this.height}:${opCount}:${ctx ? ctx.paintVersion : 0}`;
      return `data:${mime};base64,${asciiToBase64(payload)}`;
    };
  }

  return canvas;
}

function isStrictHostCanvasSource(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof value.getContext !== 'function') return false;
  if (typeof value.width !== 'number' || typeof value.height !== 'number') return false;
  if (value._attrs || value.ownerDocument || typeof value.getAttribute === 'function') return false;
  return true;
}

// Keep aligned with NON_PAINTING_CONTEXT_METHODS in src/air-canvas-host/canvas-backend.mjs:
// path construction, clip, and transform stack ops never advance paintVersion.
function createFake2DContext(canvas, opts) {
  const ops = [];
  const NON_PAINTING = new Set([
    'measureText', 'getImageData', 'createImageData', 'getLineDash', 'getTransform',
    'isPointInPath', 'isPointInStroke', 'getContextAttributes', 'isContextLost',
    'createLinearGradient', 'createRadialGradient', 'createConicGradient', 'createPattern',
    'save', 'restore', 'translate', 'rotate', 'scale', 'transform', 'setTransform', 'resetTransform',
    'beginPath', 'moveTo', 'lineTo', 'bezierCurveTo', 'quadraticCurveTo', 'arc', 'arcTo', 'ellipse',
    'rect', 'roundRect', 'closePath', 'clip', 'setLineDash',
  ]);
  const ctx = {
    canvas,
    fillStyle: '#000000',
    strokeStyle: '#000000',
    font: '10px sans-serif',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    shadowBlur: 0,
    shadowColor: 'rgba(0, 0, 0, 0)',
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    ops,
    paintVersion: 0,
    opLog: [],
  };

  for (const name of [
    'fillRect', 'clearRect', 'strokeRect', 'fillText', 'strokeText', 'drawImage',
    'beginPath', 'closePath', 'moveTo', 'lineTo', 'arc', 'rect', 'fill', 'stroke',
    'save', 'restore', 'translate', 'scale', 'rotate', 'transform', 'setTransform',
    'resetTransform', 'clip', 'roundRect', 'ellipse',
    'bezierCurveTo', 'quadraticCurveTo', 'arcTo', 'setLineDash',
  ]) {
    ctx[name] = (...args) => {
      if (opts.strictImageSource && name === 'drawImage' && !isStrictHostCanvasSource(args[0])) {
        throw new TypeError("Failed to execute 'drawImage' on 'CanvasRenderingContext2D': argument 1 is not a valid CanvasImageSource");
      }
      ctx.opLog.push(name);
      ops.push({ name, args });
      if (!NON_PAINTING.has(name)) {
        ctx.paintVersion += 1;
      }
      if (opts.onDraw) opts.onDraw(name, args);
    };
  }

  ctx.createPattern = (source, repetition) => {
    if (opts.strictImageSource && !isStrictHostCanvasSource(source)) {
      throw new TypeError("Failed to execute 'createPattern' on 'CanvasRenderingContext2D': argument 1 is not a valid CanvasImageSource");
    }
    ctx.opLog.push('createPattern');
    ops.push({ name: 'createPattern', args: [source, repetition] });
    return { source, repetition, setTransform() {} };
  };

  ctx.measureText = (text) => {
    ctx.opLog.push('measureText');
    return { width: String(text).length * 6 };
  };
  ctx.getImageData = (x, y, w, h) => {
    ctx.opLog.push('getImageData');
    return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
  };
  ctx.getTransform = () => {
    ctx.opLog.push('getTransform');
    ops.push({ name: 'getTransform', args: [] });
    return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  };
  ctx.getLineDash = () => {
    ctx.opLog.push('getLineDash');
    return [];
  };
  ctx.isPointInPath = () => false;
  ctx.isPointInStroke = () => false;
  ctx.putImageData = () => {
    ctx.opLog.push('putImageData');
    ctx.paintVersion += 1;
  };
  ctx.createLinearGradient = (...args) => {
    ctx.opLog.push('createLinearGradient');
    const stops = [];
    return { args, stops, addColorStop(offset, color) { stops.push([offset, color]); } };
  };
  ctx.createRadialGradient = (...args) => {
    ctx.opLog.push('createRadialGradient');
    const stops = [];
    return { args, stops, addColorStop(offset, color) { stops.push([offset, color]); } };
  };
  ctx.createConicGradient = (...args) => {
    ctx.opLog.push('createConicGradient');
    const stops = [];
    return { args, stops, addColorStop(offset, color) { stops.push([offset, color]); } };
  };

  return ctx;
}

export function createFakeHostCanvasFactory(opts = {}) {
  const created = [];
  const calls = [];
  const factory = (width, height, element) => {
    calls.push({ width, height, element });
    if (opts.throwOnCreate) throw opts.throwOnCreate;
    const canvas = opts.returnsUndefined
      ? undefined
      : (opts.returnsInvalid ? { width, height } : createFakeHostCanvas(width, height, opts.canvasOptions || {}));
    created.push(canvas);
    return canvas;
  };
  factory.created = created;
  factory.calls = calls;
  return factory;
}

// Mimics air-vnode VElement attribute surface (`_attrs` Map, getAttribute/setAttribute,
// `attributes` Map view) without importing air-vnode, so tests run standalone in clean Temp.
export function createVirtualCanvasElement({ id, width, height, tagName = 'CANVAS', reflectProps = true } = {}) {
  const attrs = new Map();
  if (id !== undefined) attrs.set('id', String(id));
  if (width !== undefined) attrs.set('width', String(width));
  if (height !== undefined) attrs.set('height', String(height));

  const el = {
    tagName,
    nodeName: tagName,
    nodeType: 1,
    _attrs: attrs,
    getAttribute(name) {
      const key = String(name).toLowerCase();
      return attrs.has(key) ? attrs.get(key) : null;
    },
    setAttribute(name, value) {
      attrs.set(String(name).toLowerCase(), value == null ? '' : String(value));
    },
    hasAttribute(name) {
      return attrs.has(String(name).toLowerCase());
    },
    removeAttribute(name) {
      attrs.delete(String(name).toLowerCase());
    },
  };
  Object.defineProperty(el, 'attributes', {
    get() {
      return attrs;
    },
  });

  if (reflectProps) {
    Object.defineProperty(el, 'width', {
      get() {
        const v = el.getAttribute('width');
        if (v === null || v === '') return 300;
        const n = Number(v);
        return Number.isFinite(n) && n >= 0 ? n : 300;
      },
      set(v) {
        el.setAttribute('width', v);
      },
    });
    Object.defineProperty(el, 'height', {
      get() {
        const v = el.getAttribute('height');
        if (v === null || v === '') return 150;
        const n = Number(v);
        return Number.isFinite(n) && n >= 0 ? n : 150;
      },
      set(v) {
        el.setAttribute('height', v);
      },
    });
  }

  return el;
}
