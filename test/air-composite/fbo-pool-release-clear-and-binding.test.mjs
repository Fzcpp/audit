import test from 'node:test';
import assert from 'node:assert/strict';

const { createFboPool } = await import(new URL('../../src/air-composite/fbo-pool.mjs', import.meta.url).href);

const GL = Object.freeze({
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
  READ_FRAMEBUFFER_BINDING: 0x8ca8,
  COLOR_ATTACHMENT0: 0x8ce0,
  FRAMEBUFFER_COMPLETE: 0x8cd5,
  FRAMEBUFFER_INCOMPLETE_ATTACHMENT: 0x8cd6,
  RENDERBUFFER: 0x8d41,
  RENDERBUFFER_BINDING: 0x8ca7,
  DEPTH24_STENCIL8: 0x88f0,
  DEPTH_STENCIL_ATTACHMENT: 0x821a,
  VIEWPORT: 0x0ba2,
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE0: 0x84c0,
  COLOR_BUFFER_BIT: 0x4000,
  DEPTH_BUFFER_BIT: 0x0100,
  STENCIL_BUFFER_BIT: 0x0400,
  SCISSOR_BOX: 0x0c10,
  SCISSOR_TEST: 0x0c11,
  COLOR_CLEAR_VALUE: 0x0c22,
  BLEND: 0x0be2,
  STENCIL_TEST: 0x0b90,
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
  DEPTH_WRITEMASK: 0x0b70,
  DEPTH_FUNC: 0x0b74,
  CULL_FACE_MODE: 0x0b45,
  FRONT_FACE: 0x0b46,
  COLOR_WRITEMASK: 0x0c23,
  BLEND_COLOR: 0x8005,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_ALIGNMENT: 0x0cf5,
  FUNC_ADD: 0x8006,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  ONE: 1,
  ZERO: 0,
});

function createStrictGL(options = {}) {
  const state = {
    drawBind: null,
    readBind: null,
    textureUnits: new Map(),
    activeUnit: GL.TEXTURE0,
    renderbufferBind: null,
    viewport: [0, 0, 1280, 800],
    clearHistory: [],
    scissorBox: [0, 0, 1280, 800],
    clearColor: [0, 0, 0, 0],
    enabled: new Set(),
    blendFunc: [1, 0, 1, 0],
    blendEquation: [GL.FUNC_ADD, GL.FUNC_ADD],
    colorMask: [true, true, true, true],
    extraParams: new Map([
      [GL.DEPTH_WRITEMASK, true],
      [GL.DEPTH_FUNC, 0x0201],
      [GL.CULL_FACE_MODE, 0x0405],
      [GL.FRONT_FACE, 0x0901],
      [GL.UNPACK_FLIP_Y_WEBGL, false],
      [GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
      [GL.UNPACK_ROW_LENGTH, 0],
      [GL.UNPACK_SKIP_ROWS, 0],
      [GL.UNPACK_SKIP_PIXELS, 0],
      [GL.UNPACK_ALIGNMENT, 4],
    ]),
    prog: null,
    vao: null,
  };
  const created = {
    framebuffers: new Set(),
    textures: new Set(),
    renderbuffers: new Set(),
  };
  const deleted = {
    framebuffers: new Set(),
    textures: new Set(),
    renderbuffers: new Set(),
  };
  const deleteCounts = new Map();
  const violations = [];
  const calls = [];
  let nextId = 1;

  function violation(kind, message) {
    violations.push({ kind, message });
  }

  function record(name, args) {
    calls.push({ name, args: Array.from(args) });
  }

  function isAlive(obj, set, deletedSet) {
    return Boolean(obj) && set.has(obj) && !deletedSet.has(obj);
  }

  function boundTexture() {
    return state.textureUnits.has(state.activeUnit) ? state.textureUnits.get(state.activeUnit) : null;
  }

  function setBoundTexture(tex) {
    state.textureUnits.set(state.activeUnit, tex);
  }

  function markDeleted(kind, obj, set, deletedSet, boundCheck) {
    if (!obj) return;
    if (!set.has(obj) || deletedSet.has(obj)) {
      violation('double-delete', `${kind} #${obj && obj.id} deleted twice or never created`);
      return;
    }
    if (boundCheck(obj)) {
      violation('delete-while-bound', `${kind} #${obj.id} deleted while still bound`);
    }
    set.delete(obj);
    deletedSet.add(obj);
    deleteCounts.set(obj, (deleteCounts.get(obj) || 0) + 1);
  }

  const methods = {
    createFramebuffer() {
      record('createFramebuffer', []);
      const fb = { kind: 'framebuffer', id: nextId++, attachments: new Map(), renderbuffers: new Map() };
      created.framebuffers.add(fb);
      return fb;
    },
    createTexture() {
      record('createTexture', []);
      const tex = { kind: 'texture', id: nextId++, storage: null };
      created.textures.add(tex);
      return tex;
    },
    createRenderbuffer() {
      record('createRenderbuffer', []);
      const rb = { kind: 'renderbuffer', id: nextId++, storage: null };
      created.renderbuffers.add(rb);
      return rb;
    },
    deleteFramebuffer(fb) {
      record('deleteFramebuffer', [fb]);
      markDeleted('framebuffer', fb, created.framebuffers, deleted.framebuffers,
        (obj) => state.drawBind === obj || state.readBind === obj);
      if (state.drawBind === fb) state.drawBind = null;
      if (state.readBind === fb) state.readBind = null;
    },
    deleteTexture(tex) {
      record('deleteTexture', [tex]);
      markDeleted('texture', tex, created.textures, deleted.textures,
        (obj) => Array.from(state.textureUnits.values()).includes(obj));
      for (const [unit, bound] of state.textureUnits) {
        if (bound === tex) state.textureUnits.set(unit, null);
      }
    },
    deleteRenderbuffer(rb) {
      record('deleteRenderbuffer', [rb]);
      markDeleted('renderbuffer', rb, created.renderbuffers, deleted.renderbuffers,
        (obj) => state.renderbufferBind === obj);
      if (state.renderbufferBind === rb) state.renderbufferBind = null;
    },
    bindFramebuffer(target, fb) {
      record('bindFramebuffer', [target, fb]);
      const value = fb === undefined ? null : fb;
      if (value !== null && !isAlive(value, created.framebuffers, deleted.framebuffers)) {
        violation('bind-deleted', 'bindFramebuffer with a deleted or unknown framebuffer');
        return;
      }
      if (target === GL.FRAMEBUFFER) {
        state.drawBind = value;
        state.readBind = value;
      } else if (target === GL.DRAW_FRAMEBUFFER) {
        state.drawBind = value;
      } else if (target === GL.READ_FRAMEBUFFER) {
        state.readBind = value;
      } else {
        violation('invalid-enum', 'bindFramebuffer target');
      }
    },
    bindTexture(target, tex) {
      record('bindTexture', [target, tex]);
      const value = tex === undefined ? null : tex;
      if (target !== GL.TEXTURE_2D) {
        violation('invalid-enum', 'bindTexture target');
        return;
      }
      if (value !== null && !isAlive(value, created.textures, deleted.textures)) {
        violation('bind-deleted', 'bindTexture with a deleted or unknown texture');
        return;
      }
      setBoundTexture(value);
    },
    bindRenderbuffer(target, rb) {
      record('bindRenderbuffer', [target, rb]);
      const value = rb === undefined ? null : rb;
      if (target !== GL.RENDERBUFFER) {
        violation('invalid-enum', 'bindRenderbuffer target');
        return;
      }
      if (value !== null && !isAlive(value, created.renderbuffers, deleted.renderbuffers)) {
        violation('bind-deleted', 'bindRenderbuffer with a deleted or unknown renderbuffer');
        return;
      }
      state.renderbufferBind = value;
    },
    activeTexture(unit) {
      record('activeTexture', [unit]);
      state.activeUnit = unit;
    },
    texParameteri(target, pname, value) {
      record('texParameteri', [target, pname, value]);
      if (!isAlive(boundTexture(), created.textures, deleted.textures)) {
        violation('no-texture', 'texParameteri without a live bound texture');
      }
    },
    texStorage2D(target, levels, internalFormat, width, height) {
      record('texStorage2D', [target, levels, internalFormat, width, height]);
      const tex = boundTexture();
      if (!isAlive(tex, created.textures, deleted.textures)) {
        violation('no-texture', 'texStorage2D without a live bound texture');
        return;
      }
      if (tex.storage) {
        violation('realloc-storage', `texStorage2D re-specified immutable storage on texture #${tex.id}`);
      }
      if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        violation('invalid-size', `texStorage2D invalid size ${width}x${height}`);
        return;
      }
      tex.storage = { levels, internalFormat, width, height };
    },
    texImage2D(target, level, internalFormat, width, height, border, format, type) {
      record('texImage2D', [target, level, internalFormat, width, height, border, format, type]);
      const tex = boundTexture();
      if (!isAlive(tex, created.textures, deleted.textures)) {
        violation('no-texture', 'texImage2D without a live bound texture');
        return;
      }
      if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        violation('invalid-size', `texImage2D invalid size ${width}x${height}`);
        return;
      }
      tex.storage = { levels: level + 1, internalFormat, width, height };
    },
    framebufferTexture2D(target, attachment, textarget, texture, level) {
      record('framebufferTexture2D', [target, attachment, textarget, texture, level]);
      const fb = target === GL.READ_FRAMEBUFFER ? state.readBind : state.drawBind;
      if (!fb || !isAlive(fb, created.framebuffers, deleted.framebuffers)) {
        violation('no-framebuffer', 'framebufferTexture2D without a live bound framebuffer');
        return;
      }
      if (textarget !== GL.TEXTURE_2D || level !== 0) {
        violation('invalid-enum', 'framebufferTexture2D target/level');
        return;
      }
      if (texture !== null && !isAlive(texture, created.textures, deleted.textures)) {
        violation('bind-deleted', 'framebufferTexture2D with a deleted or unknown texture');
        return;
      }
      fb.attachments.set(attachment, texture);
    },
    framebufferRenderbuffer(target, attachment, rbtarget, rb) {
      record('framebufferRenderbuffer', [target, attachment, rbtarget, rb]);
      const fb = target === GL.READ_FRAMEBUFFER ? state.readBind : state.drawBind;
      if (!fb || !isAlive(fb, created.framebuffers, deleted.framebuffers)) {
        violation('no-framebuffer', 'framebufferRenderbuffer without a live bound framebuffer');
        return;
      }
      if (rbtarget !== GL.RENDERBUFFER) {
        violation('invalid-enum', 'framebufferRenderbuffer rbtarget');
        return;
      }
      if (rb !== null && rb !== undefined && !isAlive(rb, created.renderbuffers, deleted.renderbuffers)) {
        violation('bind-deleted', 'framebufferRenderbuffer with a deleted or unknown renderbuffer');
        return;
      }
      fb.renderbuffers.set(attachment, rb === undefined ? null : rb);
    },
    renderbufferStorage(target, internalFormat, width, height) {
      record('renderbufferStorage', [target, internalFormat, width, height]);
      if (target !== GL.RENDERBUFFER || !isAlive(state.renderbufferBind, created.renderbuffers, deleted.renderbuffers)) {
        violation('no-renderbuffer', 'renderbufferStorage without a live bound renderbuffer');
        return;
      }
      state.renderbufferBind.storage = { internalFormat, width, height };
    },
    checkFramebufferStatus(target) {
      record('checkFramebufferStatus', [target]);
      const fb = target === GL.READ_FRAMEBUFFER ? state.readBind : state.drawBind;
      if (!fb) return GL.FRAMEBUFFER_COMPLETE;
      const color = fb.attachments.get(GL.COLOR_ATTACHMENT0);
      if (!color || !color.storage) return GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT;
      return GL.FRAMEBUFFER_COMPLETE;
    },
    viewport(x, y, w, h) {
      record('viewport', [x, y, w, h]);
      state.viewport = [x, y, w, h];
    },
    clear(mask) {
      record('clear', [mask]);
      state.clearHistory.push({ mask, framebuffer: state.drawBind, viewport: state.viewport.slice() });
    },
    scissor(x, y, w, h) {
      state.scissorBox = [x, y, w, h];
    },
    clearColor(r, g, b, a) {
      state.clearColor = [r, g, b, a];
    },
    enable(cap) {
      state.enabled.add(cap);
    },
    disable(cap) {
      state.enabled.delete(cap);
    },
    isEnabled(cap) {
      return state.enabled.has(cap);
    },
    blendFunc(src, dst) {
      state.blendFunc = [src, dst, src, dst];
    },
    blendFuncSeparate(a, b, c, d) {
      state.blendFunc = [a, b, c, d];
    },
    blendEquation(mode) {
      state.blendEquation = [mode, mode];
    },
    blendEquationSeparate(a, b) {
      state.blendEquation = [a, b];
    },
    useProgram(p) {
      state.prog = p;
    },
    bindVertexArray(v) {
      state.vao = v;
    },
    deleteVertexArray() {},
    pixelStorei(pname, value) {
      state.extraParams.set(pname, value);
    },
    depthMask(v) {
      state.extraParams.set(GL.DEPTH_WRITEMASK, v);
    },
    depthFunc(v) {
      state.extraParams.set(GL.DEPTH_FUNC, v);
    },
    cullFace(v) {
      state.extraParams.set(GL.CULL_FACE_MODE, v);
    },
    frontFace(v) {
      state.extraParams.set(GL.FRONT_FACE, v);
    },
    colorMask(r, g, b, a) {
      state.colorMask = [r, g, b, a];
    },
    blendColor(r, g, b, a) {
      state.extraParams.set(GL.BLEND_COLOR, [r, g, b, a]);
    },
    getParameter(pname) {
      switch (pname) {
        case GL.FRAMEBUFFER_BINDING:
          return state.drawBind;
        case GL.READ_FRAMEBUFFER_BINDING:
          return state.readBind;
        case GL.VIEWPORT:
          return new Int32Array(state.viewport);
        case GL.SCISSOR_BOX:
          return new Int32Array(state.scissorBox);
        case GL.COLOR_CLEAR_VALUE:
          return state.clearColor.slice();
        case GL.TEXTURE_BINDING_2D:
          return boundTexture();
        case GL.ACTIVE_TEXTURE:
          return state.activeUnit;
        case GL.RENDERBUFFER_BINDING:
          return state.renderbufferBind;
        case GL.CURRENT_PROGRAM:
          return state.prog;
        case GL.VERTEX_ARRAY_BINDING:
          return state.vao;
        case GL.BLEND_SRC_RGB:
          return state.blendFunc[0];
        case GL.BLEND_DST_RGB:
          return state.blendFunc[1];
        case GL.BLEND_SRC_ALPHA:
          return state.blendFunc[2];
        case GL.BLEND_DST_ALPHA:
          return state.blendFunc[3];
        case GL.BLEND_EQUATION_RGB:
          return state.blendEquation[0];
        case GL.BLEND_EQUATION_ALPHA:
          return state.blendEquation[1];
        case GL.BLEND_COLOR:
          return state.extraParams.get(GL.BLEND_COLOR) || [0, 0, 0, 0];
        case GL.COLOR_WRITEMASK:
          return state.colorMask.slice();
        default:
          return state.extraParams.has(pname) ? state.extraParams.get(pname) : null;
      }
    },
  };

  if (options.texImage) delete methods.texStorage2D;

  const gl = { ...GL, ...methods };

  return {
    gl,
    state,
    created,
    deleted,
    violations,
    calls,
    countsOf(name) {
      return calls.filter((c) => c.name === name).length;
    },
    deletedCount(obj) {
      return deleteCounts.get(obj) || 0;
    },
  };
}

test('fbo-pool size match: second acquire(W2,H2) allocates storage at W2xH2, never a stale first size', () => {
  const env = createStrictGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024, bucketSize: 1 });
  const first = pool.acquire({ width: 64, height: 48 });
  const second = pool.acquire({ width: 200, height: 120 });

  assert.equal(first.width, 64);
  assert.equal(first.height, 48);
  assert.equal(second.width, 200);
  assert.equal(second.height, 120);
  assert.equal(second.requestedWidth, 200);
  assert.equal(second.requestedHeight, 120);
  assert.notEqual(second.framebuffer, first.framebuffer);
  assert.notEqual(second.texture, first.texture);

  assert.deepEqual(
    { width: second.texture.storage.width, height: second.texture.storage.height },
    { width: 200, height: 120 },
    'lease texture storage matches requested W2,H2',
  );
  const storageCalls = env.calls.filter((c) => c.name === 'texStorage2D');
  assert.equal(storageCalls.length, 2);
  assert.deepEqual(storageCalls[0].args.slice(1), [1, GL.RGBA8, 64, 48]);
  assert.deepEqual(storageCalls[1].args.slice(1), [1, GL.RGBA8, 200, 120], 'second texStorage2D call uses W2,H2');

  const attached = second.framebuffer.attachments.get(GL.COLOR_ATTACHMENT0);
  assert.equal(attached, second.texture);
  assert.deepEqual({ width: attached.storage.width, height: attached.storage.height }, { width: 200, height: 120 });

  assert.deepEqual({ width: first.texture.storage.width, height: first.texture.storage.height }, { width: 64, height: 48 });
  pool.release(first);
  pool.release(second);
  assert.deepEqual(env.violations, []);
});

test('fbo-pool size match: bucketed acquire allocates >= requested size and matches computeBucket', () => {
  const env = createStrictGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const a = pool.acquire({ width: 33, height: 17 });
  const b = pool.acquire({ width: 100, height: 40 });

  assert.deepEqual({ width: a.width, height: a.height }, { width: 64, height: 32 });
  assert.deepEqual({ width: b.width, height: b.height }, { width: 128, height: 64 });
  const expected = pool.computeBucket(100, 40);
  assert.deepEqual({ width: b.texture.storage.width, height: b.texture.storage.height },
    { width: expected.width, height: expected.height });
  assert.ok(b.texture.storage.width >= b.requestedWidth);
  assert.ok(b.texture.storage.height >= b.requestedHeight);
  assert.equal(b.framebuffer.attachments.get(GL.COLOR_ATTACHMENT0), b.texture);
  assert.equal(b.texture.storage.width, 128, 'not the 64-wide first bucket');
  assert.equal(b.texture.storage.height, 64, 'not the 32-tall first bucket');

  pool.release(a);
  pool.release(b);
  assert.deepEqual(env.violations, []);
});

test('fbo-pool size match: texImage2D path allocates exact requested dims per lease', () => {
  const env = createStrictGL({ texImage: true });
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 1 });
  const h1 = pool.acquire({ width: 40, height: 24 });
  const h2 = pool.acquire({ width: 90, height: 70 });

  assert.equal(env.countsOf('texStorage2D'), 0);
  const images = env.calls.filter((c) => c.name === 'texImage2D');
  assert.equal(images.length, 2);
  assert.deepEqual(images[0].args.slice(3, 5), [40, 24]);
  assert.deepEqual(images[1].args.slice(3, 5), [90, 70], 'second texImage2D uses the new W2,H2');
  assert.deepEqual({ width: h2.texture.storage.width, height: h2.texture.storage.height }, { width: 90, height: 70 });
  assert.equal(h2.framebuffer.attachments.get(GL.COLOR_ATTACHMENT0), h2.texture);
  assert.deepEqual({ width: h1.texture.storage.width, height: h1.texture.storage.height }, { width: 40, height: 24 });

  pool.release(h1);
  pool.release(h2);
  assert.deepEqual(env.violations, []);
});

test('fbo-pool reuse: same-size acquire after release reuses slot with no new GL allocations', () => {
  const env = createStrictGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const a = pool.acquire({ width: 33, height: 17 });
  pool.release(a);
  const b = pool.acquire({ width: 40, height: 30 });

  assert.equal(b.slotId, a.slotId, 'same 64x32 bucket reuses the idle slot');
  assert.equal(b.framebuffer, a.framebuffer);
  assert.equal(b.texture, a.texture);
  assert.equal(env.countsOf('createFramebuffer'), 1);
  assert.equal(env.countsOf('createTexture'), 1);
  assert.equal(env.calls.filter((c) => c.name === 'texStorage2D' || c.name === 'texImage2D').length, 1);
  assert.equal(env.created.textures.size, 1, 'no extra pooled texture leaked');
  assert.equal(env.deleted.textures.size, 0);

  const stats = pool.getStats();
  assert.equal(stats.allocated, 1);
  assert.equal(stats.inUse, 1);
  assert.equal(stats.free, 0);
  assert.equal(stats.allocationCount, 1);
  assert.equal(stats.reuseCount, 1);
  assert.equal(b.width, 64);
  assert.equal(b.height, 32);
  assert.equal(b.requestedWidth, 40);
  assert.equal(b.requestedHeight, 30);
  assert.deepEqual({ width: b.texture.storage.width, height: b.texture.storage.height }, { width: 64, height: 32 });

  let defaultViewport = null;
  pool.withTarget(b, () => {
    defaultViewport = env.state.viewport.slice();
  });
  assert.deepEqual(defaultViewport, [0, 0, 40, 30], 'reused lease viewport follows the new logical size');
  pool.release(b);
  assert.deepEqual(env.violations, []);
});

test('fbo-pool release while bound: release unbinds FRAMEBUFFER/DRAW/READ so reuse never restores a released target', () => {
  const env = createStrictGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 1 });
  const host = env.gl.createFramebuffer();
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, host);

  const h1 = pool.acquire({ width: 32, height: 32 });
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, h1.framebuffer);
  env.gl.bindFramebuffer(GL.READ_FRAMEBUFFER, h1.framebuffer);
  pool.release(h1);
  assert.equal(env.state.drawBind, null, 'released slot must not stay the draw binding');
  assert.equal(env.state.readBind, null, 'released slot must not stay the read binding');
  assert.equal(env.deleted.framebuffers.size, 0, 'idle cached slot stays alive');

  const h1b = pool.acquire({ width: 32, height: 32 });
  assert.equal(h1b.framebuffer, h1.framebuffer);
  assert.equal(env.state.drawBind, null, 'acquire does not auto-bind the recycled framebuffer');

  env.gl.bindFramebuffer(GL.FRAMEBUFFER, h1b.framebuffer);
  assert.equal(env.state.drawBind, h1b.framebuffer);
  assert.equal(env.state.readBind, h1b.framebuffer);
  pool.release(h1b);
  assert.equal(env.state.drawBind, null, 'combined FRAMEBUFFER binding unbound on release');
  assert.equal(env.state.readBind, null, 'combined FRAMEBUFFER binding unbound on release');

  const h2 = pool.acquire({ width: 128, height: 96 });
  assert.notEqual(h2.framebuffer, h1.framebuffer);
  assert.deepEqual({ width: h2.texture.storage.width, height: h2.texture.storage.height }, { width: 128, height: 96 });
  assert.equal(env.state.drawBind, null, 'createSlot restores null, not the released slot framebuffer');
  assert.equal(env.state.readBind, null);
  env.gl.clear(GL.COLOR_BUFFER_BIT);
  const lastClear = env.state.clearHistory[env.state.clearHistory.length - 1];
  assert.equal(lastClear.framebuffer, null, 'stray draw after release lands on the default framebuffer');
  assert.notEqual(lastClear.framebuffer, h1.framebuffer);

  const h3 = pool.acquire({ width: 16, height: 16 });
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, host);
  env.gl.bindFramebuffer(GL.READ_FRAMEBUFFER, h3.framebuffer);
  pool.release(h3);
  assert.equal(env.state.drawBind, host, 'unrelated external draw binding preserved');
  assert.equal(env.state.readBind, null, 'bound read target of the released slot unbound');

  const callerTex = env.gl.createTexture();
  env.gl.bindTexture(GL.TEXTURE_2D, callerTex);
  const h4 = pool.acquire({ width: 24, height: 24 });
  env.gl.bindFramebuffer(GL.FRAMEBUFFER, h4.framebuffer);
  pool.release(h4);
  assert.equal(env.state.textureUnits.get(GL.TEXTURE0), callerTex, 'unrelated caller texture binding preserved');
  assert.equal(env.state.drawBind, null);

  pool.dispose();
  assert.deepEqual(env.violations, []);
});

test('fbo-pool release while bound: releasing a retired slot unbinds before deleting exactly once', () => {
  const env = createStrictGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 1 });
  const big = pool.acquire({ width: 300, height: 200 });
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, big.framebuffer);
  env.gl.bindFramebuffer(GL.READ_FRAMEBUFFER, big.framebuffer);

  pool.resize(128, 128);
  assert.equal(pool.getStats().allocated, 1, 'in-use oversized slot is retired, not destroyed yet');
  assert.equal(env.deleted.framebuffers.size, 0);

  pool.release(big);
  assert.equal(env.state.drawBind, null, 'unbound before delete');
  assert.equal(env.state.readBind, null, 'unbound before delete');
  assert.equal(env.deletedCount(big.framebuffer), 1);
  assert.equal(env.deletedCount(big.texture), 1);
  assert.equal(pool.getStats().allocated, 0);
  assert.equal(pool.getStats().totalBytes, 0);

  pool.dispose();
  pool.dispose();
  assert.equal(env.deletedCount(big.framebuffer), 1, 'no double delete after dispose');
  assert.equal(env.deletedCount(big.texture), 1, 'no double delete after dispose');
  assert.deepEqual(env.violations, []);
});

test('fbo-pool dispose: frees every pooled texture/framebuffer/renderbuffer once and unbinds bound resources', () => {
  const env = createStrictGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 16 });
  const a = pool.acquire({ width: 32, height: 32 });
  const b = pool.acquire({ width: 64, height: 48, needDepth: true });
  const c = pool.acquire({ width: 32, height: 32 });
  pool.release(c);

  const renderbuffer = b.framebuffer.renderbuffers.get(GL.DEPTH_STENCIL_ATTACHMENT);
  assert.ok(renderbuffer, 'depth slot exposes its renderbuffer attachment');

  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, a.framebuffer);
  env.gl.bindFramebuffer(GL.READ_FRAMEBUFFER, b.framebuffer);
  env.gl.bindTexture(GL.TEXTURE_2D, a.texture);
  env.gl.bindRenderbuffer(GL.RENDERBUFFER, renderbuffer);

  pool.dispose();
  assert.equal(env.created.framebuffers.size, 0);
  assert.equal(env.created.textures.size, 0);
  assert.equal(env.created.renderbuffers.size, 0);
  for (const lease of [a, b, c]) {
    assert.equal(env.deletedCount(lease.framebuffer), 1, `framebuffer of slot ${lease.slotId} deleted once`);
    assert.equal(env.deletedCount(lease.texture), 1, `texture of slot ${lease.slotId} deleted once`);
  }
  assert.equal(env.deletedCount(renderbuffer), 1);
  assert.equal(env.state.drawBind, null);
  assert.equal(env.state.readBind, null);
  assert.equal(env.state.textureUnits.get(GL.TEXTURE0), null);
  assert.equal(env.state.renderbufferBind, null);

  pool.dispose();
  assert.equal(env.countsOf('deleteFramebuffer'), 3, 'second dispose issues no deleteFramebuffer');
  assert.equal(env.countsOf('deleteTexture'), 3, 'second dispose issues no deleteTexture');
  assert.equal(env.countsOf('deleteRenderbuffer'), 1, 'second dispose issues no deleteRenderbuffer');
  assert.deepEqual(env.violations, []);
});

test('fbo-pool texture binding: release unbinds a bound released texture and cap eviction deletes it cleanly', () => {
  const env = createStrictGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 16, maxSlots: 1 });
  const first = pool.acquire({ width: 32, height: 32 });
  env.gl.activeTexture(GL.TEXTURE0);
  env.gl.bindTexture(GL.TEXTURE_2D, first.texture);
  pool.release(first);
  assert.equal(env.state.textureUnits.get(GL.TEXTURE0), null, 'released texture unbound from the active unit');
  assert.equal(env.deleted.textures.size, 0, 'idle slot still cached under the cap');

  const second = pool.acquire({ width: 64, height: 64 });
  assert.equal(env.deletedCount(first.texture), 1, 'cap eviction freed the idle slot texture');
  assert.equal(env.deletedCount(first.framebuffer), 1, 'cap eviction freed the idle slot framebuffer');
  assert.notEqual(second.texture, first.texture);
  assert.deepEqual({ width: second.texture.storage.width, height: second.texture.storage.height }, { width: 64, height: 64 });
  pool.release(second);
  pool.dispose();
  assert.deepEqual(env.violations, []);
});
