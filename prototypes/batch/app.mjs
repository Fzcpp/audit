// WebGL2 batch-A prototype runtime for the audit report (audit/docs/03 §2-§3, §5).
// Owns the fixed instance slot pool, order-IB run builder, RGBA32F parameter table,
// numeric clipSetId stencil manager and self-instrumented GL call counters.

import {
  V_STRIDE,
  V_FLOATS,
  V_ATTRS,
  MAX_VEC4_ATTRIBUTES,
  TOTAL_DECLARED_ATTRIBUTES,
  makeBatchKey,
  buildRuns,
  packFillInstance,
} from './instance-layout.mjs';
import { ClipInterner } from './clip-intern.mjs';
import { ParamTableBuilder, PARAM_TEXELS_PER_ROW, PARAM_ROW_FLOATS, PARAM_ROW_KIND } from './param-table.mjs';
import { VERTEX_SHADER, FRAGMENT_SHADER } from './shader-source.mjs';
import {
  buildSceneModel,
  buildSlotInstance,
  computeOrderSlots,
  SCENE_WIDTH,
  SCENE_HEIGHT,
  SCENE_BACKGROUND,
  SCENE_BACKGROUND_BYTES,
  BASE_STATE,
  UPDATED_STATE,
  stateForName,
  statesEqual,
} from './scene-spec.mjs';
import { InstancePool } from './instance-pool.mjs';

const round6 = (value) => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 1e6) / 1e6 : value);
const DRAW_NAMES = Object.freeze(['drawArrays', 'drawArraysInstanced', 'drawElements', 'drawElementsInstanced']);
const UNIFORM_NAMES = Object.freeze([
  'uniform1f', 'uniform2f', 'uniform3f', 'uniform4f',
  'uniform1i', 'uniform2i', 'uniform3i', 'uniform4i',
  'uniform1fv', 'uniform2fv', 'uniform3fv', 'uniform4fv',
  'uniform1iv', 'uniform2iv', 'uniform3iv', 'uniform4iv',
  'uniform1ui', 'uniform2ui', 'uniform3ui', 'uniform4ui',
  'uniformMatrix2fv', 'uniformMatrix3fv', 'uniformMatrix4fv',
]);

function emptyDrawRecord() {
  return { drawArrays: 0, drawArraysInstanced: 0, drawElements: 0, drawElementsInstanced: 0 };
}

function freshCounters(reason) {
  return {
    reason: reason || null,
    draws: emptyDrawRecord(),
    drawsUi: emptyDrawRecord(),
    drawsOther: emptyDrawRecord(),
    drawCallsTotal: 0,
    drawCallsUi: 0,
    drawCallsOther: 0,
    dataDrawCalls: 0,
    instancesDrawn: 0,
    instanceDrawCalls: 0,
    useProgram: 0,
    programSwitches: 0,
    bindFramebuffer: 0,
    bindVertexArray: 0,
    bindBuffer: 0,
    bindTexture: 0,
    uniformCalls: 0,
    clearCalls: 0,
    clearBits: { color: 0, stencil: 0 },
    bufferSubData: { calls: 0, bytes: 0, ranges: [] },
    bufferData: { calls: 0, bytes: 0 },
    texImage2D: 0,
    texSubImage2D: 0,
    readPixels: 0,
    finish: 0,
    attribPointerCalls: 0,
    vertexAttribDivisorCalls: 0,
    clipTemplateDraws: 0,
    clipSetSwitches: 0,
    clipSetCacheHits: 0,
    stencilEpoch: 0,
    frameMs: null,
    uploads: [],
    runs: [],
    order: [],
  };
}

function sourceByteLength(srcData, srcOffset = 0, length) {
  if (typeof srcData === 'number') return srcData;
  if (typeof ArrayBuffer !== 'undefined' && srcData instanceof ArrayBuffer) {
    return length === undefined ? srcData.byteLength - srcOffset : length;
  }
  const elementBytes = srcData.BYTES_PER_ELEMENT || 1;
  const total = srcData.length !== undefined ? srcData.length : Math.floor(srcData.byteLength / elementBytes);
  const count = length === undefined ? total - srcOffset : length;
  return count * elementBytes;
}

// Instrument the real WebGL2 context in place (own properties, prototype chain untouched).
// Scope tags follow 06 §5: default 'audit-ui'; other scopes are bucketed separately.
function instrumentGl(gl) {
  let active = null;
  let scope = 'audit-ui';
  let lastProgram = null;

  const wrap = (name, handler) => {
    if (typeof gl[name] !== 'function') return;
    const original = gl[name].bind(gl);
    const wrapped = function (...args) {
      handler(original, args);
      return original(...args);
    };
    Object.defineProperty(gl, name, { configurable: true, writable: true, value: wrapped });
  };

  for (const name of DRAW_NAMES) {
    wrap(name, (original, args) => {
      if (!active) return;
      const bucket = scope === 'audit-ui' ? active.drawsUi : active.drawsOther;
      active.draws[name] += 1;
      bucket[name] += 1;
      active.drawCallsTotal += 1;
      if (scope === 'audit-ui') active.drawCallsUi += 1;
      else active.drawCallsOther += 1;
      if (name === 'drawArraysInstanced') {
        active.instanceDrawCalls += 1;
        active.instancesDrawn += args[3] || 0;
      } else if (name === 'drawElementsInstanced') {
        active.instanceDrawCalls += 1;
        active.instancesDrawn += args[4] || 0;
      }
    });
  }

  wrap('useProgram', (original, args) => {
    if (!active) return;
    active.useProgram += 1;
    if (args[0] !== lastProgram) {
      active.programSwitches += 1;
      lastProgram = args[0];
    }
  });
  wrap('bindFramebuffer', () => { if (active) active.bindFramebuffer += 1; });
  wrap('bindVertexArray', () => { if (active) active.bindVertexArray += 1; });
  wrap('bindBuffer', () => { if (active) active.bindBuffer += 1; });
  wrap('bindTexture', () => { if (active) active.bindTexture += 1; });
  for (const name of UNIFORM_NAMES) wrap(name, () => { if (active) active.uniformCalls += 1; });
  wrap('clear', (original, args) => {
    if (!active) return;
    active.clearCalls += 1;
    if (args[0] & gl.COLOR_BUFFER_BIT) active.clearBits.color += 1;
    if (args[0] & gl.STENCIL_BUFFER_BIT) active.clearBits.stencil += 1;
  });
  wrap('bufferData', (original, args) => {
    if (!active) return;
    active.bufferData.calls += 1;
    active.bufferData.bytes += sourceByteLength(args[1], 0);
  });
  wrap('bufferSubData', (original, args) => {
    if (!active) return;
    const byteLength = sourceByteLength(args[2], args[3] || 0, args[4]);
    active.bufferSubData.calls += 1;
    active.bufferSubData.bytes += byteLength;
    active.bufferSubData.ranges.push({ byteOffset: args[1], byteLength });
  });
  wrap('texImage2D', () => { if (active) active.texImage2D += 1; });
  wrap('texSubImage2D', () => { if (active) active.texSubImage2D += 1; });
  wrap('readPixels', () => { if (active) active.readPixels += 1; });
  wrap('finish', () => { if (active) active.finish += 1; });
  wrap('vertexAttribPointer', () => { if (active) active.attribPointerCalls += 1; });
  wrap('vertexAttribDivisor', () => { if (active) active.vertexAttribDivisorCalls += 1; });

  return {
    fresh: freshCounters,
    setActive(counters) { active = counters; },
    active() { return active; },
    setScope(next) { scope = next; },
    getScope() { return scope; },
    resetProgramTracker() { lastProgram = null; },
  };
}

function makeSummary(frame) {
  if (!frame) return null;
  return {
    reason: frame.reason,
    frameMs: round6(frame.frameMs),
    drawCalls: { ...frame.draws },
    drawCallsTotal: frame.drawCallsTotal,
    drawCallsUi: frame.drawCallsUi,
    drawCallsOther: frame.drawCallsOther,
    dataDrawCalls: frame.dataDrawCalls,
    instancesDrawn: frame.instancesDrawn,
    instanceDrawCalls: frame.instanceDrawCalls,
    useProgram: frame.useProgram,
    programSwitches: frame.programSwitches,
    bindFramebuffer: frame.bindFramebuffer,
    bindVertexArray: frame.bindVertexArray,
    bindBuffer: frame.bindBuffer,
    bindTexture: frame.bindTexture,
    uniformCalls: frame.uniformCalls,
    clearCalls: frame.clearCalls,
    clearBits: { ...frame.clearBits },
    bufferSubData: {
      calls: frame.bufferSubData.calls,
      bytes: frame.bufferSubData.bytes,
      ranges: frame.bufferSubData.ranges.map((range) => ({ byteOffset: range.byteOffset, byteLength: range.byteLength })),
    },
    bufferData: { ...frame.bufferData },
    texImage2D: frame.texImage2D,
    texSubImage2D: frame.texSubImage2D,
    readPixels: frame.readPixels,
    finish: frame.finish,
    attribPointerCalls: frame.attribPointerCalls,
    vertexAttribDivisorCalls: frame.vertexAttribDivisorCalls,
    clipTemplateDraws: frame.clipTemplateDraws,
    clipSetSwitches: frame.clipSetSwitches,
    clipSetCacheHits: frame.clipSetCacheHits,
    uploads: (frame.uploads || []).map((range) => ({ byteOffset: range.byteOffset, byteLength: range.byteLength })),
    runs: (frame.runs || []).map((run) => ({
      key: run.key.slice(),
      firstInstance: run.firstInstance,
      count: run.count,
      clipSetId: run.clipSetId,
      slots: run.slots.slice(),
    })),
  };
}

async function main() {
  const canvas = document.getElementById('gl');
  if (!canvas) throw new Error('missing canvas#gl');
  const cssWidth = SCENE_WIDTH;
  const cssHeight = SCENE_HEIGHT;
  const dpr = window.devicePixelRatio || 1;
  const expectedBackingWidth = Math.round(cssWidth * dpr);
  const expectedBackingHeight = Math.round(cssHeight * dpr);
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;
  canvas.width = expectedBackingWidth;
  canvas.height = expectedBackingHeight;

  const contextAttributesRequested = Object.freeze({
    alpha: false,
    antialias: true,
    depth: false,
    stencil: true,
    premultipliedAlpha: false,
    preserveDrawingBuffer: true,
  });
  const gl = canvas.getContext('webgl2', contextAttributesRequested);
  if (!gl) throw new Error('WebGL2 context unavailable');

  const counters = instrumentGl(gl);
  const initCounters = counters.fresh('init');
  counters.setActive(initCounters);

  // --- shaders & program ---
  const compile = (type, source, label) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(`${label} shader compile failed: ${log}`);
    }
    return shader;
  };
  const vertexShader = compile(gl.VERTEX_SHADER, VERTEX_SHADER, 'vertex');
  const fragmentShader = compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER, 'fragment');
  const program = gl.createProgram();
  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.linkProgram(program);
  const linkLog = gl.getProgramInfoLog(program) || '';
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`program link failed: ${linkLog}`);
  }
  const activeAttributeCount = gl.getProgramParameter(program, gl.ACTIVE_ATTRIBUTES);
  const activeAttributes = [];
  for (let i = 0; i < activeAttributeCount; i += 1) {
    const info = gl.getActiveAttrib(program, i);
    if (!info) continue;
    activeAttributes.push({
      name: info.name,
      size: info.size,
      type: info.type,
      location: gl.getAttribLocation(program, info.name),
    });
  }
  activeAttributes.sort((a, b) => a.location - b.location);
  const activeUniformCount = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
  const activeUniforms = [];
  for (let i = 0; i < activeUniformCount; i += 1) {
    const info = gl.getActiveUniform(program, i);
    if (!info) continue;
    activeUniforms.push({ name: info.name, size: info.size, type: info.type });
  }

  const maxVertexAttribs = gl.getParameter(gl.MAX_VERTEX_ATTRIBS);
  if (maxVertexAttribs < TOTAL_DECLARED_ATTRIBUTES) {
    throw new Error(`MAX_VERTEX_ATTRIBS=${maxVertexAttribs} < ${TOTAL_DECLARED_ATTRIBUTES} required by batch A`);
  }

  // --- scene model, clip interning, parameter rows ---
  const currentState = stateForName(new URLSearchParams(window.location.search).get('state'));
  const model = buildSceneModel();

  const interner = new ClipInterner();
  const clipIds = { none: 0, outer: 0, inner: 0 };
  for (const clipKey of ['outer', 'inner']) {
    const chain = model.clipChains[clipKey].map((name) => model.clipShapes[name]);
    clipIds[clipKey] = interner.internChain(chain);
  }
  const templateShapes = interner.getTemplateShapes();

  const paramBuilder = new ParamTableBuilder();
  const gradientRows = model.gradients.map((gradient) => ({
    name: gradient.name,
    row: paramBuilder.addGradient(gradient.spec),
    box: gradient.box.slice(),
    len: gradient.spec.len,
    stopCount: gradient.spec.stops.length,
    stops: gradient.spec.stops.map((stop) => ({ pos: round6(stop.pos), color: stop.color.map(round6) })),
  }));
  const paramTable = paramBuilder.build();

  // --- fixed slots + order IB + packed instance buffer ---
  const slotBatchKeys = model.slots.map((slot) => makeBatchKey({ clipSetId: clipIds[slot.clip] }));
  const slotClipIds = model.slots.map((slot) => clipIds[slot.clip]);
  const pool = new InstancePool(model.slots.length);
  for (let i = 0; i < model.slots.length; i += 1) {
    pool.addSlot(buildSlotInstance(model.slots[i], currentState));
  }
  const orderSlots = computeOrderSlots(model.slots);
  pool.setOrder(orderSlots);
  const initialUploadRanges = pool.flush();

  const templateInstances = templateShapes.map((shape) => packFillInstance({
    rect: Array.from(shape.rect),
    radii: Array.from(shape.radii),
    color: [1, 1, 1, 1],
  }));
  const totalInstances = model.slots.length + templateShapes.length;
  const gpuInitial = new Float32Array(totalInstances * V_FLOATS);
  gpuInitial.set(pool.packedF32.subarray(0, orderSlots.length * V_FLOATS), 0);
  for (let i = 0; i < templateInstances.length; i += 1) {
    gpuInitial.set(templateInstances[i], (model.slots.length + i) * V_FLOATS);
  }

  // --- GL resources ---
  const quadBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);

  const instanceBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, gpuInitial, gl.DYNAMIC_DRAW);

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.vertexAttribDivisor(0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
  for (const attr of V_ATTRS) {
    gl.enableVertexAttribArray(attr.location);
    gl.vertexAttribPointer(attr.location, 4, gl.FLOAT, false, V_STRIDE, attr.offset);
    gl.vertexAttribDivisor(attr.location, 1);
  }
  gl.bindVertexArray(null);

  const paramTexture = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, paramTexture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA32F,
    PARAM_TEXELS_PER_ROW,
    paramTable.height,
    0,
    gl.RGBA,
    gl.FLOAT,
    paramTable.data,
  );

  gl.useProgram(program);
  const uniformCanvas = gl.getUniformLocation(program, 'u_canvas');
  const uniformParamTex = gl.getUniformLocation(program, 'u_paramTex');
  const uniformPixelScale = gl.getUniformLocation(program, 'u_scale');
  gl.uniform2f(uniformCanvas, cssWidth, cssHeight);
  gl.uniform1i(uniformParamTex, 0);
  gl.uniform1f(uniformPixelScale, dpr);
  gl.stencilMask(0xff);

  const initSummary = makeSummary(initCounters);
  initSummary.initialUploadRanges = initialUploadRanges.map((range) => ({ byteOffset: range.byteOffset, byteLength: range.byteLength }));
  initSummary.gpuInitialBytes = gpuInitial.byteLength;
  initSummary.initialUploadMethod = 'bufferData(instanceBuffer, slots+templates)';
  const initGlError = gl.getError();

  // --- capabilities / gpu info ---
  const debugInfoExt = gl.getExtension('WEBGL_debug_renderer_info');
  const gpuInfo = {
    vendor: gl.getParameter(gl.VENDOR),
    renderer: gl.getParameter(gl.RENDERER),
    version: gl.getParameter(gl.VERSION),
    shadingLanguageVersion: gl.getParameter(gl.SHADING_LANGUAGE_VERSION),
    debugRendererInfoAvailable: Boolean(debugInfoExt),
    unmaskedVendor: debugInfoExt ? gl.getParameter(debugInfoExt.UNMASKED_VENDOR_WEBGL) : null,
    unmaskedRenderer: debugInfoExt ? gl.getParameter(debugInfoExt.UNMASKED_RENDERER_WEBGL) : null,
  };
  const contextAttributes = gl.getContextAttributes();

  // --- frame state ---
  const stateCache = {
    program: null,
    textureBound: true,
    clipStencilReady: false,
    lastClipSetId: -1,
    clipStencilEnabled: false,
  };
  let clipStencilEpoch = 0;
  const attribOffsets = new Int32Array(V_ATTRS.length).fill(-1);
  const stats = {
    frames: 0,
    firstFrame: null,
    lastFrame: null,
    lastByReason: {},
    lastUpdate: null,
    lastUpdateLoop: null,
    cumulative: {
      frames: 0,
      draws: emptyDrawRecord(),
      drawCallsTotal: 0,
      drawCallsUi: 0,
      drawCallsOther: 0,
      useProgram: 0,
      programSwitches: 0,
      bindFramebuffer: 0,
      bindVertexArray: 0,
      bindBuffer: 0,
      bindTexture: 0,
      uniformCalls: 0,
      clearCalls: 0,
      stencilClears: 0,
      bufferSubDataCalls: 0,
      bufferSubDataBytes: 0,
      bufferDataCalls: 0,
      bufferDataBytes: 0,
      texImage2D: 0,
      texSubImage2D: 0,
      readPixels: 0,
      finish: 0,
      attribPointerCalls: 0,
      vertexAttribDivisorCalls: 0,
      clipTemplateDraws: 0,
      clipSetSwitches: 0,
      clipSetCacheHits: 0,
      instancesDrawn: 0,
    },
  };

  function finalizeFrame(frame) {
    frame.drawCallsTotal = frame.draws.drawArrays + frame.draws.drawArraysInstanced + frame.draws.drawElements + frame.draws.drawElementsInstanced;
    frame.drawCallsUi = frame.drawsUi.drawArrays + frame.drawsUi.drawArraysInstanced + frame.drawsUi.drawElements + frame.drawsUi.drawElementsInstanced;
    frame.drawCallsOther = frame.drawsOther.drawArrays + frame.drawsOther.drawArraysInstanced + frame.drawsOther.drawElements + frame.drawsOther.drawElementsInstanced;
    frame.dataDrawCalls = frame.drawCallsTotal - frame.clipTemplateDraws;
  }

  function accumulate(frame) {
    const c = stats.cumulative;
    c.frames += 1;
    for (const name of DRAW_NAMES) c.draws[name] += frame.draws[name];
    c.drawCallsTotal += frame.drawCallsTotal;
    c.drawCallsUi += frame.drawCallsUi;
    c.drawCallsOther += frame.drawCallsOther;
    c.useProgram += frame.useProgram;
    c.programSwitches += frame.programSwitches;
    c.bindFramebuffer += frame.bindFramebuffer;
    c.bindVertexArray += frame.bindVertexArray;
    c.bindBuffer += frame.bindBuffer;
    c.bindTexture += frame.bindTexture;
    c.uniformCalls += frame.uniformCalls;
    c.clearCalls += frame.clearCalls;
    c.stencilClears += frame.clearBits.stencil;
    c.bufferSubDataCalls += frame.bufferSubData.calls;
    c.bufferSubDataBytes += frame.bufferSubData.bytes;
    c.bufferDataCalls += frame.bufferData.calls;
    c.bufferDataBytes += frame.bufferData.bytes;
    c.texImage2D += frame.texImage2D;
    c.texSubImage2D += frame.texSubImage2D;
    c.readPixels += frame.readPixels;
    c.finish += frame.finish;
    c.attribPointerCalls += frame.attribPointerCalls;
    c.vertexAttribDivisorCalls += frame.vertexAttribDivisorCalls;
    c.clipTemplateDraws += frame.clipTemplateDraws;
    c.clipSetSwitches += frame.clipSetSwitches;
    c.clipSetCacheHits += frame.clipSetCacheHits;
    c.instancesDrawn += frame.instancesDrawn;
  }

  function setInstanceOffset(instanceIndex) {
    for (let i = 0; i < V_ATTRS.length; i += 1) {
      const attr = V_ATTRS[i];
      const byteOffset = instanceIndex * V_STRIDE + attr.offset;
      if (attribOffsets[i] !== byteOffset) {
        gl.vertexAttribPointer(attr.location, 4, gl.FLOAT, false, V_STRIDE, byteOffset);
        attribOffsets[i] = byteOffset;
      }
    }
  }

  function bindProgramCached() {
    if (stateCache.program !== program) {
      gl.useProgram(program);
      stateCache.program = program;
    }
  }

  function bindParamTextureCached() {
    if (!stateCache.textureBound) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, paramTexture);
      stateCache.textureBound = true;
    }
  }

  function applyClipSet(clipSetId) {
    const frame = counters.active();
    if (clipSetId === 0) {
      if (stateCache.clipStencilEnabled) {
        gl.disable(gl.STENCIL_TEST);
        stateCache.clipStencilEnabled = false;
      }
      stateCache.clipStencilReady = false;
      stateCache.lastClipSetId = 0;
      return;
    }
    if (stateCache.clipStencilReady && stateCache.lastClipSetId === clipSetId && stateCache.clipStencilEnabled) {
      if (frame) frame.clipSetCacheHits += 1;
      return;
    }
    const chain = interner.getChain(clipSetId);
    if (!chain || chain.length === 0) throw new Error(`applyClipSet: unknown clipSetId ${clipSetId}`);
    gl.enable(gl.STENCIL_TEST);
    gl.clearStencil(0);
    gl.colorMask(false, false, false, false);
    gl.disable(gl.BLEND);
    gl.clear(gl.STENCIL_BUFFER_BIT);
    for (let i = 0; i < chain.length; i += 1) {
      gl.stencilFunc(gl.EQUAL, i, 0xff);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
      setInstanceOffset(model.slots.length + chain[i].templateIndex);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
      if (frame) frame.clipTemplateDraws += 1;
    }
    gl.colorMask(true, true, true, true);
    gl.enable(gl.BLEND);
    gl.stencilFunc(gl.EQUAL, chain.length, 0xff);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
    stateCache.clipStencilReady = true;
    stateCache.lastClipSetId = clipSetId;
    stateCache.clipStencilEnabled = true;
    if (frame) frame.clipSetSwitches += 1;
  }

  function submitFrame(reason) {
    const frame = counters.fresh(reason);
    counters.setActive(frame);
    const started = performance.now();
    stateCache.program = null; // frame boundary: pretend an external renderer touched GL state
    clipStencilEpoch += 1;
    stateCache.clipStencilReady = false;
    frame.stencilEpoch = clipStencilEpoch;

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.SCISSOR_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.blendEquation(gl.FUNC_ADD);
    gl.colorMask(true, true, true, true);
    gl.clearColor(SCENE_BACKGROUND[0], SCENE_BACKGROUND[1], SCENE_BACKGROUND[2], 1);
    gl.clearStencil(0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);

    // Per-frame order index array grouped by clipSetId -> batchKey; runs only merge adjacent keys.
    const order = computeOrderSlots(model.slots);
    pool.setOrder(order);
    const uploads = pool.flush();
    if (uploads.length > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
      const packedBytes = pool.packedBytesView();
      for (let i = 0; i < uploads.length; i += 1) {
        const range = uploads[i];
        gl.bufferSubData(gl.ARRAY_BUFFER, range.byteOffset, packedBytes, range.byteOffset, range.byteLength);
      }
    }
    const segments = buildRuns(order, (slot) => slotBatchKeys[slot]);
    bindProgramCached();
    bindParamTextureCached();
    gl.bindVertexArray(vao);
    const runs = [];
    for (const segment of segments) {
      if (segment.type !== 'run') continue;
      applyClipSet(segment.clipSetId);
      setInstanceOffset(segment.firstInstance);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, segment.count);
      runs.push({
        key: [segment.key.w0, segment.key.w1, segment.key.w2],
        firstInstance: segment.firstInstance,
        count: segment.count,
        clipSetId: segment.clipSetId,
        slots: segment.slots.slice(),
      });
    }
    gl.bindVertexArray(null);
    const ended = performance.now();
    frame.frameMs = ended - started;
    frame.uploads = uploads.map((range) => ({ byteOffset: range.byteOffset, byteLength: range.byteLength }));
    frame.runs = runs;
    frame.order = order.slice();
    finalizeFrame(frame);
    stats.frames += 1;
    stats.lastFrame = frame;
    stats.lastByReason[reason] = frame;
    if (reason === 'first') stats.firstFrame = frame;
    accumulate(frame);
    counters.setActive(null);
    return makeSummary(frame);
  }

  function applyStateToSlots(patch) {
    if (!patch || typeof patch !== 'object') throw new TypeError('applyUpdate: expected patch object');
    const affected = new Set();
    for (const key of Object.keys(patch)) {
      if (key === 'selectedCard') {
        if (!Number.isInteger(patch.selectedCard) || patch.selectedCard < 0 || patch.selectedCard > 2) {
          throw new RangeError(`selectedCard must be integer 0..2, got ${patch.selectedCard}`);
        }
      } else if (key === 'progress') {
        if (typeof patch.progress !== 'number' || !Number.isFinite(patch.progress) || patch.progress < 0 || patch.progress > 1) {
          throw new RangeError(`progress must be finite in [0, 1], got ${patch.progress}`);
        }
      } else {
        throw new RangeError(`applyUpdate: unknown state key ${key}`);
      }
      const indices = model.updateKeys[key];
      if (!indices) throw new RangeError(`applyUpdate: no slots mapped to ${key}`);
      for (const idx of indices) affected.add(idx);
    }
    for (const key of Object.keys(patch)) currentState[key] = patch[key];
    let changedSlots = 0;
    let changedBlocks = 0;
    const dirtyBySlot = [];
    const sorted = Array.from(affected).sort((a, b) => a - b);
    for (const slotIndex of sorted) {
      const slot = model.slots[slotIndex];
      const instance = buildSlotInstance(slot, currentState);
      const changed = pool.writeInstance(slotIndex, instance);
      if (changed > 0) {
        changedSlots += 1;
        changedBlocks += changed;
        dirtyBySlot.push({ slot: slotIndex, name: slot.name, changedBlocks: changed });
      }
    }
    return { changedSlots, changedBlocks, dirtyBySlot, state: { ...currentState } };
  }

  function applyUpdate(patch) {
    const change = applyStateToSlots(patch);
    const frame = submitFrame('update');
    frame.update = change;
    stats.lastUpdate = frame;
    return frame;
  }

  function measureUpdateLoop(iterations = 200) {
    if (!Number.isInteger(iterations) || iterations <= 0) throw new RangeError('measureUpdateLoop: iterations must be a positive integer');
    const startState = { ...currentState };
    const otherState = statesEqual(startState, BASE_STATE) ? { ...UPDATED_STATE } : { ...BASE_STATE };
    let totalMs = 0;
    let writeMs = 0;
    let submitMs = 0;
    let sumCalls = 0;
    let sumBytes = 0;
    let sumDraws = 0;
    let sumClipDraws = 0;
    let sumUseProgram = 0;
    let sumBlocks = 0;
    let minCalls = Infinity;
    let maxCalls = 0;
    let minBlocks = Infinity;
    let maxBlocks = 0;
    for (let i = 0; i < iterations; i += 1) {
      const target = i % 2 === 0 ? otherState : startState;
      const t0 = performance.now();
      const change = applyStateToSlots({ selectedCard: target.selectedCard, progress: target.progress });
      const t1 = performance.now();
      const frame = submitFrame('update-loop');
      const t2 = performance.now();
      totalMs += t2 - t0;
      writeMs += t1 - t0;
      submitMs += t2 - t1;
      sumCalls += frame.bufferSubData.calls;
      sumBytes += frame.bufferSubData.bytes;
      sumDraws += frame.drawCallsTotal;
      sumClipDraws += frame.clipTemplateDraws;
      sumUseProgram += frame.useProgram;
      sumBlocks += change.changedBlocks;
      minCalls = Math.min(minCalls, frame.bufferSubData.calls);
      maxCalls = Math.max(maxCalls, frame.bufferSubData.calls);
      minBlocks = Math.min(minBlocks, change.changedBlocks);
      maxBlocks = Math.max(maxBlocks, change.changedBlocks);
    }
    let restored = statesEqual(currentState, startState);
    if (!restored) {
      applyStateToSlots({ selectedCard: startState.selectedCard, progress: startState.progress });
      submitFrame('restore');
      restored = statesEqual(currentState, startState);
    }
    const result = {
      iterations,
      totalMs: round6(totalMs),
      avgUpdateMs: round6(totalMs / iterations),
      avgFieldWriteMs: round6(writeMs / iterations),
      avgSubmitMs: round6(submitMs / iterations),
      avgBufferSubDataCalls: round6(sumCalls / iterations),
      minBufferSubDataCalls: minCalls === Infinity ? 0 : minCalls,
      maxBufferSubDataCalls: maxCalls,
      avgBufferSubDataBytes: round6(sumBytes / iterations),
      avgChangedBlocks: round6(sumBlocks / iterations),
      minChangedBlocks: minBlocks === Infinity ? 0 : minBlocks,
      maxChangedBlocks: maxBlocks,
      avgDrawCalls: round6(sumDraws / iterations),
      avgClipTemplateDraws: round6(sumClipDraws / iterations),
      avgUseProgram: round6(sumUseProgram / iterations),
      stateRestored: restored,
      endState: { ...currentState },
    };
    stats.lastUpdateLoop = result;
    return result;
  }

  function getSnapshot() {
    const lastFrame = stats.lastFrame;
    const lastByReason = {};
    for (const reason of Object.keys(stats.lastByReason)) lastByReason[reason] = makeSummary(stats.lastByReason[reason]);
    return {
      ready: api.ready === true,
      version: 1,
      dpr,
      windowDevicePixelRatio: window.devicePixelRatio,
      viewportCss: { width: cssWidth, height: cssHeight },
      canvas: {
        width: canvas.width,
        height: canvas.height,
        cssWidth,
        cssHeight,
        dpr,
        windowDevicePixelRatio: window.devicePixelRatio,
        clientWidth: canvas.clientWidth,
        clientHeight: canvas.clientHeight,
        drawingBufferWidth: gl.drawingBufferWidth,
        drawingBufferHeight: gl.drawingBufferHeight,
        expectedBackingWidth,
        expectedBackingHeight,
        backingMatchesDpr: canvas.width === Math.round(cssWidth * window.devicePixelRatio)
          && canvas.height === Math.round(cssHeight * window.devicePixelRatio),
        contextAttributes,
        contextAttributesRequested,
        samples: gl.getParameter(gl.SAMPLES),
        stencilBits: gl.getParameter(gl.STENCIL_BITS),
        depthBits: gl.getParameter(gl.DEPTH_BITS),
        alphaBits: gl.getParameter(gl.ALPHA_BITS),
        maxVertexAttribs,
        maxVaryingVectors: gl.getParameter(gl.MAX_VARYING_VECTORS),
        maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
      },
      gpu: gpuInfo,
      program: {
        linkLog,
        vertexSourceLines: VERTEX_SHADER.split('\n').length,
        fragmentSourceLines: FRAGMENT_SHADER.split('\n').length,
        declaredAttributes: {
          total: TOTAL_DECLARED_ATTRIBUTES,
          vertexPosition: 1,
          vec4Instance: MAX_VEC4_ATTRIBUTES,
          instanceStrideBytes: V_STRIDE,
          layout: [
            { name: 'a_pos', location: 0, size: 'vec2', divisor: 0, offset: 0 },
            ...V_ATTRS.map((attr) => ({ name: attr.name, location: attr.location, size: 'vec4', divisor: 1, offset: attr.offset })),
          ],
        },
        activeAttributeCount,
        activeAttributes,
        activeUniformCount,
        activeUniforms,
      },
      paramTable: {
        width: paramTable.width,
        height: paramTable.height,
        floatsPerRow: PARAM_ROW_FLOATS,
        texelsPerRow: PARAM_TEXELS_PER_ROW,
        rowCount: paramTable.rowCount,
        format: 'RGBA32F',
        rowKindGradient: PARAM_ROW_KIND.GRADIENT_LINEAR,
        gradients: gradientRows,
        initTexImage2DCount: initSummary.texImage2D,
        initTexSubImage2DCount: initSummary.texSubImage2D,
      },
      clip: {
        clipIdsByKey: { ...clipIds },
        shapeCount: interner.shapeCount,
        clipSetCount: interner.clipSetCount,
        interned: interner.snapshot(),
        lastFrame: lastFrame ? {
          clipTemplateDraws: lastFrame.clipTemplateDraws,
          clipSetSwitches: lastFrame.clipSetSwitches,
          clipSetCacheHits: lastFrame.clipSetCacheHits,
          stencilClears: lastFrame.clearBits.stencil,
        } : null,
        templateInstanceBaseIndex: model.slots.length,
        templateCount: templateShapes.length,
      },
      scene: {
        width: cssWidth,
        height: cssHeight,
        backgroundBytes: Array.from(SCENE_BACKGROUND_BYTES),
        slotCount: model.slots.length,
        templateCount: templateShapes.length,
        instanceBufferCapacity: totalInstances,
        slotNames: model.slots.map((slot) => slot.name),
        clipBySlot: model.slots.map((slot) => slot.clip),
        order: orderSlots.slice(),
        gradientNames: model.gradients.map((gradient) => gradient.name),
        updateKeys: {
          selectedCard: model.updateKeys.selectedCard.map((index) => model.slots[index].name),
          progress: model.updateKeys.progress.map((index) => model.slots[index].name),
        },
        states: { base: { ...BASE_STATE }, updated: { ...UPDATED_STATE }, current: { ...currentState } },
      },
      stats: {
        frames: stats.frames,
        init: { ...initSummary, glErrorAfterInit: initGlError },
        firstFrame: makeSummary(stats.firstFrame),
        lastFrame: makeSummary(stats.lastFrame),
        lastByReason,
        lastUpdate: stats.lastUpdate ? makeSummary(stats.lastUpdate) : null,
        lastUpdateLoop: stats.lastUpdateLoop ? { ...stats.lastUpdateLoop } : null,
        cumulative: { ...stats.cumulative, draws: { ...stats.cumulative.draws } },
        instancePool: { ...pool.stats },
      },
      state: { ...currentState },
    };
  }

  const api = {
    ready: false,
    version: 1,
    scene: { width: cssWidth, height: cssHeight },
    getState: () => ({ ...currentState }),
    getSnapshot,
    applyUpdate,
    measureUpdateLoop,
    resetToBase: () => applyUpdate({ ...BASE_STATE }),
    checkGlError: () => {
      const error = gl.getError();
      return { error, ok: error === gl.NO_ERROR };
    },
  };
  window.__auditBatchPrototype = api;

  submitFrame('first');
  api.ready = true;
  document.documentElement.dataset.prototypeReady = '1';
}

main().catch((error) => {
  window.__auditBatchPrototypeError = String(error && error.stack ? error.stack : error);
  document.documentElement.dataset.prototypeError = String(error && error.message ? error.message : error);
  throw error;
});
