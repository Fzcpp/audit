// WebGL2 renderer for M35 mountIR prototype.
// Single GPU pipeline per canvas (one program, one VAO shell, one static quad VBO, param + glyph
// textures), reusable across mountIR calls so cold-mount measurement excludes shader recompilation
// and context creation. M252: the target-capacity instance VBO + per-instance VAO attributes and
// the 32-row param table texture are NOT allocated at boot; ensureInstanceBuffer(capacity) and
// ensureParamTexture() are called inside the timed first mountIR. Every frame replays draw
// segments via drawArraysInstanced and uploads only dirty byte ranges via bufferSubData. Viewport
// clipping uses hardware scissor rectangles (no FBO passes).

import { V_STRIDE, V_FLOATS, V_ATTRS } from './batch/instance-layout.mjs';
import { PARAM_TEXELS_PER_ROW } from './batch/param-table.mjs';
import { VERTEX_SHADER, FRAGMENT_SHADER } from './shaders.mjs';
import { ATLAS_WIDTH, ATLAS_BASE_HEIGHT, atlasRectUniform } from './text-atlas.mjs';

const MAX_TEXTURE_SIZE_ENUM = 0x0d33;

const DRAW_NAMES = Object.freeze(['drawArrays', 'drawArraysInstanced', 'drawElements', 'drawElementsInstanced']);
const UNIFORM_NAMES = Object.freeze([
  'uniform1f', 'uniform2f', 'uniform3f', 'uniform4f',
  'uniform1i', 'uniform2i', 'uniform3i', 'uniform4i',
  'uniform1fv', 'uniform2fv', 'uniform3fv', 'uniform4fv',
  'uniform1iv', 'uniform2iv', 'uniform3iv', 'uniform4iv',
  'uniform1ui', 'uniform2ui', 'uniform3ui', 'uniform4ui',
  'uniformMatrix2fv', 'uniformMatrix3fv', 'uniformMatrix4fv',
]);

export function byteLengthOf(srcData, srcOffset = 0, length) {
  if (typeof srcData === 'number') return srcData;
  if (srcData === null || srcData === undefined) return 0;
  if (srcData instanceof ArrayBuffer) return (length === undefined ? srcData.byteLength : srcOffset + length) - srcOffset;
  if (srcData && typeof srcData.byteLength === 'number' && srcData.length === undefined) return srcData.byteLength;
  const elemBytes = srcData.BYTES_PER_ELEMENT || 1;
  if (length !== undefined) return length * elemBytes;
  const total = srcData.length !== undefined ? srcData.length : Math.floor(srcData.byteLength / elemBytes);
  return (total - srcOffset) * elemBytes;
}

export function installGlCounters(gl) {
  const totals = {
    drawArrays: 0,
    drawArraysInstanced: 0,
    drawElements: 0,
    drawElementsInstanced: 0,
    drawCallsTotal: 0,
    instancesDrawn: 0,
    useProgram: 0,
    programSwitches: 0,
    bindFramebuffer: 0,
    bindTexture: 0,
    bindVertexArray: 0,
    bufferSubDataCalls: 0,
    bufferSubDataBytes: 0,
    bufferDataCalls: 0,
    bufferDataBytes: 0,
    scissorCalls: 0,
    clearCalls: 0,
    texImage2DCalls: 0,
    texSubImage2DCalls: 0,
    readPixelsCalls: 0,
    finishCalls: 0,
    uniformCalls: 0,
  };
  let activeFrame = null;

  const wrap = (name, fn) => {
    const orig = gl[name];
    if (typeof orig !== 'function') return;
    Object.defineProperty(gl, name, {
      configurable: true,
      writable: true,
      value: function (...args) {
        fn(orig, args);
        return orig.apply(gl, args);
      },
    });
  };

  for (const name of DRAW_NAMES) {
    wrap(name, (orig, args) => {
      void orig;
      const instances = name === 'drawArraysInstanced' ? (args[3] || 0) : (name === 'drawElementsInstanced' ? (args[4] || 0) : 1);
      totals.drawCallsTotal += 1;
      totals[name] += 1;
      totals.instancesDrawn += instances;
      if (activeFrame) {
        activeFrame.drawCallsTotal += 1;
        activeFrame.draws[name] += 1;
        activeFrame.instancesDrawn += instances;
      }
    });
  }

  wrap('useProgram', (orig, args) => {
    void orig;
    totals.useProgram += 1;
    if (activeFrame) activeFrame.useProgram += 1;
    void args;
  });
  wrap('bindFramebuffer', () => {
    totals.bindFramebuffer += 1;
    if (activeFrame) activeFrame.bindFramebuffer += 1;
  });
  wrap('bindTexture', () => { totals.bindTexture += 1; });
  wrap('bindVertexArray', () => { totals.bindVertexArray += 1; });
  wrap('scissor', () => {
    totals.scissorCalls += 1;
    if (activeFrame) activeFrame.scissorCalls += 1;
  });
  wrap('clear', () => {
    totals.clearCalls += 1;
    if (activeFrame) activeFrame.clearCalls += 1;
  });
  wrap('bufferSubData', (orig, args) => {
    void orig;
    const bytes = byteLengthOf(args[2], args[3] || 0, args[4]);
    totals.bufferSubDataCalls += 1;
    totals.bufferSubDataBytes += bytes;
    if (activeFrame) {
      activeFrame.bufferSubDataCalls += 1;
      activeFrame.bufferSubDataBytes += bytes;
      activeFrame.bufferSubDataRanges.push({ byteOffset: args[1], byteLength: bytes });
    }
  });
  wrap('bufferData', (orig, args) => {
    void orig;
    const bytes = byteLengthOf(args[1], 0, undefined);
    totals.bufferDataCalls += 1;
    totals.bufferDataBytes += bytes;
    if (activeFrame) {
      activeFrame.bufferDataCalls += 1;
      activeFrame.bufferDataBytes += bytes;
    }
  });
  wrap('texImage2D', () => { totals.texImage2DCalls += 1; });
  wrap('texSubImage2D', () => { totals.texSubImage2DCalls += 1; });
  wrap('readPixels', () => {
    totals.readPixelsCalls += 1;
    if (activeFrame) activeFrame.readPixelsCalls += 1;
  });
  wrap('finish', () => {
    totals.finishCalls += 1;
    if (activeFrame) activeFrame.finishCalls += 1;
  });
  for (const name of UNIFORM_NAMES) {
    wrap(name, () => { totals.uniformCalls += 1; });
  }

  return {
    totals,
    setActive(frame) { activeFrame = frame; },
    getActive() { return activeFrame; },
  };
}

export function freshFrameRecord(reason) {
  return {
    reason: reason || 'frame',
    frameMs: 0,
    drawMs: 0,
    uploadMs: 0,
    gpuMs: null,
    drawCallsTotal: 0,
    draws: { drawArrays: 0, drawArraysInstanced: 0, drawElements: 0, drawElementsInstanced: 0 },
    instancesDrawn: 0,
    drawSegments: 0,
    useProgram: 0,
    programSwitches: 0,
    bindFramebuffer: 0,
    bufferSubDataCalls: 0,
    bufferSubDataBytes: 0,
    bufferSubDataRanges: [],
    bufferDataCalls: 0,
    bufferDataBytes: 0,
    scissorCalls: 0,
    clearCalls: 0,
    readPixelsCalls: 0,
    finishCalls: 0,
  };
}

function compileShader(gl, type, source, label) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`${label} compile failed: ${log}`);
  }
  return shader;
}

const round4 = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10000) / 10000 : v);

export function createMountRenderer({ canvas, cssWidth, cssHeight, drawPlanHost, glyphCanvas, dpr = 1 }) {
  const initialPlan = drawPlanHost.drawPlan;
  const PARAM_TEXTURE_ROWS = 32;
  const scaleDpr = dpr || 1;
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;
  canvas.width = Math.round(cssWidth * scaleDpr);
  canvas.height = Math.round(cssHeight * scaleDpr);

  const contextAttributes = {
    alpha: false,
    antialias: true,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: true,
  };
  const gl = canvas.getContext('webgl2', contextAttributes);
  if (!gl) throw new Error('WebGL2 context unavailable for mountIR prototype');

  const counters = installGlCounters(gl);
  const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER, 'vertex');
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER, 'fragment');
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`program link failed: ${gl.getProgramInfoLog(program)}`);
  }

  // Boot keeps only engine-static GL resources: VAO shell + static quad VBO. The target-capacity
  // GPU instance buffer and its VAO instance attributes are forbidden at boot (M252 §2.4.1) and
  // are allocated inside the timed first mountIR via ensureInstanceBuffer(capacity).
  const quadBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.vertexAttribDivisor(0, 0);
  gl.bindVertexArray(null);

  let instanceBuffer = null;
  let instanceBufferCapacity = 0;
  const attribOffsets = new Int32Array(V_ATTRS.length).fill(-1);
  function setInstanceOffset(instanceIndex) {
    gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
    for (let i = 0; i < V_ATTRS.length; i += 1) {
      const attr = V_ATTRS[i];
      const byteOffset = instanceIndex * V_STRIDE + attr.offset;
      if (attribOffsets[i] !== byteOffset) {
        gl.vertexAttribPointer(attr.location, 4, gl.FLOAT, false, V_STRIDE, byteOffset);
        attribOffsets[i] = byteOffset;
      }
    }
  }

  // Boot texture: 1x1 blank placeholder only. The 32-row param table texture is engine-sized
  // target-capacity storage and is allocated inside the timed first mountIR via ensureParamTexture().
  const paramTexture = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, paramTexture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array(4));

  const glyphTexture = gl.createTexture();
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, glyphTexture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  if (glyphCanvas) {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, glyphCanvas);
  } else {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
  }

  // M318-R1 / M333: WebGL2 guarantees MAX_TEXTURE_SIZE >= 2048; the 2-column
  // page packing fits the full 1024x1296 capacity inside that limit, and the
  // live limit is still clamped by mountir before building the atlas
  // (unknown/non-positive fake GL values => null, which keeps the unclamped plan).
  let maxTextureSize = null;
  try {
    const pname = typeof gl.MAX_TEXTURE_SIZE === 'number' ? gl.MAX_TEXTURE_SIZE : MAX_TEXTURE_SIZE_ENUM;
    if (typeof gl.getParameter === 'function') {
      const limit = gl.getParameter(pname);
      if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) maxTextureSize = limit;
    }
  } catch {
    maxTextureSize = null;
  }

  const uCanvas = gl.getUniformLocation(program, 'u_canvas');
  const uScale = gl.getUniformLocation(program, 'u_scale');
  const uParamTex = gl.getUniformLocation(program, 'u_paramTex');
  const uGlyphTex = gl.getUniformLocation(program, 'u_glyphTex');
  const uAtlasRect = gl.getUniformLocation(program, 'u_atlasRect');

  // M318-R1 / M333: u_atlasRect follows the actual atlas canvas dimensions
  // (dynamic width/height: 512x432 base-only up to 1024x1296 two-column
  // capacity). Called at boot with the initial glyph canvas (or the 512x432
  // base placeholder) and again on every full atlas upload.
  function setGlyphAtlasRect(width, height) {
    const rect = atlasRectUniform(width, height);
    gl.useProgram(program);
    gl.uniform4f(uAtlasRect, rect[0], rect[1], rect[2], rect[3]);
    state.glyphAtlasWidth = width;
    state.glyphAtlasHeight = height;
  }

  gl.useProgram(program);
  gl.uniform2f(uCanvas, cssWidth, cssHeight);
  gl.uniform1f(uScale, scaleDpr);
  gl.uniform1i(uParamTex, 0);
  gl.uniform1i(uGlyphTex, 1);
  const initialGlyphHeight = glyphCanvas && glyphCanvas.height > 0 ? glyphCanvas.height : ATLAS_BASE_HEIGHT;
  const initialAtlasRect = atlasRectUniform(ATLAS_WIDTH, initialGlyphHeight);
  gl.uniform4f(uAtlasRect, initialAtlasRect[0], initialAtlasRect[1], initialAtlasRect[2], initialAtlasRect[3]);

  const timerExt = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const pendingQueries = [];
  let lastGpuMs = null;

  function pollGpuQueries(block = false) {
    if (!timerExt || pendingQueries.length === 0) return lastGpuMs;
    if (block) gl.finish();
    while (pendingQueries.length > 0) {
      const q = pendingQueries[0];
      const available = gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE);
      if (!available && !block) break;
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT);
      const disjoint = gl.getParameter(timerExt.GPU_DISJOINT_EXT);
      gl.deleteQuery(q);
      pendingQueries.shift();
      if (!disjoint && typeof ns === 'number' && Number.isFinite(ns)) lastGpuMs = ns / 1e6;
      if (!block && pendingQueries.length === 0) break;
    }
    return lastGpuMs;
  }

  const debugExt = gl.getExtension('WEBGL_debug_renderer_info');
  const gpuInfo = {
    vendor: gl.getParameter(gl.VENDOR),
    renderer: gl.getParameter(gl.RENDERER),
    version: gl.getParameter(gl.VERSION),
    shadingLanguageVersion: gl.getParameter(gl.SHADING_LANGUAGE_VERSION),
    unmaskedRenderer: debugExt ? gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) : null,
    gpuTimerQuerySupported: Boolean(timerExt),
  };

  const state = {
    framesSubmitted: 0,
    lastFrame: null,
    firstFrame: null,
    frameHistory: [],
    backdropMode: 'none',
    segmentFboRebuilds: 0,
    segmentTextureRebuilds: 0,
    lastRafTimestamp: undefined,
    instanceBufferAllocated: false,
    instanceBufferCapacity: 0,
    instanceBufferBytes: 0,
    paramTextureAllocated: false,
    paramTextureRows: 0,
    paramTextureBytes: 0,
    paramTextureBootBlank: true,
    glyphAtlasWidth: ATLAS_WIDTH,
    glyphAtlasHeight: initialGlyphHeight,
    maxTextureSize,
  };

  // M252 §2.4.1: the target-capacity GPU instance buffer (createBuffer + bufferData(capacity) +
  // per-instance VAO attributes) is allocated inside the timed first mountIR, never at boot.
  function ensureInstanceBuffer(capacity) {
    const requested = Math.floor(Number(capacity));
    if (!Number.isFinite(requested) || requested <= 0) {
      throw new RangeError(`ensureInstanceBuffer: capacity must be a positive integer, got ${capacity}`);
    }
    if (!instanceBuffer) instanceBuffer = gl.createBuffer();
    if (requested > instanceBufferCapacity) {
      gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, requested * V_STRIDE, gl.DYNAMIC_DRAW);
      instanceBufferCapacity = requested;
      attribOffsets.fill(-1);
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
      for (const attr of V_ATTRS) {
        gl.enableVertexAttribArray(attr.location);
        gl.vertexAttribDivisor(attr.location, 1);
      }
      gl.bindVertexArray(null);
    }
    gl.bindVertexArray(vao);
    setInstanceOffset(0);
    gl.bindVertexArray(null);
    state.instanceBufferAllocated = true;
    state.instanceBufferCapacity = instanceBufferCapacity;
    state.instanceBufferBytes = instanceBufferCapacity * V_STRIDE;
    return { capacity: instanceBufferCapacity, bytes: state.instanceBufferBytes };
  }

  // 32-row param table texture (engine-sized) is allocated inside the timed first mountIR.
  function ensureParamTexture() {
    if (state.paramTextureAllocated) {
      return { rows: PARAM_TEXTURE_ROWS, bytes: state.paramTextureBytes };
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, paramTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    const paramData = new Float32Array(PARAM_TEXELS_PER_ROW * 4 * PARAM_TEXTURE_ROWS);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, PARAM_TEXELS_PER_ROW, PARAM_TEXTURE_ROWS, 0, gl.RGBA, gl.FLOAT, paramData);
    state.paramTextureAllocated = true;
    state.paramTextureRows = PARAM_TEXTURE_ROWS;
    state.paramTextureBytes = paramData.byteLength;
    state.paramTextureBootBlank = false;
    return { rows: PARAM_TEXTURE_ROWS, bytes: state.paramTextureBytes };
  }

  function summarizeFrame(rec) {
    return {
      reason: rec.reason,
      frameMs: round4(rec.frameMs),
      drawMs: round4(rec.drawMs),
      uploadMs: round4(rec.uploadMs),
      gpuMs: rec.gpuMs === null ? null : round4(rec.gpuMs),
      drawCallsTotal: rec.drawCallsTotal,
      draws: { ...rec.draws },
      instancesDrawn: rec.instancesDrawn,
      drawSegments: rec.drawSegments,
      useProgram: rec.useProgram,
      programSwitches: rec.programSwitches,
      bindFramebuffer: rec.bindFramebuffer,
      bufferSubDataCalls: rec.bufferSubDataCalls,
      bufferSubDataBytes: rec.bufferSubDataBytes,
      bufferSubDataRanges: rec.bufferSubDataRanges.slice(),
      scissorCalls: rec.scissorCalls,
      clearCalls: rec.clearCalls,
      readPixelsCalls: rec.readPixelsCalls,
      finishCalls: rec.finishCalls,
    };
  }

  function renderFrame(reason = 'frame', { syncGpu = false, rafTimestamp = null } = {}) {
    const frameStart = performance.now();
    const rafIntervalMs = rafTimestamp !== null && state.lastRafTimestamp !== undefined
      ? rafTimestamp - state.lastRafTimestamp
      : null;
    if (rafTimestamp !== null) state.lastRafTimestamp = rafTimestamp;

    const rec = freshFrameRecord(reason);
    counters.setActive(rec);

    const currentPlan = drawPlanHost.drawPlan || initialPlan;
    const uploadRanges = currentPlan.flushUploads();
    const uploadEnd = performance.now();
    rec.uploadMs = uploadEnd - frameStart;

    const drawStart = performance.now();
    let query = null;
    if (timerExt) {
      pollGpuQueries(false);
      query = gl.createQuery();
      gl.beginQuery(timerExt.TIME_ELAPSED_EXT, query);
    }

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.STENCIL_TEST);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.colorMask(true, true, true, true);
    gl.clearColor(0.05, 0.08, 0.15, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, paramTexture);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, glyphTexture);
    if (uploadRanges.length > 0) {
      if (!instanceBuffer) throw new Error('renderFrame: GPU instance buffer not allocated; call ensureInstanceBuffer(capacity) during mountIR');
      gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
      const bytes = new Uint8Array(currentPlan.pool.slotF32.buffer);
      for (let i = 0; i < uploadRanges.length; i += 1) {
        const r = uploadRanges[i];
        gl.bufferSubData(gl.ARRAY_BUFFER, r.byteOffset, bytes, r.byteOffset, r.byteLength);
      }
    }

    gl.bindVertexArray(vao);
    const segments = currentPlan.getDrawSegments();
    rec.drawSegments = segments.length;
    if (segments.length > 0 && !instanceBuffer) throw new Error('renderFrame: GPU instance buffer not allocated; call ensureInstanceBuffer(capacity) during mountIR');
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      if (seg.scissorRect) {
        gl.enable(gl.SCISSOR_TEST);
        const [sx, sy, sw, sh] = seg.scissorRect;
        gl.scissor(
          Math.round(sx * scaleDpr),
          Math.round((cssHeight - sy - sh) * scaleDpr),
          Math.round(sw * scaleDpr),
          Math.round(sh * scaleDpr),
        );
      } else {
        gl.disable(gl.SCISSOR_TEST);
      }
      setInstanceOffset(seg.firstInstance);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, seg.count);
    }
    gl.disable(gl.SCISSOR_TEST);
    gl.bindVertexArray(null);

    if (query) {
      gl.endQuery(timerExt.TIME_ELAPSED_EXT);
      pendingQueries.push(query);
    }
    if (syncGpu) {
      gl.finish();
      pollGpuQueries(true);
      rec.gpuMs = lastGpuMs;
    }

    rec.drawMs = performance.now() - drawStart;
    rec.frameMs = performance.now() - frameStart;
    counters.setActive(null);

    state.framesSubmitted += 1;
    const summary = summarizeFrame(rec);
    summary.rafIntervalMs = rafIntervalMs === null ? null : round4(rafIntervalMs);
    summary.rafTimestamp = rafTimestamp;
    state.lastFrame = summary;
    state.frameHistory.push(summary);
    if (state.frameHistory.length > 4000) state.frameHistory.shift();
    return summary;
  }

  function updateParamRows(paramRowsData) {
    if (!state.paramTextureAllocated) ensureParamTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, paramTexture);
    if (!paramRowsData || !paramRowsData.length) return;
    const maxRows = PARAM_TEXTURE_ROWS;
    const copyRows = Math.min(maxRows, Math.floor(paramRowsData.length / (PARAM_TEXELS_PER_ROW * 4)));
    const buf = new Float32Array(copyRows * PARAM_TEXELS_PER_ROW * 4);
    buf.set(paramRowsData.subarray(0, buf.length));
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, PARAM_TEXELS_PER_ROW, copyRows, gl.RGBA, gl.FLOAT, buf);
  }

  function resetFrameStats() {
    state.lastFrame = null;
    state.firstFrame = null;
    state.frameHistory.length = 0;
    state.lastRafTimestamp = undefined;
    counters.totals.drawCallsTotal = 0;
    counters.totals.bufferSubDataCalls = 0;
    counters.totals.bufferSubDataBytes = 0;
    counters.totals.useProgram = 0;
  }

  function setViewportAndUniforms(width, height, nextDpr) {
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    canvas.width = Math.round(width * nextDpr);
    canvas.height = Math.round(height * nextDpr);
    gl.useProgram(program);
    gl.uniform2f(uCanvas, width, height);
    gl.uniform1f(uScale, nextDpr);
  }

  void V_FLOATS;
  void initialPlan;
  return {
    gl,
    canvas,
    cssWidth,
    cssHeight,
    dpr: scaleDpr,
    contextAttributes,
    gpuInfo,
    state,
    renderFrame,
    summarizeFrame,
    pollGpuQueries,
    resetFrameStats,
    setViewportAndUniforms,
    setGlyphAtlasRect,
    maxTextureSize,
    updateParamRows,
    ensureInstanceBuffer,
    ensureParamTexture,
    getInstanceBufferState() {
      return {
        allocated: state.instanceBufferAllocated,
        capacity: state.instanceBufferCapacity,
        bytes: state.instanceBufferBytes,
      };
    },
  };
}
