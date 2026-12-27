const GL_FALLBACK = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  TEXTURE_BINDING_2D: 0x8069,
  LINEAR: 0x2601,
  CLAMP_TO_EDGE: 0x812f,
  RGBA8: 0x8058,
  RGBA: 0x1908,
  UNSIGNED_BYTE: 0x1401,
  FRAMEBUFFER: 0x8d40,
  DRAW_FRAMEBUFFER: 0x8ca9,
  READ_FRAMEBUFFER: 0x8ca8,
  FRAMEBUFFER_BINDING: 0x8ca6,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER_BINDING: 0x8ca8,
  COLOR_ATTACHMENT0: 0x8ce0,
  FRAMEBUFFER_COMPLETE: 0x8cd5,
  RENDERBUFFER: 0x8d41,
  RENDERBUFFER_BINDING: 0x8ca7,
  DEPTH24_STENCIL8: 0x88f0,
  DEPTH_STENCIL_ATTACHMENT: 0x821a,
  VIEWPORT: 0x0ba2,
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE0: 0x84c0,
});

function enumOf(gl, key) {
  const value = gl[key];
  return value === undefined || value === null ? GL_FALLBACK[key] : value;
}

function callIf(gl, method, ...args) {
  if (typeof gl[method] === 'function') return gl[method](...args);
  return undefined;
}

function safeParameter(gl, pname) {
  if (typeof gl.getParameter !== 'function' || pname === undefined) return undefined;
  try {
    return gl.getParameter(pname);
  } catch {
    return undefined;
  }
}

export const FBO_COLOR_BYTES_PER_PIXEL = 4;
export const FBO_DEPTH_STENCIL_BYTES_PER_PIXEL = 4;
export const FBO_DEFAULT_BUCKET_SIZE = 32;

export function createFboPool(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('createFboPool: options object is required');
  }
  const { gl } = options;
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
    throw new TypeError('createFboPool: gl context is required');
  }
  for (const method of ['createFramebuffer', 'createTexture', 'bindFramebuffer', 'bindTexture', 'framebufferTexture2D']) {
    if (typeof gl[method] !== 'function') {
      throw new TypeError(`createFboPool: gl.${method} is required`);
    }
  }

  let maxWidth = options.maxWidth === undefined ? 4096 : options.maxWidth;
  let maxHeight = options.maxHeight === undefined ? 4096 : options.maxHeight;
  assertPositiveDimension(maxWidth, 'maxWidth');
  assertPositiveDimension(maxHeight, 'maxHeight');
  maxWidth = Math.floor(maxWidth);
  maxHeight = Math.floor(maxHeight);

  const bucketSize = options.bucketSize === undefined ? FBO_DEFAULT_BUCKET_SIZE : options.bucketSize;
  if (!Number.isInteger(bucketSize) || bucketSize < 1) {
    throw new RangeError(`createFboPool: bucketSize must be a positive integer, got ${String(bucketSize)}`);
  }

  const buckets = new Map();
  const handleSlots = new WeakMap();
  let nextSlotId = 1;
  let allocatedCount = 0;
  let inUseCount = 0;
  let peakInUse = 0;
  let allocationCount = 0;
  let reuseCount = 0;
  let totalBytes = 0;
  let trackedDrawFramebuffer = null;
  let trackedReadFramebuffer = null;
  let trackedRenderbuffer = null;
  let trackedTexture = null;
  let trackedViewport = null;
  let disposed = false;

  function getBoundDrawFramebuffer() {
    const value = safeParameter(gl, enumOf(gl, 'DRAW_FRAMEBUFFER_BINDING'));
    const merged = value === undefined ? safeParameter(gl, enumOf(gl, 'FRAMEBUFFER_BINDING')) : value;
    if (merged !== undefined) {
      trackedDrawFramebuffer = merged === undefined ? null : merged;
      return trackedDrawFramebuffer;
    }
    return trackedDrawFramebuffer;
  }

  function getBoundReadFramebuffer() {
    const value = safeParameter(gl, enumOf(gl, 'READ_FRAMEBUFFER_BINDING'));
    if (value !== undefined) {
      trackedReadFramebuffer = value;
      return trackedReadFramebuffer;
    }
    return trackedReadFramebuffer;
  }

  function getBoundRenderbuffer() {
    const value = safeParameter(gl, enumOf(gl, 'RENDERBUFFER_BINDING'));
    if (value !== undefined) {
      trackedRenderbuffer = value;
      return trackedRenderbuffer;
    }
    return trackedRenderbuffer;
  }

  function getBoundTexture() {
    const value = safeParameter(gl, enumOf(gl, 'TEXTURE_BINDING_2D'));
    if (value !== undefined) {
      trackedTexture = value;
      return trackedTexture;
    }
    return trackedTexture;
  }

  function getViewport() {
    const raw = safeParameter(gl, enumOf(gl, 'VIEWPORT'));
    if (raw && typeof raw.length === 'number' && raw.length >= 4) {
      trackedViewport = [raw[0], raw[1], raw[2], raw[3]];
      return trackedViewport;
    }
    return trackedViewport ? trackedViewport.slice() : null;
  }

  function restoreFramebuffers(prevDraw, prevRead) {
    const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
    const readTarget = enumOf(gl, 'READ_FRAMEBUFFER');
    callIf(gl, 'bindFramebuffer', drawTarget, prevDraw === undefined ? null : prevDraw);
    trackedDrawFramebuffer = prevDraw === undefined ? null : prevDraw;
    if (prevRead !== undefined) {
      callIf(gl, 'bindFramebuffer', readTarget, prevRead);
      trackedReadFramebuffer = prevRead;
    }
  }

  function restoreRenderbuffer(prevRb) {
    const target = enumOf(gl, 'RENDERBUFFER');
    callIf(gl, 'bindRenderbuffer', target, prevRb === undefined ? null : prevRb);
    trackedRenderbuffer = prevRb === undefined ? null : prevRb;
  }

  function restoreTexture(prevTex) {
    const target = enumOf(gl, 'TEXTURE_2D');
    callIf(gl, 'bindTexture', target, prevTex === undefined ? null : prevTex);
    trackedTexture = prevTex === undefined ? null : prevTex;
  }

  function bucketKey(bw, bh, withDepthStencil) {
    return `${bw}x${bh}:${withDepthStencil ? 1 : 0}`;
  }

  function computeBucket(width, height) {
    const bw = Math.min(maxWidth, Math.ceil(width / bucketSize) * bucketSize);
    const bh = Math.min(maxHeight, Math.ceil(height / bucketSize) * bucketSize);
    return { width: Math.max(1, bw), height: Math.max(1, bh) };
  }

  function bytesForSlot(width, height, withDepthStencil) {
    const color = width * height * FBO_COLOR_BYTES_PER_PIXEL;
    return withDepthStencil ? color + width * height * FBO_DEPTH_STENCIL_BYTES_PER_PIXEL : color;
  }

  function createSlot(bw, bh, withDepthStencil, reqW, reqH) {
    const prevDraw = getBoundDrawFramebuffer();
    const prevRead = getBoundReadFramebuffer();
    const prevRb = getBoundRenderbuffer();
    const prevTex = getBoundTexture();
    const prevViewport = getViewport();
    const textureTarget = enumOf(gl, 'TEXTURE_2D');
    const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
    const renderbufferTarget = enumOf(gl, 'RENDERBUFFER');

    let framebuffer = null;
    let texture = null;
    let renderbuffer = null;

    try {
      framebuffer = gl.createFramebuffer();
      if (!framebuffer) throw new Error('createFboPool: gl.createFramebuffer returned null');
      texture = gl.createTexture();
      if (!texture) throw new Error('createFboPool: gl.createTexture returned null');
      callIf(gl, 'bindTexture', textureTarget, texture);
      trackedTexture = texture;
      callIf(gl, 'texParameteri', textureTarget, enumOf(gl, 'TEXTURE_MIN_FILTER'), enumOf(gl, 'LINEAR'));
      callIf(gl, 'texParameteri', textureTarget, enumOf(gl, 'TEXTURE_MAG_FILTER'), enumOf(gl, 'LINEAR'));
      callIf(gl, 'texParameteri', textureTarget, enumOf(gl, 'TEXTURE_WRAP_S'), enumOf(gl, 'CLAMP_TO_EDGE'));
      callIf(gl, 'texParameteri', textureTarget, enumOf(gl, 'TEXTURE_WRAP_T'), enumOf(gl, 'CLAMP_TO_EDGE'));
      if (typeof gl.texStorage2D === 'function') {
        gl.texStorage2D(textureTarget, 1, enumOf(gl, 'RGBA8'), bw, bh);
      } else if (typeof gl.texImage2D === 'function') {
        gl.texImage2D(textureTarget, 0, enumOf(gl, 'RGBA8'), bw, bh, 0, enumOf(gl, 'RGBA'), enumOf(gl, 'UNSIGNED_BYTE'), null);
      }

      // Bind only the DRAW framebuffer so any caller READ_FRAMEBUFFER binding is never clobbered.
      gl.bindFramebuffer(drawTarget, framebuffer);
      trackedDrawFramebuffer = framebuffer;
      gl.framebufferTexture2D(drawTarget, enumOf(gl, 'COLOR_ATTACHMENT0'), textureTarget, texture, 0);
      if (typeof gl.drawBuffers === 'function') {
        callIf(gl, 'drawBuffers', [enumOf(gl, 'COLOR_ATTACHMENT0')]);
      }

      if (withDepthStencil) {
        if (
          typeof gl.createRenderbuffer !== 'function'
          || typeof gl.renderbufferStorage !== 'function'
          || typeof gl.framebufferRenderbuffer !== 'function'
        ) {
          throw new Error('createFboPool: needDepth requires createRenderbuffer, renderbufferStorage and framebufferRenderbuffer');
        }
        renderbuffer = gl.createRenderbuffer();
        if (!renderbuffer) throw new Error('createFboPool: gl.createRenderbuffer returned null');
        callIf(gl, 'bindRenderbuffer', renderbufferTarget, renderbuffer);
        trackedRenderbuffer = renderbuffer;
        gl.renderbufferStorage(renderbufferTarget, enumOf(gl, 'DEPTH24_STENCIL8'), bw, bh);
        gl.framebufferRenderbuffer(
          drawTarget,
          enumOf(gl, 'DEPTH_STENCIL_ATTACHMENT'),
          renderbufferTarget,
          renderbuffer,
        );
      }

      if (typeof gl.checkFramebufferStatus === 'function') {
        const status = gl.checkFramebufferStatus(drawTarget);
        if (status !== undefined && status !== enumOf(gl, 'FRAMEBUFFER_COMPLETE')) {
          throw new Error(`createFboPool: framebuffer incomplete (status=0x${Number(status).toString(16)})`);
        }
      }
    } catch (err) {
      restoreTexture(prevTex);
      restoreRenderbuffer(prevRb);
      restoreFramebuffers(prevDraw, prevRead);
      if (prevViewport) {
        callIf(gl, 'viewport', prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
      }
      callIf(gl, 'deleteFramebuffer', framebuffer);
      callIf(gl, 'deleteTexture', texture);
      if (renderbuffer) callIf(gl, 'deleteRenderbuffer', renderbuffer);
      throw err;
    }

    restoreTexture(prevTex);
    restoreRenderbuffer(prevRb);
    restoreFramebuffers(prevDraw, prevRead);
    if (prevViewport) {
      callIf(gl, 'viewport', prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
    }

    const handle = Object.freeze({
      framebuffer,
      texture,
      width: bw,
      height: bh,
      slotId: nextSlotId++,
      requestedWidth: reqW,
      requestedHeight: reqH,
      depthStencil: Boolean(withDepthStencil),
    });
    const slot = {
      handle,
      framebuffer,
      texture,
      renderbuffer,
      width: bw,
      height: bh,
      depthStencil: Boolean(withDepthStencil),
      bytes: bytesForSlot(bw, bh, withDepthStencil),
      inUse: false,
      retired: false,
    };
    handleSlots.set(handle, slot);
    allocationCount += 1;
    return slot;
  }

  function destroySlot(slot) {
    callIf(gl, 'deleteFramebuffer', slot.framebuffer);
    callIf(gl, 'deleteTexture', slot.texture);
    if (slot.renderbuffer) callIf(gl, 'deleteRenderbuffer', slot.renderbuffer);
    const key = bucketKey(slot.width, slot.height, slot.depthStencil);
    const list = buckets.get(key);
    if (list) {
      const idx = list.indexOf(slot);
      if (idx !== -1) list.splice(idx, 1);
      if (list.length === 0) buckets.delete(key);
    }
    allocatedCount -= 1;
    totalBytes -= slot.bytes;
    handleSlots.delete(slot.handle);
  }

  function assertNotDisposed(action) {
    if (disposed) throw new Error(`fboPool.${action}: pool has been disposed`);
  }

  function acquire({ width, height, needDepth = false } = {}) {
    assertNotDisposed('acquire');
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new RangeError(`fboPool.acquire: width and height must be positive finite numbers, got ${String(width)}x${String(height)}`);
    }
    const reqW = Math.ceil(width);
    const reqH = Math.ceil(height);
    if (reqW > maxWidth || reqH > maxHeight) {
      throw new RangeError(`fboPool.acquire: requested ${reqW}x${reqH} exceeds pool max ${maxWidth}x${maxHeight}`);
    }
    const { width: bw, height: bh } = computeBucket(reqW, reqH);
    const ds = Boolean(needDepth);
    const key = bucketKey(bw, bh, ds);
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    let slot = null;
    for (let i = 0; i < list.length; i += 1) {
      const candidate = list[i];
      if (!candidate.inUse && !candidate.retired) {
        slot = candidate;
        break;
      }
    }
    if (slot) {
      reuseCount += 1;
    } else {
      slot = createSlot(bw, bh, ds, reqW, reqH);
      list.push(slot);
      allocatedCount += 1;
      totalBytes += slot.bytes;
    }
    slot.inUse = true;
    inUseCount += 1;
    if (inUseCount > peakInUse) peakInUse = inUseCount;
    return slot.handle;
  }

  function release(handle) {
    if (!handle || (typeof handle !== 'object' && typeof handle !== 'function')) {
      throw new TypeError('fboPool.release: handle must be an object returned by acquire');
    }
    if (disposed) throw new Error('fboPool.release: pool has been disposed');
    const slot = handleSlots.get(handle);
    if (!slot) {
      throw new Error('fboPool.release: unknown or foreign FBO handle');
    }
    if (!slot.inUse) {
      throw new Error(`fboPool.release: handle ${String(handle.slotId)} is not currently acquired`);
    }
    slot.inUse = false;
    inUseCount -= 1;
    if (slot.retired) {
      destroySlot(slot);
    }
  }

  function withTarget(handle, fn, viewport) {
    if (typeof fn !== 'function') {
      throw new TypeError('fboPool.withTarget: fn must be a function');
    }
    if (disposed) throw new Error('fboPool.withTarget: pool has been disposed');
    const slot = handle && handleSlots.get(handle);
    if (!slot) throw new Error('fboPool.withTarget: unknown or foreign FBO handle');
    if (!slot.inUse) throw new Error('fboPool.withTarget: handle is not currently acquired');

    const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
    const readTarget = enumOf(gl, 'READ_FRAMEBUFFER');
    const prevDraw = getBoundDrawFramebuffer();
    const prevRead = getBoundReadFramebuffer();
    const prevViewport = getViewport();

    let vx = 0;
    let vy = 0;
    let vw = slot.width;
    let vh = slot.height;
    if (viewport !== undefined && viewport !== null) {
      if (Array.isArray(viewport) || ArrayBuffer.isView(viewport)) {
        if (viewport.length < 4) {
          throw new RangeError('fboPool.withTarget: viewport array must have 4 entries [x, y, width, height]');
        }
        vx = Number(viewport[0]);
        vy = Number(viewport[1]);
        vw = Number(viewport[2]);
        vh = Number(viewport[3]);
      } else if (typeof viewport === 'object') {
        vx = viewport.x !== undefined ? Number(viewport.x) : vx;
        vy = viewport.y !== undefined ? Number(viewport.y) : vy;
        vw = viewport.width !== undefined ? Number(viewport.width) : vw;
        vh = viewport.height !== undefined ? Number(viewport.height) : vh;
      } else {
        throw new TypeError('fboPool.withTarget: viewport must be [x, y, width, height] or { x, y, width, height }');
      }
      if (![vx, vy, vw, vh].every(Number.isFinite) || vw < 0 || vh < 0) {
        throw new RangeError(
          `fboPool.withTarget: viewport must be finite with non-negative width/height, got [${[vx, vy, vw, vh].join(', ')}]`,
        );
      }
    }

    gl.bindFramebuffer(drawTarget, handle.framebuffer);
    trackedDrawFramebuffer = handle.framebuffer;
    callIf(gl, 'viewport', vx, vy, vw, vh);
    trackedViewport = [vx, vy, vw, vh];

    try {
      return fn(handle);
    } finally {
      callIf(gl, 'bindFramebuffer', drawTarget, prevDraw === undefined ? null : prevDraw);
      trackedDrawFramebuffer = prevDraw === undefined ? null : prevDraw;
      if (prevRead !== undefined) {
        callIf(gl, 'bindFramebuffer', readTarget, prevRead);
        trackedReadFramebuffer = prevRead;
      }
      if (prevViewport) {
        callIf(gl, 'viewport', prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
        trackedViewport = prevViewport;
      }
    }
  }

  function resize(nextMaxWidth, nextMaxHeight) {
    assertNotDisposed('resize');
    if (nextMaxWidth && typeof nextMaxWidth === 'object') {
      nextMaxHeight = nextMaxWidth.maxHeight;
      nextMaxWidth = nextMaxWidth.maxWidth;
    }
    if (nextMaxWidth === undefined) nextMaxWidth = maxWidth;
    if (nextMaxHeight === undefined) nextMaxHeight = maxHeight;
    assertPositiveDimension(nextMaxWidth, 'maxWidth');
    assertPositiveDimension(nextMaxHeight, 'maxHeight');
    maxWidth = Math.floor(nextMaxWidth);
    maxHeight = Math.floor(nextMaxHeight);

    for (const list of Array.from(buckets.values())) {
      for (const slot of list.slice()) {
        if (slot.width > maxWidth || slot.height > maxHeight) {
          if (slot.inUse) {
            slot.retired = true;
          } else {
            destroySlot(slot);
          }
        }
      }
    }
    return getStats();
  }

  function clearIdle() {
    assertNotDisposed('clearIdle');
    for (const list of Array.from(buckets.values())) {
      for (const slot of list.slice()) {
        if (!slot.inUse) destroySlot(slot);
      }
    }
    return getStats();
  }

  function dispose() {
    for (const list of Array.from(buckets.values())) {
      for (const slot of list.slice()) {
        if (slot.inUse) {
          slot.inUse = false;
          inUseCount -= 1;
        }
        destroySlot(slot);
      }
    }
    buckets.clear();
    disposed = true;
  }

  function getStats() {
    return {
      allocated: allocatedCount,
      inUse: inUseCount,
      totalBytes,
      allocationCount,
      reuseCount,
      free: allocatedCount - inUseCount,
      peakInUse,
      maxWidth,
      maxHeight,
      disposed,
    };
  }

  return {
    acquire,
    release,
    withTarget,
    resize,
    getStats,
    clearIdle,
    dispose,
    computeBucket: (width, height) => {
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        throw new RangeError(`fboPool.computeBucket: width and height must be positive finite numbers, got ${String(width)}x${String(height)}`);
      }
      return computeBucket(Math.ceil(width), Math.ceil(height));
    },
    get disposed() {
      return disposed;
    },
    get maxWidth() {
      return maxWidth;
    },
    get maxHeight() {
      return maxHeight;
    },
    get bucketSize() {
      return bucketSize;
    },
  };
}

function assertPositiveDimension(value, label) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive finite number, got ${String(value)}`);
  }
}
