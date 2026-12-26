// Recording WebGL2 mock with CPU-backed texture storage for unit tests.

export const GL = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  NEAREST: 0x2600,
  LINEAR: 0x2601,
  CLAMP_TO_EDGE: 0x812f,
  REPEAT: 0x2900,
  ACTIVE_TEXTURE: 0x84e0,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_ROWS: 0x0cf6,
  TEXTURE0: 0x84c0,
  RGBA: 0x1908,
  RGBA8: 0x8058,
  R8: 0x8229,
  RED: 0x1903,
  RGBA32F: 0x8814,
  UNSIGNED_BYTE: 0x1401,
  FLOAT: 0x1406,
});

function internalFormatBpp(internalFormat) {
  if (internalFormat === GL.R8) return 1;
  if (internalFormat === GL.RGBA32F) return 16;
  return 4;
}

function formatInfo(format) {
  if (format === GL.RED) return { channels: 1, bytesPerElement: 1 };
  if (format === GL.RGBA32F) return { channels: 4, bytesPerElement: 4 };
  if (format === GL.RGBA) return { channels: 4, bytesPerElement: 1 };
  return { channels: 4, bytesPerElement: 1 };
}

export function createMockGL() {
  const calls = [];
  const textures = [];
  const boundByUnit = new Map();
  const pixelStore = new Map([
    [GL.UNPACK_ALIGNMENT, 4],
    [GL.UNPACK_SKIP_PIXELS, 0],
    [GL.UNPACK_SKIP_ROWS, 0],
    [GL.UNPACK_FLIP_Y_WEBGL, false],
    [GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
  ]);
  let activeUnit = 0;
  let nextHandleId = 1;
  let nonzeroSkipEverSet = false;

  function record(method, args) {
    calls.push({ method, args: Array.from(args), activeUnit });
  }

  function snapshotUnpackState() {
    return {
      alignment: pixelStore.get(GL.UNPACK_ALIGNMENT),
      skipPixels: pixelStore.get(GL.UNPACK_SKIP_PIXELS),
      skipRows: pixelStore.get(GL.UNPACK_SKIP_ROWS),
      flipY: pixelStore.get(GL.UNPACK_FLIP_Y_WEBGL),
      premultiplyAlpha: pixelStore.get(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL),
    };
  }

  function currentBound() {
    return boundByUnit.get(activeUnit) || null;
  }

  const gl = {
    ...GL,
    calls,
    textures,
    boundByUnit,
    pixelStore,
    get activeUnit() {
      return activeUnit;
    },
    get nonzeroSkipEverSet() {
      return nonzeroSkipEverSet;
    },
    callsTo(method) {
      return calls.filter((c) => c.method === method);
    },
    resetCalls() {
      calls.length = 0;
    },
    createTexture() {
      record('createTexture', arguments);
      const handle = {
        handleId: nextHandleId,
        deleted: false,
        storage: null,
        backing: null,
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
    },
    getParameter(pname) {
      record('getParameter', arguments);
      if (pname === GL.ACTIVE_TEXTURE) return GL.TEXTURE0 + activeUnit;
      return null;
    },
    activeTexture(unit) {
      record('activeTexture', arguments);
      activeUnit = unit - GL.TEXTURE0;
    },
    bindTexture(target, handle) {
      record('bindTexture', arguments);
      boundByUnit.set(activeUnit, handle);
    },
    texParameteri(target, pname, value) {
      record('texParameteri', arguments);
      const bound = currentBound();
      if (bound) bound.params[pname] = value;
    },
    pixelStorei(pname, value) {
      record('pixelStorei', arguments);
      pixelStore.set(pname, value);
      if ((pname === GL.UNPACK_SKIP_PIXELS || pname === GL.UNPACK_SKIP_ROWS) && value !== 0) {
        nonzeroSkipEverSet = true;
      }
    },
    texStorage2D(target, levels, internalformat, width, height) {
      record('texStorage2D', arguments);
      const bound = currentBound();
      if (!bound) throw new Error('mock gl: texStorage2D without bound texture');
      bound.storage = { levels, internalformat, width, height };
      bound.backing = new Uint8Array(width * height * internalFormatBpp(internalformat));
    },
    texSubImage2D(target, level, ...rest) {
      record('texSubImage2D', [target, level, ...rest]);
      const bound = currentBound();
      if (!bound || !bound.storage) throw new Error('mock gl: texSubImage2D before texStorage2D');
      const unpack = snapshotUnpackState();
      if (rest.length === 5) {
        const [x, y, format, type, source] = rest;
        const width = source.width;
        const height = source.height;
        bound.subUploads.push({
          mode: 'source', x, y, width, height, format, type, source, unpack, activeUnit,
        });
        bound.uploadedBytes = (bound.uploadedBytes || 0)
          + width * height * formatInfo(format).channels * formatInfo(format).bytesPerElement;
        return;
      }
      if (rest.length !== 7) {
        throw new Error(`mock gl: unexpected texSubImage2D arg count ${rest.length}`);
      }
      const [x, y, width, height, format, type, last] = rest;
      if (!ArrayBuffer.isView(last)) {
        bound.subUploads.push({
          mode: 'source', x, y, width, height, format, type, source: last, unpack, activeUnit,
        });
        bound.uploadedBytes = (bound.uploadedBytes || 0)
          + width * height * formatInfo(format).channels * formatInfo(format).bytesPerElement;
        return;
      }
      const pixels = last;
      if (type === GL.FLOAT) {
        if (!(pixels instanceof Float32Array)) {
          throw new Error('mock gl: INVALID_OPERATION texSubImage2D type FLOAT requires Float32Array');
        }
      } else if (type === GL.UNSIGNED_BYTE) {
        if (!(pixels instanceof Uint8Array) && !(pixels instanceof Uint8ClampedArray)) {
          throw new Error('mock gl: INVALID_OPERATION texSubImage2D type UNSIGNED_BYTE requires Uint8Array or Uint8ClampedArray');
        }
      }
      const f = formatInfo(format);
      const bytesPerPixel = f.channels * f.bytesPerElement;
      const rawBytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
      const rowBytes = width * bytesPerPixel;
      const align = pixelStore.get(GL.UNPACK_ALIGNMENT) || 1;
      const srcStride = Math.ceil(rowBytes / align) * align;
      const dstStride = bound.storage.width * internalFormatBpp(bound.storage.internalformat);
      const texBpp = internalFormatBpp(bound.storage.internalformat);

      if (srcStride !== rowBytes) {
        for (let row = 0; row < height; row += 1) {
          for (let i = 0; i < rowBytes; i += 1) {
            const srcIdx = row * srcStride + i;
            const dstIdx = (y + row) * dstStride + (x * texBpp) + i;
            if (srcIdx < rawBytes.length && dstIdx < bound.backing.length) {
              bound.backing[dstIdx] = rawBytes[srcIdx];
            }
          }
        }
      } else {
        for (let row = 0; row < height; row += 1) {
          const srcStart = row * rowBytes;
          const dstStart = (y + row) * dstStride + x * texBpp;
          bound.backing.set(rawBytes.subarray(srcStart, srcStart + rowBytes), dstStart);
        }
      }

      bound.subUploads.push({
        mode: 'pixels', x, y, width, height, format, type, pixels, unpack, activeUnit,
      });
      bound.uploadedBytes = (bound.uploadedBytes || 0) + width * height * texBpp;
    },
  };

  return gl;
}

export function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
