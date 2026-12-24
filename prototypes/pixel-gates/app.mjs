// M47 independent WebGL2 pixel-gates prototype.
// Renders three arms on the same WebGL2 context and supports deterministic re-render:
//   oldPipeline     : real baseline typora src/gl/renderer.js createRectRenderer().setClip/.draw/.present
//   irOriginal      : M21 batch prototype verbatim (shader + packed template instances + device-px SDF)
//   irAlignedTemplate : ADR-009 alignment with baseline setClip->fill (insideRounded + if (a<=0) discard
//                       + snapFillRect/snapFrame CSS-px box) and baseline CSS-px data SDF coordinates.
// Baseline renderer module is loaded via HTTP route `/__typora_src__/gl/renderer.js` (read-only).

import {
  V_STRIDE,
  V_FLOATS,
  V_OFFSETS,
  V_ATTRS,
  TOTAL_DECLARED_ATTRIBUTES,
  makeBatchKey,
  buildRuns,
  packFillInstance,
} from '../batch/instance-layout.mjs';
import { ClipInterner } from '../batch/clip-intern.mjs';
import { ParamTableBuilder, PARAM_TEXELS_PER_ROW, PARAM_ROW_FLOATS } from '../batch/param-table.mjs';
import { InstancePool } from '../batch/instance-pool.mjs';
import {
  buildSceneModel,
  buildSlotInstance,
  computeOrderSlots,
  SCENE_WIDTH,
  SCENE_HEIGHT,
  SCENE_BACKGROUND,
  SCENE_BACKGROUND_BYTES,
  stateForName,
} from '../batch/scene-spec.mjs';
import { shaderSourcesForArm } from './shader-source.mjs';
import {
  SLOT_DOM_SELECTOR,
  buildOldPipelinePlan,
  buildIrInstanceBoxes,
} from './scene-items.mjs';

const IDENTITY_TRANSFORM = Object.freeze({ matrix: Object.freeze([1, 0, 0, 1, 0, 0]), origin: Object.freeze([0, 0]) });
const DRAW_NAMES = Object.freeze(['drawArrays', 'drawArraysInstanced', 'drawElements', 'drawElementsInstanced']);
const WRAPPED_NAMES = Object.freeze([
  ...DRAW_NAMES,
  'useProgram', 'bindFramebuffer', 'clear', 'clearStencil', 'clearColor',
  'stencilFunc', 'stencilOp', 'enable', 'disable', 'colorMask', 'blendFunc', 'blendFuncSeparate',
  'bindBuffer', 'bufferData', 'bufferSubData', 'vertexAttribPointer', 'vertexAttribDivisor',
  'enableVertexAttribArray', 'disableVertexAttribArray', 'bindTexture', 'activeTexture',
  'texImage2D', 'texSubImage2D', 'blitFramebuffer', 'viewport', 'scissor',
]);

function createGlCounter() {
  const totals = () => ({
    drawArrays: 0,
    drawArraysInstanced: 0,
    drawElements: 0,
    drawElementsInstanced: 0,
    drawCallsTotal: 0,
    instancesDrawn: 0,
    useProgram: 0,
    programSwitches: 0,
    bindFramebuffer: 0,
    clear: 0,
    stencilClear: 0,
    uniformCalls: 0,
    bufferSubData: 0,
    bufferData: 0,
    texSubImage2D: 0,
    texImage2D: 0,
    blitFramebuffer: 0,
    clipTemplateDraws: 0,
    dataDrawCalls: 0,
  });
  let active = null;
  let lastProgram = null;
  let inTemplate = false;
  const originals = new Map();
  let installed = false;

  const track = (name, args) => {
    if (!active) return;
    if (name === 'drawArrays' || name === 'drawArraysInstanced' || name === 'drawElements' || name === 'drawElementsInstanced') {
      active.drawCallsTotal += 1;
      active[name] += 1;
      if (inTemplate) {
        active.clipTemplateDraws += 1;
      } else {
        active.dataDrawCalls += 1;
        if (name === 'drawArraysInstanced') active.instancesDrawn += args[3] || 0;
        else if (name === 'drawElementsInstanced') active.instancesDrawn += args[4] || 0;
      }
    } else if (name === 'useProgram') {
      active.useProgram += 1;
      if (args[0] !== lastProgram) {
        active.programSwitches += 1;
        lastProgram = args[0];
      }
    } else if (name === 'bindFramebuffer') {
      active.bindFramebuffer += 1;
    } else if (name === 'clear') {
      active.clear += 1;
      if (args[0] & 0x400) active.stencilClear += 1;
    } else if (name === 'clearStencil') {
      active.stencilClear += 1;
    } else if (name === 'bufferSubData') {
      active.bufferSubData += 1;
    } else if (name === 'bufferData') {
      active.bufferData += 1;
    } else if (name === 'texSubImage2D') {
      active.texSubImage2D += 1;
    } else if (name === 'texImage2D') {
      active.texImage2D += 1;
    } else if (name === 'blitFramebuffer') {
      active.blitFramebuffer += 1;
    } else if (name.startsWith('uniform')) {
      active.uniformCalls += 1;
    }
  };

  return {
    install(gl) {
      if (installed) return true;
      const ok = [];
      for (const name of [...WRAPPED_NAMES, 'uniform1f', 'uniform2f', 'uniform4f', 'uniform1i', 'uniformMatrix3fv', 'uniform4fv', 'uniform1fv']) {
        if (typeof gl[name] !== 'function') continue;
        const original = gl[name].bind(gl);
        originals.set(name, gl[name]);
        try {
          Object.defineProperty(gl, name, {
            configurable: true,
            writable: true,
            value: function wrappedGlCall(...args) {
              track(name, args);
              return original(...args);
            },
          });
          ok.push(name);
        } catch {
          // Record failure rather than silently claiming instrumentation worked.
          return { ok: false, installedCount: ok.length, failedMethod: name };
        }
      }
      installed = true;
      return { ok: true, installedCount: ok.length, failedMethod: null };
    },
    uninstall(gl) {
      if (!installed) return true;
      for (const [name, desc] of originals) {
        try { Object.defineProperty(gl, name, { configurable: true, writable: true, value: desc }); } catch { return false; }
      }
      originals.clear();
      installed = false;
      return true;
    },
    begin(label) {
      active = totals();
      active.label = label || null;
      lastProgram = null;
      inTemplate = false;
    },
    setInTemplate(value) { inTemplate = Boolean(value); },
    end() {
      const out = active;
      active = null;
      inTemplate = false;
      return out;
    },
    snapshot() {
      return active ? { ...active } : null;
    },
  };
}

function compileShader(gl, type, source, label) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`${label} shader compile failed: ${log}`);
  }
  return shader;
}

function linkProgram(gl, vsSource, fsSource, label) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSource, `${label} vertex`);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource, `${label} fragment`);
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`${label} program link failed: ${gl.getProgramInfoLog(program)}`);
  }
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  return program;
}

async function loadBaselineRendererModule() {
  const mod = await import('/__typora_src__/gl/renderer.js');
  return mod;
}

async function main() {
  const params = new URLSearchParams(window.location.search);
  const state = stateForName(params.get('state'));
  const cssWidth = SCENE_WIDTH;
  const cssHeight = SCENE_HEIGHT;
  const canvas = document.getElementById('gl');
  const applyCanvasSize = () => {
    const dpr = window.devicePixelRatio || 1;
    canvas.style.width = `${cssWidth}px`;
    canvas.style.height = `${cssHeight}px`;
    canvas.width = Math.round(cssWidth * dpr);
    canvas.height = Math.round(cssHeight * dpr);
    return dpr;
  };
  let dpr = applyCanvasSize();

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

  const counter = createGlCounter();
  const wrapInfo = counter.install(gl);

  const baseline = await loadBaselineRendererModule();

  const debugInfoExt = gl.getExtension('WEBGL_debug_renderer_info');
  const gpuInfo = {
    vendor: gl.getParameter(gl.VENDOR),
    renderer: gl.getParameter(gl.RENDERER),
    version: gl.getParameter(gl.VERSION),
    shadingLanguageVersion: gl.getParameter(gl.SHADING_LANGUAGE_VERSION),
    unmaskedVendor: debugInfoExt ? gl.getParameter(debugInfoExt.UNMASKED_VENDOR_WEBGL) : null,
    unmaskedRenderer: debugInfoExt ? gl.getParameter(debugInfoExt.UNMASKED_RENDERER_WEBGL) : null,
  };

  // ---- oldPipeline resources (baseline createRectRenderer on this context) ----
  // Production boot.js uses renderScale = computeRenderScaleFor({ dpr, width, height }) (min(2, max(1,dpr))).
  // options.scale is recomputed per DPR via dedicated renderer instances? createRectRenderer captures
  // scale at construction time, so create one baseline renderer instance per (width,height,PS) context size.
  const oldRenderers = new Map();
  const getOldRenderer = () => {
    const currentDpr = window.devicePixelRatio || 1;
    const ps = Math.min(2, Math.max(1, currentDpr));
    const key = `${currentDpr}:${ps}`;
    if (!oldRenderers.has(key)) {
      const r = baseline.createRectRenderer(gl, cssWidth, cssHeight, { directPresent: false, scale: ps });
      // Match production boot.js default (maxRenderScale=2, maxPixels=2200000).
      r._auditRenderScale = ps;
      oldRenderers.set(key, r);
    }
    return oldRenderers.get(key);
  };

  // Pre-warm baseline program compilation outside measured draws so all arms draw from ready shaders.
  const oldInitCounts = counter.snapshot();
  void oldInitCounts;
  counter.begin('old-prewarm');
  {
    const r = getOldRenderer();
    r.clear(SCENE_BACKGROUND);
    r.fill([0, 0, cssWidth, cssHeight], [0, 0, 0], [[0, 0], [0, 0], [0, 0], [0, 0]], 1);
    r.draw([1, 1, 20, 20], {
      backgroundImage: 'linear-gradient(180deg, #2a3654 0%, #1a2135 100%)',
      borderRadius: '4px',
      borderTopWidth: '2px', borderRightWidth: '2px', borderBottomWidth: '2px', borderLeftWidth: '2px',
      borderTopStyle: 'solid', borderRightStyle: 'solid', borderBottomStyle: 'solid', borderLeftStyle: 'solid',
      borderTopColor: '#3d4d75', borderRightColor: '#3d4d75', borderBottomColor: '#3d4d75', borderLeftColor: '#3d4d75',
      opacity: '1',
    }, null, [1, 1, 20, 20], IDENTITY_TRANSFORM, null, { skipText: true, skipOwnOpacity: true, groupChain: [] });
    r.present();
    gl.finish();
  }
  const oldPrewarmCounts = counter.end();

  // ---- IR shared model + instance pool + param table ----
  const model = buildSceneModel();
  const interner = new ClipInterner();
  const clipIds = { none: 0, outer: 0, inner: 0 };
  for (const clipKey of ['outer', 'inner']) {
    const chain = model.clipChains[clipKey].map((name) => model.clipShapes[name]);
    clipIds[clipKey] = interner.internChain(chain);
  }
  const templateShapes = interner.getTemplateShapes();

  const paramBuilder = new ParamTableBuilder();
  for (const gradient of model.gradients) paramBuilder.addGradient(gradient.spec);
  const paramTable = paramBuilder.build();

  const slotBatchKeys = model.slots.map((slot) => makeBatchKey({ clipSetId: clipIds[slot.clip] }));
  const pool = new InstancePool(model.slots.length);
  for (let i = 0; i < model.slots.length; i += 1) {
    pool.addSlot(buildSlotInstance(model.slots[i], state));
  }
  const orderSlots = computeOrderSlots(model.slots);
  pool.setOrder(orderSlots);
  pool.flush();

  // Exact M21 baseline template instances (packFillInstance -> snapped CSS rect, used directly as a_rect).
  const originalTemplateInstances = templateShapes.map((shape) => packFillInstance({
    rect: Array.from(shape.rect),
    radii: Array.from(shape.radii),
    color: [1, 1, 1, 1],
  }));

  const totalInstances = model.slots.length + templateShapes.length;
  const gpuInitial = new Float32Array(totalInstances * V_FLOATS);
  gpuInitial.set(pool.packedF32.subarray(0, orderSlots.length * V_FLOATS), 0);
  for (let i = 0; i < originalTemplateInstances.length; i += 1) {
    gpuInitial.set(originalTemplateInstances[i], (model.slots.length + i) * V_FLOATS);
  }



  const quadBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);

  const instanceBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, gpuInitial, gl.DYNAMIC_DRAW);

  const vao = gl.createVertexArray();
  const configureIrVao = () => {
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
  };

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

  const irPrograms = {};
  for (const arm of ['irOriginal', 'irAlignedTemplate']) {
    const src = shaderSourcesForArm(arm);
    const program = linkProgram(gl, src.vertex, src.fragment, arm);
    irPrograms[arm] = {
      program,
      u_canvas: gl.getUniformLocation(program, 'u_canvas'),
      u_scale: gl.getUniformLocation(program, 'u_scale'),
      u_paramTex: gl.getUniformLocation(program, 'u_paramTex'),
    };
  }

  const stateCache = { program: null, lastClipSetId: -1, clipStencilReady: false };
  const attribOffsets = new Int32Array(V_ATTRS.length).fill(-1);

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

  function drawIrArm(arm, options = {}) {
    const currentDpr = window.devicePixelRatio || 1;
    dpr = currentDpr;
    if (canvas.width !== Math.round(cssWidth * dpr) || canvas.height !== Math.round(cssHeight * dpr)) {
      applyCanvasSize();
    }
    const info = irPrograms[arm];
    if (!info) throw new Error(`unknown IR arm ${arm}`);
    const useAligned = arm !== 'irOriginal';
    const perturbSlotName = options.perturbSlotName || null;
    const perturbDx = Number(options.perturbDx || 0);
    const perturbColorSlotName = options.perturbColorSlotName || null;

    for (let i = 0; i < model.slots.length; i += 1) {
      pool.writeInstance(i, buildSlotInstance(model.slots[i], state));
    }
    if (perturbSlotName) {
      const slotIdx = model.slots.findIndex((s) => s.name === perturbSlotName);
      if (slotIdx >= 0) {
        const patched = Float32Array.from(buildSlotInstance(model.slots[slotIdx], state));
        const b = V_OFFSETS.RECT / 4;
        patched[b] += perturbDx;
        patched[b + 2] += perturbDx;
        pool.writeInstance(slotIdx, patched);
      }
    }
    if (perturbColorSlotName) {
      const slotIdx = model.slots.findIndex((s) => s.name === perturbColorSlotName);
      if (slotIdx >= 0) {
        const patched = Float32Array.from(buildSlotInstance(model.slots[slotIdx], state));
        const cb = V_OFFSETS.COLOR / 4;
        patched[cb] = 1 - patched[cb];
        patched[cb + 1] = 1 - patched[cb + 1];
        patched[cb + 2] = 1 - patched[cb + 2];
        pool.writeInstance(slotIdx, patched);
      }
    }
    pool.setOrder(orderSlots);
    const uploads = pool.flush();

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.SCISSOR_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.blendEquation(gl.FUNC_ADD);
    gl.colorMask(true, true, true, true);
    gl.stencilMask(0xff);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
    gl.clearColor(SCENE_BACKGROUND[0], SCENE_BACKGROUND[1], SCENE_BACKGROUND[2], 1);
    gl.clearStencil(0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);

    gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
    const packedBytes = pool.packedBytesView();
    for (const range of uploads) {
      gl.bufferSubData(gl.ARRAY_BUFFER, range.byteOffset, packedBytes, range.byteOffset, range.byteLength);
    }

    stateCache.program = null;
    stateCache.lastClipSetId = -1;
    stateCache.clipStencilReady = false;
    attribOffsets.fill(-1);

    gl.useProgram(info.program);
    stateCache.program = info.program;
    gl.uniform2f(info.u_canvas, cssWidth, cssHeight);
    gl.uniform1f(info.u_scale, useAligned ? 1 : currentDpr);
    gl.uniform1i(info.u_paramTex, 0);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, paramTexture);
    configureIrVao();
    gl.bindVertexArray(vao);
    attribOffsets.fill(-1);

    const order = computeOrderSlots(model.slots);
    const segments = buildRuns(order, (slot) => slotBatchKeys[slot]);
    const runs = [];

    for (const segment of segments) {
      if (segment.type !== 'run') continue;
      const clipSetId = segment.clipSetId;
      if (clipSetId === 0) {
        gl.disable(gl.STENCIL_TEST);
        stateCache.clipStencilReady = false;
        stateCache.lastClipSetId = 0;
      } else if (!(stateCache.clipStencilReady && stateCache.lastClipSetId === clipSetId)) {
        const chain = interner.getChain(clipSetId);
        gl.enable(gl.STENCIL_TEST);
        gl.clearStencil(0);
        gl.colorMask(false, false, false, false);
        gl.disable(gl.BLEND);
        gl.clear(gl.STENCIL_BUFFER_BIT);
        counter.setInTemplate(true);
        for (let i = 0; i < chain.length; i += 1) {
          gl.stencilFunc(gl.EQUAL, i, 0xff);
          gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
          setInstanceOffset(model.slots.length + chain[i].templateIndex);
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
        }
        counter.setInTemplate(false);
        gl.colorMask(true, true, true, true);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.stencilFunc(gl.EQUAL, chain.length, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
        stateCache.clipStencilReady = true;
        stateCache.lastClipSetId = clipSetId;
      }

      // In both IR arms, setInstanceOffset changed attribute pointers to template slots above;
      // M21 app.mjs restores data instance pointers via setInstanceOffset(segment.firstInstance).
      setInstanceOffset(segment.firstInstance);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, segment.count);
      runs.push({
        firstInstance: segment.firstInstance,
        count: segment.count,
        clipSetId: segment.clipSetId,
        slots: segment.slots.slice(),
      });
    }
    gl.bindVertexArray(null);
    gl.disable(gl.STENCIL_TEST);
    gl.finish();

    return {
      arm,
      dpr: currentDpr,
      canvas: { width: canvas.width, height: canvas.height, cssWidth, cssHeight, samples: gl.getParameter(gl.SAMPLES), stencilBits: gl.getParameter(gl.STENCIL_BITS) },
      templateFormula: shaderSourcesForArm(arm).templateFormula,
      order: order.slice(),
      runs,
      uploads: uploads.map((r) => ({ ...r })),
      instanceBoxes: buildIrInstanceBoxes(model.slots, pool.packedF32, order, {
        perturbSlotName: options.perturbSlotName || null,
        perturbDx,
      }),
    };
  }

  function drawOldPipeline(options = {}) {
    void options;
    const currentDpr = window.devicePixelRatio || 1;
    dpr = currentDpr;
    if (canvas.width !== Math.round(cssWidth * dpr) || canvas.height !== Math.round(cssHeight * dpr)) {
      applyCanvasSize();
    }
    const r = getOldRenderer();
    // Disable setClip array-reference fastpath interference explicitly and disable draw-style cache
    // interference so every clip transition rebuilds stencil from baseline shapes deterministically,
    // matching ADR-009 / docs-06 steady-state comparison requirements.
    globalThis.__typoraDisableSetClipFastpath = true;
    globalThis.__typoraDisableDrawStyleCache = true;

    r.clear(SCENE_BACKGROUND);
    const plan = buildOldPipelinePlan(state);
    for (const item of plan.items) {
      r.setClip(item.clipEntries.length ? item.clipEntries.map((c) => ({ ...c })) : null);
      const style = { ...item.style };
      // Leaf-only opacity semantics (no children in any of the 32 slots): pass opacity through the
      // baseline group path exactly as scene.js does for a leaf node with own opacity (ancestorOpacity
      // = own opacity, skipOwnOpacity = true, groupChain = [{kind:'opacity', ...}] when <1).
      const ownOpacity = item.opacity;
      const extra = ownOpacity < 1
        ? {
            skipText: true,
            skipOwnOpacity: true,
            ancestorOpacity: ownOpacity,
            groupChain: [{ kind: 'opacity', key: `leaf:${item.name}`, value: ownOpacity }],
            backdrop: 0,
          }
        : {
            skipText: true,
            skipOwnOpacity: true,
            ancestorOpacity: 1,
            groupChain: [],
            backdrop: 0,
          };
      r.draw(item.rect, style, null, item.rect, IDENTITY_TRANSFORM, null, extra);
    }
    r.setClip(null);
    r.present();
    gl.finish();

    const instanceBoxes = plan.items
      .map((it) => ({
        id: it.name,
        x: it.rect[0],
        y: it.rect[1],
        width: it.rect[2],
        height: it.rect[3],
      }))
      .sort((a, b) => {
        const ia = model.slots.find((s) => s.name === a.id).index;
        const ib = model.slots.find((s) => s.name === b.id).index;
        return ia - ib;
      });
    return {
      arm: 'oldPipeline',
      dpr: currentDpr,
      renderer: 'baseline typora src/gl/renderer.js createRectRenderer',
      renderScale: Math.min(2, Math.max(1, currentDpr)),
      canvas: { width: canvas.width, height: canvas.height, cssWidth, cssHeight, samples: gl.getParameter(gl.SAMPLES), stencilBits: gl.getParameter(gl.STENCIL_BITS), drawingBufferWidth: gl.drawingBufferWidth, drawingBufferHeight: gl.drawingBufferHeight },
      flags: {
        __typoraDisableSetClipFastpath: globalThis.__typoraDisableSetClipFastpath === true,
        __typoraDisableDrawStyleCache: globalThis.__typoraDisableDrawStyleCache === true,
      },
      instanceBoxes,
    };
  }

  const armRenderers = {
    oldPipeline: drawOldPipeline,
    irOriginal: (options) => drawIrArm('irOriginal', options),
    irAlignedTemplate: (options) => drawIrArm('irAlignedTemplate', options),
  };

  function renderArm(arm, options = {}) {
    const fn = armRenderers[arm];
    if (!fn) throw new Error(`unknown arm ${arm}`);
    const withoutWrap = options.withoutInstrumentation === true;
    if (withoutWrap) {
      if (!counter.uninstall(gl)) throw new Error('failed to uninstall GL wrapper');
      try {
        const result = fn(options);
        return { ...result, instrumentationWrapper: 'off', glCounts: null };
      } finally {
        counter.install(gl);
      }
    }
    counter.begin(arm);
    try {
      const result = fn(options);
      const glCounts = counter.end();
      return { ...result, instrumentationWrapper: 'on', glCounts };
    } catch (err) {
      counter.end();
      throw err;
    }
  }

  // Read computed DOM box styles from fixture DOM served in a hidden iframe? Better: query selectors
  // via external runner on fixture page. Here expose DOM selector map + scene slot metadata.
  const slotMeta = model.slots.map((slot) => ({
    index: slot.index,
    name: slot.name,
    clip: slot.clip,
    domSelector: SLOT_DOM_SELECTOR[slot.name],
    updateKeys: Array.from(slot.updateKeys),
  }));

  window.addEventListener('resize', () => { applyCanvasSize(); });

  // Render initial frame so a settled screenshot of default arm is available immediately.
  renderArm('irAlignedTemplate');

  const api = {
    ready: true,
    version: 1,
    scene: { width: cssWidth, height: cssHeight, backgroundBytes: Array.from(SCENE_BACKGROUND_BYTES) },
    slotMeta,
    gpuInfo,
    contextAttributes: gl.getContextAttributes(),
    contextAttributesRequested,
    instrumentationInstall: wrapInfo,
    oldPrewarmCounts,
    paramTableInfo: { width: paramTable.width, height: paramTable.height, floatsPerRow: PARAM_ROW_FLOATS, rowCount: paramTable.rowCount },
    clipInfo: { clipIds: { ...clipIds }, shapeCount: interner.shapeCount, templateCount: templateShapes.length },
    renderArm,
    setWrapperEnabled(enabled) {
      if (enabled) return counter.install(gl);
      return { ok: counter.uninstall(gl), mode: 'off' };
    },
    checkGlError: () => {
      const error = gl.getError();
      return { error, ok: error === gl.NO_ERROR };
    },
  };
  window.__pixelGatesPrototype = api;
  document.documentElement.dataset.prototypeReady = '1';
}

main().catch((error) => {
  window.__pixelGatesPrototypeError = String(error && error.stack ? error.stack : error);
  document.documentElement.dataset.prototypeError = String(error && error.message ? error.message : error);
  throw error;
});
