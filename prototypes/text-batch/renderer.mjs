// WebGL2 instanced text-batch renderer (TexInstance 128 B, 8 vec4 instance attributes + a_pos).
// Browser-safe pure JS ESM. Uses fixed slot positions inside one VBO: each run draws a contiguous
// slot-index interval [firstSlot, firstSlot + count) by pointing the instance attribute offsets
// at firstSlot * 128, so L1 text updates only upload changed slot byte ranges via bufferSubData.

import {
  T_STRIDE,
  T_FLOATS,
  TextInstancePool,
  buildTextDrawRuns,
  mergeByteRanges,
} from './text-packer.mjs';

export const TEXT_ATTRIBUTES = Object.freeze([
  { name: 'a_rect', location: 1, byteOffset: 0 },
  { name: 'a_uv_rect', location: 2, byteOffset: 16 },
  { name: 'a_clamp', location: 3, byteOffset: 32 },
  { name: 'a_tint', location: 4, byteOffset: 48 },
  { name: 'a_mat_linear', location: 5, byteOffset: 64 },
  { name: 'a_mat_t_opacity_texmode', location: 6, byteOffset: 80 },
  { name: 'a_param', location: 7, byteOffset: 96 },
  { name: 'a_aux_uv', location: 8, byteOffset: 112 },
]);

export const TOTAL_VERTEX_ATTRIBS = TEXT_ATTRIBUTES.length + 1; // 9 <= MAX_VERTEX_ATTRIBS (>=16)

export const TEXT_VERTEX_SHADER = [
  '#version 300 es',
  'precision highp float;',
  'layout(location = 0) in vec2 a_pos;',
  'layout(location = 1) in vec4 a_rect;',
  'layout(location = 2) in vec4 a_uv_rect;',
  'layout(location = 3) in vec4 a_clamp;',
  'layout(location = 4) in vec4 a_tint;',
  'layout(location = 5) in vec4 a_mat_linear;',
  'layout(location = 6) in vec4 a_mat_t_opacity_texmode;',
  'layout(location = 7) in vec4 a_param;',
  'layout(location = 8) in vec4 a_aux_uv;',
  'uniform vec2 u_canvas;',
  'out vec2 v_uv;',
  'out vec4 v_clamp;',
  'out vec4 v_tint;',
  'out vec2 v_meta;',
  'void main() {',
  '  vec2 local = mix(a_rect.xy, a_rect.zw, a_pos);',
  '  vec2 p = vec2(',
  '    a_mat_linear.x * local.x + a_mat_linear.z * local.y + a_mat_t_opacity_texmode.x,',
  '    a_mat_linear.y * local.x + a_mat_linear.w * local.y + a_mat_t_opacity_texmode.y',
  '  );',
  '  gl_Position = vec4(p.x / u_canvas.x * 2.0 - 1.0, 1.0 - p.y / u_canvas.y * 2.0, 0.0, 1.0);',
  '  v_uv = a_uv_rect.xy + a_pos * a_uv_rect.zw;',
  '  v_clamp = a_clamp;',
  '  v_tint = a_tint;',
  '  v_meta = vec2(a_mat_t_opacity_texmode.z, a_mat_t_opacity_texmode.w);',
  '}',
].join('\n');

// Premultiplied output for blendFunc(ONE, ONE_MINUS_SRC_ALPHA):
// - Atlas glyphs are white masks rasterized with fillText on transparent black and uploaded with
//   UNPACK_PREMULTIPLY_ALPHA_WEBGL=true, so sampled.rgb == sampled.a (premultiplied white).
// - texMode 1 (alpha mask + instance tint) outputs vec4(tint.rgb * tint.a, tint.a) * sampled.a * opacity,
//   which never introduces dark (black-fringe) RGB at AA edges.
// - texMode 0/2 (colored RGBA bitmap / colored cell) outputs premultiplied sampled.rgb * tint.rgb * tint.a.
export const TEXT_FRAGMENT_SHADER = [
  '#version 300 es',
  'precision highp float;',
  'precision highp int;',
  'uniform sampler2D u_tex;',
  'uniform vec2 u_texSize;',
  'in vec2 v_uv;',
  'in vec4 v_clamp;',
  'in vec4 v_tint;',
  'in vec2 v_meta;',
  'out vec4 outColor;',
  'void main() {',
  '  if (v_meta.x <= 0.0) discard;',
  '  vec2 texel = clamp(v_uv * u_texSize, v_clamp.xy, v_clamp.zw);',
  '  vec4 sampled = texture(u_tex, texel / u_texSize);',
  '  float alpha = sampled.a * v_tint.a * v_meta.x;',
  '  int texMode = int(v_meta.y + 0.5);',
  '  if (texMode == 1 || texMode == 3) {',
  '    outColor = vec4(v_tint.rgb * alpha, alpha);',
  '  } else {',
  '    outColor = vec4(sampled.rgb * v_tint.rgb * (v_tint.a * v_meta.x), alpha);',
  '  }',
  '}',
].join('\n');

export const DRAW_METHOD_NAMES = Object.freeze([
  'drawArrays',
  'drawArraysInstanced',
  'drawElements',
  'drawElementsInstanced',
]);

function byteLengthOfArgs(args) {
  const src = args[2];
  if (src == null) return 0;
  if (typeof src === 'number') return src;
  const bpe = src.BYTES_PER_ELEMENT || 1;
  if (args.length >= 5 && typeof args[4] === 'number') return args[4] * bpe;
  if (args.length >= 4 && typeof args[3] === 'number' && src.buffer && src.length !== undefined) {
    return src.byteLength - args[3] * bpe;
  }
  return src.byteLength !== undefined ? src.byteLength : 0;
}

export function createGlCounters() {
  return {
    drawArrays: 0,
    drawArraysInstanced: 0,
    drawElements: 0,
    drawElementsInstanced: 0,
    drawCallsTotal: 0,
    instancesDrawn: 0,
    useProgram: 0,
    bindTexture: 0,
    bindFramebuffer: 0,
    bindBuffer: 0,
    bindVertexArray: 0,
    vertexAttribPointer: 0,
    bufferDataCalls: 0,
    bufferDataBytes: 0,
    bufferSubDataCalls: 0,
    bufferSubDataBytes: 0,
    texImage2DCalls: 0,
    texSubImage2DCalls: 0,
    uniformCalls: 0,
    pixelStoreiCalls: 0,
    clearCalls: 0,
    readPixelsCalls: 0,
    finishCalls: 0,
  };
}

export function instrumentWebGl(gl) {
  const totals = createGlCounters();
  const wrap = (name, fn) => {
    if (typeof gl[name] !== 'function') return;
    const original = gl[name].bind(gl);
    Object.defineProperty(gl, name, {
      configurable: true,
      writable: true,
      value: function (...args) {
        fn(args);
        return original(...args);
      },
    });
  };

  for (const name of DRAW_METHOD_NAMES) {
    wrap(name, (args) => {
      totals[name] += 1;
      totals.drawCallsTotal += 1;
      if (name === 'drawArraysInstanced') totals.instancesDrawn += args[3] || 0;
      if (name === 'drawElementsInstanced') totals.instancesDrawn += args[4] || 0;
    });
  }
  wrap('useProgram', () => { totals.useProgram += 1; });
  wrap('bindTexture', () => { totals.bindTexture += 1; });
  wrap('bindFramebuffer', () => { totals.bindFramebuffer += 1; });
  wrap('bindBuffer', () => { totals.bindBuffer += 1; });
  wrap('bindVertexArray', () => { totals.bindVertexArray += 1; });
  wrap('vertexAttribPointer', () => { totals.vertexAttribPointer += 1; });
  wrap('bufferData', (args) => {
    totals.bufferDataCalls += 1;
    totals.bufferDataBytes += byteLengthOfArgs(args);
  });
  wrap('bufferSubData', (args) => {
    totals.bufferSubDataCalls += 1;
    totals.bufferSubDataBytes += byteLengthOfArgs(args);
  });
  wrap('texImage2D', () => { totals.texImage2DCalls += 1; });
  wrap('texSubImage2D', () => { totals.texSubImage2DCalls += 1; });
  for (const name of ['uniform1f', 'uniform2f', 'uniform4f', 'uniform1i']) {
    wrap(name, () => { totals.uniformCalls += 1; });
  }
  wrap('pixelStorei', () => { totals.pixelStoreiCalls += 1; });
  wrap('clear', () => { totals.clearCalls += 1; });
  wrap('readPixels', () => { totals.readPixelsCalls += 1; });
  wrap('finish', () => { totals.finishCalls += 1; });

  return {
    totals,
    snapshot: () => ({ ...totals }),
    deltaSince(before) {
      const out = {};
      for (const key of Object.keys(totals)) out[key] = totals[key] - before[key];
      return out;
    },
  };
}

// Group visible instances into consecutive draw runs. Instances with different atlasPage or
// different segment/z NEVER share a draw run. Returns runs with packed-order indices and keys.
export function groupTextDrawRuns(instances, options = {}) {
  const order = [];
  const pages = new Uint16Array(instances.length);
  const segments = new Uint16Array(instances.length);
  for (let i = 0; i < instances.length; i += 1) {
    const inst = instances[i];
    if (inst.visible === false || inst.visible === 0) continue;
    pages[i] = inst.atlasPage || 0;
    segments[i] = inst.segment !== undefined ? inst.segment : (inst.z || 0);
    order.push(i);
  }
  return buildTextDrawRuns(order, pages, segments, options);
}

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`shader compile failed: ${log}`);
  }
  return shader;
}

function createProgram(gl, vsSource, fsSource) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSource);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource);
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`program link failed: ${log}`);
  }
  return program;
}

export class TextBatchRenderer {
  constructor(options) {
    const canvas = options.canvas;
    this.canvas = canvas;
    this.atlas = options.atlas;
    this.gl = options.gl || canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: options.antialias !== false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
    });
    if (!this.gl) throw new Error('WebGL2 context unavailable');
    const gl = this.gl;

    this.counters = instrumentWebGl(gl);
    this.maxVertexAttribs = gl.getParameter(gl.MAX_VERTEX_ATTRIBS);
    if (this.maxVertexAttribs < TOTAL_VERTEX_ATTRIBS) {
      throw new Error(`MAX_VERTEX_ATTRIBS ${this.maxVertexAttribs} < ${TOTAL_VERTEX_ATTRIBS}`);
    }

    this.program = createProgram(gl, TEXT_VERTEX_SHADER, TEXT_FRAGMENT_SHADER);
    this.uniforms = {
      u_canvas: gl.getUniformLocation(this.program, 'u_canvas'),
      u_tex: gl.getUniformLocation(this.program, 'u_tex'),
      u_texSize: gl.getUniformLocation(this.program, 'u_texSize'),
    };

    this.poolCapacity = options.poolCapacity || 16384;
    this.pool = new TextInstancePool({ capacity: this.poolCapacity });
    this.packedF32 = new Float32Array(this.poolCapacity * T_FLOATS);
    this.gpuShadowF32 = new Float32Array(this.poolCapacity * T_FLOATS);
    this.packedDirtyPoolMarks = new Uint8Array(this.poolCapacity);
    this.slotToPack = new Int32Array(this.poolCapacity).fill(-1);
    this.packToSlot = new Int32Array(this.poolCapacity).fill(-1);
    this.order = [];
    this.runs = [];
    this.gpuInitialized = false;

    this.vao = gl.createVertexArray();
    this.quadBuffer = gl.createBuffer();
    this.instanceBuffer = gl.createBuffer();

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.poolCapacity * T_STRIDE, gl.DYNAMIC_DRAW);
    for (const attr of TEXT_ATTRIBUTES) {
      gl.enableVertexAttribArray(attr.location);
      gl.vertexAttribPointer(attr.location, 4, gl.FLOAT, false, T_STRIDE, attr.byteOffset);
      gl.vertexAttribDivisor(attr.location, 1);
    }
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    this.pageTextures = new Map();
    this.slots = new Map();
    this._nextTextSlotId = 1;
    this._lastBoundPage = -1;

    this.cssWidth = options.cssWidth || canvas.clientWidth || canvas.width;
    this.cssHeight = options.cssHeight || canvas.clientHeight || canvas.height;
    this.dpr = options.dpr || (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
    this.resize(this.cssWidth, this.cssHeight, this.dpr);

    this.clearColor = options.clearColor || [0.055, 0.067, 0.11, 1];
    this.stats = {
      framesRendered: 0,
      lastDraws: 0,
      lastBufferSubDataCalls: 0,
      lastBufferSubDataBytes: 0,
      lastTexSubImage2D: 0,
      lastTexImage2D: 0,
    };

    this.syncAtlasPages();
  }

  resize(cssWidth, cssHeight, dpr = this.dpr) {
    this.cssWidth = cssWidth;
    this.cssHeight = cssHeight;
    this.dpr = dpr;
    const pixelW = Math.max(1, Math.round(cssWidth * dpr));
    const pixelH = Math.max(1, Math.round(cssHeight * dpr));
    if (this.canvas.width !== pixelW || this.canvas.height !== pixelH) {
      this.canvas.width = pixelW;
      this.canvas.height = pixelH;
    }
    if (this.canvas.style) {
      this.canvas.style.width = `${cssWidth}px`;
      this.canvas.style.height = `${cssHeight}px`;
    }
    this.gl.viewport(0, 0, pixelW, pixelH);
  }

  syncAtlasPages() {
    const gl = this.gl;
    const before = this.counters.snapshot();
    for (const page of this.atlas.pages) {
      let entry = this.pageTextures.get(page.index);
      gl.activeTexture(gl.TEXTURE0);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      if (!entry) {
        const texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, page.canvas);
        entry = { texture, width: page.canvas.width, height: page.canvas.height };
        this.pageTextures.set(page.index, entry);
        this.atlas.clearPageDirtyRects(page.index);
        continue;
      }
      gl.bindTexture(gl.TEXTURE_2D, entry.texture);
      const rects = this.atlas.getPageDirtyRects(page.index);
      for (const rect of rects) {
        const w = rect[2] - rect[0];
        const h = rect[3] - rect[1];
        if (w <= 0 || h <= 0) continue;
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, rect[0]);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, rect[1]);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, rect[0], rect[1], w, h, gl.RGBA, gl.UNSIGNED_BYTE, page.canvas);
      }
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
      if (rects.length > 0 || page.uploadedVersion !== page.version) {
        this.atlas.clearPageDirtyRects(page.index);
      }
    }
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return this.counters.deltaSince(before);
  }

  ensureAtlasPageTexture(pageIndex) {
    const entry = this.pageTextures.get(pageIndex);
    if (entry) return entry;
    const page = this.atlas.pages[pageIndex];
    if (!page) throw new Error(`atlas page ${pageIndex} does not exist`);
    this.syncAtlasPages();
    return this.pageTextures.get(pageIndex);
  }

  createTextSlot(desc = {}, options = {}) {
    const capacity = options.instanceCapacity || desc.instanceCapacity || 96;
    const handle = this.pool.allocateSlotRange(capacity);
    const id = desc.id || `text-slot-${this._nextTextSlotId++}`;
    const spec = {
      fontPx: desc.fontPx || 16,
      fontWeight: desc.fontWeight || 400,
      fontFamily: desc.fontFamily || this.atlas.fontFamily,
      lineHeight: desc.lineHeight || (desc.fontPx || 16) * 1.2,
      letterSpacing: desc.letterSpacing || 0,
    };
    if (desc.text) this.atlas.ensureGlyphs(desc.text, spec);
    const entry = { handle, id, capacity, desc: { ...desc, id }, lastPack: null };
    this.slots.set(handle, entry);
    this.packTextSlot(handle);
    return handle;
  }

  updateTextSlot(handle, partial) {
    const entry = this.slots.get(handle);
    if (!entry) throw new RangeError(`unknown text slot handle ${handle}`);
    Object.assign(entry.desc, partial);
    return this.packTextSlot(handle);
  }

  packTextSlot(handle) {
    const entry = this.slots.get(handle);
    if (!entry) throw new RangeError(`unknown text slot handle ${handle}`);
    const spec = entry.desc;
    const fmKey = `${spec.fontPx || 16}|${spec.fontWeight || 400}|${spec.fontFamily || this.atlas.fontFamily}|${spec.lineHeight || 0}|${spec.letterSpacing || 0}`;
    if (entry.fontMetricsKey !== fmKey || !entry.fontMetrics) {
      entry.fontMetrics = this.atlas.getFontMetrics({
        fontPx: spec.fontPx || 16,
        fontWeight: spec.fontWeight || 400,
        fontFamily: spec.fontFamily || this.atlas.fontFamily,
        lineHeight: spec.lineHeight || (spec.fontPx || 16) * 1.2,
        letterSpacing: spec.letterSpacing || 0,
      });
      entry.fontMetricsKey = fmKey;
    }
    const pageSize = this.atlas.pageSize;
    const result = this.pool.packSlot(handle, spec, this.atlas.glyphLookup, {
      fontMetrics: entry.fontMetrics,
      atlasWidth: pageSize,
      atlasHeight: pageSize,
    });
    entry.lastPack = result;
    return result;
  }

  ensureTextSlotGlyphs(handle, text) {
    const entry = this.slots.get(handle);
    if (!entry) throw new RangeError(`unknown text slot handle ${handle}`);
    return this.atlas.ensureGlyphs(text, entry.desc);
  }

  _rebuildOrderAndRuns() {
    const pool = this.pool;
    this.order = [];
    for (let i = 0; i < pool._bumpCursor; i += 1) {
      if (pool.visibleU8[i] === 1) this.order.push(i);
    }
    this.runs = pool.buildFixedRuns({ clipSetId: 0, blendState: 2 });
    return false;
  }

  _flushDirtyInstances() {
    const poolDirty = this.pool.consumeDirtyRanges();
    const gl = this.gl;
    if (!this.gpuInitialized) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
      const bumpCursor = this.pool._bumpCursor;
      const activeBytes = bumpCursor * T_STRIDE;
      if (activeBytes > 0) {
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.pool.slotF32.subarray(0, bumpCursor * T_FLOATS));
      }
      this.gpuInitialized = true;
      return activeBytes > 0 ? [{ byteOffset: 0, byteLength: activeBytes }] : [];
    }
    if (poolDirty.length === 0) return [];
    const merged = mergeByteRanges(poolDirty).map(([byteOffset, end]) => ({
      byteOffset,
      byteLength: end - byteOffset,
    }));
    for (const range of merged) {
      const f0 = range.byteOffset / 4;
      const f1 = f0 + range.byteLength / 4;
      gl.bufferSubData(gl.ARRAY_BUFFER, range.byteOffset, this.pool.slotF32.subarray(f0, f1));
    }
    return merged;
  }

  render(options = {}) {
    const gl = this.gl;
    const frameBefore = this.counters.snapshot();
    const uploadDelta = this.syncAtlasPages();
    const orderChanged = this._rebuildOrderAndRuns();

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);

    const uploadedRanges = this._flushDirtyInstances();

    gl.enable(gl.BLEND);
    // Premultiplied alpha over: matches UNPACK_PREMULTIPLY_ALPHA_WEBGL=true upload and premultiplied shader output.
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const cc = options.transparentClear ? [0, 0, 0, 0] : this.clearColor;
    gl.clearColor(cc[0], cc[1], cc[2], cc[3]);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(this.program);
    gl.uniform2f(this.uniforms.u_canvas, this.cssWidth, this.cssHeight);
    gl.uniform1i(this.uniforms.u_tex, 0);
    gl.activeTexture(gl.TEXTURE0);

    let lastProgramPage = -1;
    let visibleRunCount = 0;
    for (const run of this.runs) {
      if (run.count <= 0) continue;
      const texEntry = this.ensureAtlasPageTexture(run.atlasPage);
      if (lastProgramPage !== run.atlasPage) {
        gl.bindTexture(gl.TEXTURE_2D, texEntry.texture);
        gl.uniform2f(this.uniforms.u_texSize, texEntry.width, texEntry.height);
        lastProgramPage = run.atlasPage;
      }
      const baseByte = run.firstInstance * T_STRIDE;
      for (let a = 0; a < TEXT_ATTRIBUTES.length; a += 1) {
        const attr = TEXT_ATTRIBUTES[a];
        gl.vertexAttribPointer(attr.location, 4, gl.FLOAT, false, T_STRIDE, baseByte + attr.byteOffset);
      }
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, run.count);
      visibleRunCount += 1;
    }

    gl.bindVertexArray(null);
    this.stats.framesRendered += 1;
    const delta = this.counters.deltaSince(frameBefore);
    this.stats.lastDraws = delta.drawCallsTotal;
    this.stats.lastBufferSubDataCalls = delta.bufferSubDataCalls;
    this.stats.lastBufferSubDataBytes = delta.bufferSubDataBytes;
    this.stats.lastTexSubImage2D = delta.texSubImage2DCalls;
    this.stats.lastTexImage2D = delta.texImage2DCalls;

    return {
      drawCalls: delta.drawCallsTotal,
      drawArraysInstanced: delta.drawArraysInstanced,
      instancesDrawn: delta.instancesDrawn,
      runs: this.runs.map((r) => ({
        atlasPage: r.atlasPage,
        segment: r.segment,
        firstInstance: r.firstInstance,
        count: r.count,
        w0: r.key.w0,
        w1: r.key.w1,
        w2: r.key.w2,
      })),
      orderChanged,
      uploadedRanges,
      glDelta: delta,
      atlasUploadDelta: uploadDelta,
      totals: this.counters.snapshot(),
    };
  }

  snapshotCounters() {
    return {
      ...this.counters.snapshot(),
      poolStats: { ...this.pool.stats },
      orderLength: this.order.length,
      runCount: this.runs.length,
      runs: this.runs.map((r) => ({ atlasPage: r.atlasPage, segment: r.segment, count: r.count, firstInstance: r.firstInstance })),
    };
  }

  dispose() {
    const gl = this.gl;
    for (const entry of this.pageTextures.values()) gl.deleteTexture(entry.texture);
    this.pageTextures.clear();
    gl.deleteBuffer(this.quadBuffer);
    gl.deleteBuffer(this.instanceBuffer);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.program);
  }
}
