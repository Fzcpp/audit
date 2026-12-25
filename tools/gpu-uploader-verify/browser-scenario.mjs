// Runs inside a real Chromium page against real WebGL2 contexts.
// Pure browser ES module: no node:* imports, no Node globals.

import { createInstanceBufferUploader } from '../../src/gpu-uploader/buffer-uploader.mjs';
import { createGLStateCache } from '../../src/gpu-uploader/state-cache.mjs';
import { instrumentGL } from '../../src/gpu-uploader/renderer-stats.mjs';

function lcgBytes(length, seed) {
  const out = new Uint8Array(length);
  let s = seed >>> 0;
  for (let i = 0; i < length; i += 1) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = ((s >>> 16) % 251) + 1;
  }
  return out;
}

function fnv1aHex(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function compareBytes(actual, expected, label) {
  const actualLen = actual && typeof actual.byteLength === 'number' ? actual.byteLength : -1;
  const expectedLen = expected && typeof expected.byteLength === 'number' ? expected.byteLength : -1;
  if (actualLen < 0 || expectedLen < 0) {
    return {
      label,
      bytesCompared: Math.max(expectedLen, 0),
      mismatchedBytes: Math.max(expectedLen, 1),
      matchPercent: 0,
      equal: false,
      fnv1aActual: actualLen >= 0 ? fnv1aHex(actual) : null,
      fnv1aExpected: expectedLen >= 0 ? fnv1aHex(expected) : null,
      firstMismatches: [],
      invalidInput: true,
    };
  }
  const mismatches = [];
  let mismatchedBytes = Math.abs(actualLen - expectedLen);
  const n = Math.min(actualLen, expectedLen);
  let inRangeMismatches = 0;
  for (let i = 0; i < n; i += 1) {
    if (actual[i] !== expected[i]) {
      mismatchedBytes += 1;
      inRangeMismatches += 1;
      if (mismatches.length < 8) mismatches.push({ offset: i, expected: expected[i], actual: actual[i] });
    }
  }
  const matchedBytes = Math.max(0, n - inRangeMismatches);
  return {
    label,
    bytesCompared: expectedLen,
    mismatchedBytes,
    matchPercent: expectedLen === 0 ? (actualLen === 0 ? 100 : 0) : Number(((matchedBytes / expectedLen) * 100).toFixed(6)),
    equal: mismatchedBytes === 0 && actualLen === expectedLen,
    fnv1aActual: fnv1aHex(actual),
    fnv1aExpected: fnv1aHex(expected),
    firstMismatches: mismatches,
  };
}

function readGpuBuffer(gl, stateCache, target, buffer, byteLength) {
  stateCache.bindBuffer(target, buffer);
  const out = new Uint8Array(byteLength);
  gl.getBufferSubData(target, 0, out);
  return out;
}

function createContext(canvas) {
  const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true, alpha: false });
  if (!gl) throw new Error('WebGL2 context creation failed (getContext("webgl2") returned null)');
  return gl;
}

function gpuInfo(gl) {
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  return {
    version: gl.getParameter(gl.VERSION),
    shadingLanguageVersion: gl.getParameter(gl.SHADING_LANGUAGE_VERSION),
    vendor: gl.getParameter(gl.VENDOR),
    renderer: gl.getParameter(gl.RENDERER),
    debugRendererInfoExtensionAvailable: Boolean(dbg),
    unmaskedVendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null,
    unmaskedRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
  };
}

function runInstanceVboTests(rawGl) {
  const gl = instrumentGL(rawGl);
  const stride = 208;
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 512, strideBytes: stride });
  const stateCache = uploader.stateCache;
  const results = {};
  const glErrors = [];

  let expected = lcgBytes(uploader.byteLength, 20261225);
  for (let slot = 0; slot < 512; slot += 1) {
    uploader.writeBytes(slot * stride, expected.subarray(slot * stride, (slot + 1) * stride), stride);
  }
  uploader.flushUploads();
  uploader.stateCache.bindBuffer(gl.ARRAY_BUFFER, uploader.buffer);
  const initialBufferSize = gl.getBufferParameter(gl.ARRAY_BUFFER, gl.BUFFER_SIZE);
  results.initialGpuBufferSize = initialBufferSize;
  results.initialByteLength = uploader.byteLength;
  results.initialFullReadback = compareBytes(
    readGpuBuffer(gl, stateCache, gl.ARRAY_BUFFER, uploader.buffer, initialBufferSize),
    expected,
    'initial 512x208 full VBO readback',
  );
  glErrors.push(rawGl.getError());

  // Local dirty via Float32Array subarray (byteOffset 40) + odd byteOffset Uint8Array subarray
  const f32Back = new Float32Array(32).fill(-77.25);
  f32Back.set([11.5, 22.5, 33.5, 44.5], 10);
  const f32Sub = f32Back.subarray(10, 14);
  const u8Back = lcgBytes(40, 777);
  const u8Sub = u8Back.subarray(5, 17); // byteOffset 5, length 12

  uploader.writeInstance(17, f32Sub, 32, 16);
  uploader.writeBytes(33 * stride + 8, u8Sub, u8Sub.byteLength);
  gl.resetFrameCounters();
  const localRes = uploader.flushUploads();
  const localStats = gl.getFrameStats();
  expected.set(new Uint8Array(f32Sub.buffer, f32Sub.byteOffset, 16), 17 * stride + 32);
  expected.set(u8Sub.subarray(0, 12), 33 * stride + 8);
  results.localDirtySubview = {
    uploadResult: localRes,
    instrumentGL: { bufferSubData: localStats.bufferSubData, bufferSubDataBytes: localStats.bufferSubDataBytes, bufferData: localStats.bufferData },
    expectedCalls: 2,
    expectedBytes: 28,
    readback: compareBytes(
      readGpuBuffer(gl, stateCache, gl.ARRAY_BUFFER, uploader.buffer, uploader.byteLength),
      expected,
      'after subview local dirty flush',
    ),
  };
  results.localDirtySubview.pass = localStats.bufferSubData === 2
    && localStats.bufferSubDataBytes === 28
    && localStats.bufferData === 0
    && results.localDirtySubview.readback.equal;
  glErrors.push(rawGl.getError());

  // Neighbor non-pollution: write odd 9B patch inside slot 50 only; slots 49 & 51 must be 100% untouched
  const preNeighborSnapshot = readGpuBuffer(gl, stateCache, gl.ARRAY_BUFFER, uploader.buffer, 52 * stride);
  const slot49Before = preNeighborSnapshot.subarray(49 * stride, 50 * stride).slice();
  const slot51Before = preNeighborSnapshot.subarray(51 * stride, 52 * stride).slice();
  const patch9 = Uint8Array.of(211, 212, 213, 214, 215, 216, 217, 218, 219);
  uploader.writeBytes(50 * stride + 21, patch9, 9);
  uploader.flushUploads();
  expected.set(patch9, 50 * stride + 21);
  const afterNeighbor = readGpuBuffer(gl, stateCache, gl.ARRAY_BUFFER, uploader.buffer, uploader.byteLength);
  const slot49After = afterNeighbor.subarray(49 * stride, 50 * stride);
  const slot51After = afterNeighbor.subarray(51 * stride, 52 * stride);
  const neighborFull = compareBytes(afterNeighbor, expected, 'neighbor non-pollution full buffer');
  results.neighborNonPollution = {
    patchRangeUnaligned: [50 * stride + 21, 50 * stride + 30],
    fullReadback: neighborFull,
    slot49Untouched: compareBytes(slot49After, slot49Before, 'slot 49 untouched').equal,
    slot51Untouched: compareBytes(slot51After, slot51Before, 'slot 51 untouched').equal,
  };
  results.neighborNonPollution.pass = neighborFull.equal
    && results.neighborNonPollution.slot49Untouched
    && results.neighborNonPollution.slot51Untouched;
  glErrors.push(rawGl.getError());

  // Explicit grow with UNFLUSHED dirty writes pending in staging
  const capBeforeGrow1 = uploader.capacityInstances;
  const prevHandle = uploader.buffer;
  const u0 = new Float32Array([1234.5, 2345.5, 3456.5, 4567.5]);
  uploader.writeInstance(0, u0, 64, 16);
  expected.set(new Uint8Array(u0.buffer), 0 * stride + 64);
  uploader.writeInstance(511, u0, 96, 16);
  expected.set(new Uint8Array(u0.buffer), 511 * stride + 96);
  uploader.staging.fill(0xcd, 100 * stride + 4, 100 * stride + 36);
  uploader.markDirtyRanges([[100 * stride + 4, 100 * stride + 36]]);
  expected.fill(0xcd, 100 * stride + 4, 100 * stride + 36);

  gl.resetCumulativeStats();
  const grownCap1 = uploader.grow(capBeforeGrow1 * 4);
  const growCumStats = gl.getCumulativeStats();
  const handleReused = uploader.buffer === prevHandle;
  uploader.flushUploads();
  uploader.stateCache.bindBuffer(gl.ARRAY_BUFFER, uploader.buffer);
  const bufferSizeAfterGrow1 = gl.getBufferParameter(gl.ARRAY_BUFFER, gl.BUFFER_SIZE);
  const expectedFull1 = new Uint8Array(uploader.byteLength);
  expectedFull1.set(expected.subarray(0, Math.min(expected.byteLength, expectedFull1.byteLength)), 0);
  expected = expectedFull1;
  const grow1Readback = compareBytes(
    readGpuBuffer(gl, stateCache, gl.ARRAY_BUFFER, uploader.buffer, bufferSizeAfterGrow1),
    expected,
    'full VBO after explicit grow with unflushed dirty writes',
  );
  results.explicitGrowthRetention = {
    capBefore: capBeforeGrow1,
    capAfter: grownCap1,
    newBufferSizeBytes: bufferSizeAfterGrow1,
    handleReused,
    bufferDataDuringGrow: growCumStats.bufferData,
    bufferDataBytesDuringGrow: growCumStats.bufferDataBytes,
    bufferSubDataDuringGrow: growCumStats.bufferSubData,
    readback: grow1Readback,
  };
  results.explicitGrowthRetention.pass = handleReused
    && growCumStats.bufferData === 1
    && growCumStats.bufferSubData === 0
    && grow1Readback.equal
    && bufferSizeAfterGrow1 === uploader.byteLength;
  glErrors.push(rawGl.getError());

  // Auto growth via writeInstance beyond capacity
  const slotBeyond1 = uploader.capacityInstances + 37;
  const extraF32 = new Float32Array([909.5, 810.25, 711.75, 612.125]);
  uploader.writeInstance(slotBeyond1, extraF32.subarray(1, 4), 12, 12);
  uploader.flushUploads();
  const expectedAuto1 = new Uint8Array(uploader.byteLength);
  expectedAuto1.set(expected.subarray(0, Math.min(expected.byteLength, expectedAuto1.byteLength)), 0);
  expectedAuto1.set(new Uint8Array(extraF32.buffer, extraF32.byteOffset + 4, 12), slotBeyond1 * stride + 12);
  expected = expectedAuto1;
  const auto1Readback = compareBytes(
    readGpuBuffer(gl, stateCache, gl.ARRAY_BUFFER, uploader.buffer, uploader.byteLength),
    expected,
    'full VBO after writeInstance auto-grow',
  );
  results.autoGrowViaWriteInstance = {
    capacityAfter: uploader.capacityInstances,
    handleReused: uploader.buffer === prevHandle,
    readback: auto1Readback,
    pass: auto1Readback.equal && uploader.buffer === prevHandle,
  };
  glErrors.push(rawGl.getError());

  // Auto growth via markDirtyRanges with external sourceBytes beyond capacity
  const markBytes = lcgBytes(48, 4242);
  const markDst = uploader.byteLength + 12;
  const markSrcSub = markBytes.subarray(6, 30); // byteOffset 6 -> len 24
  uploader.markDirtyRanges([[markDst, markDst + 24]], markSrcSub);
  uploader.flushUploads();
  const expectedAuto2 = new Uint8Array(uploader.byteLength);
  expectedAuto2.set(expected.subarray(0, Math.min(expected.byteLength, expectedAuto2.byteLength)), 0);
  expectedAuto2.set(markSrcSub.subarray(0, 24), markDst);
  expected = expectedAuto2;
  const auto2Readback = compareBytes(
    readGpuBuffer(gl, stateCache, gl.ARRAY_BUFFER, uploader.buffer, uploader.byteLength),
    expected,
    'full VBO after markDirtyRanges auto-grow',
  );
  results.autoGrowViaMarkDirtyRanges = {
    capacityAfter: uploader.capacityInstances,
    handleReused: uploader.buffer === prevHandle,
    readback: auto2Readback,
    pass: auto2Readback.equal && uploader.buffer === prevHandle,
  };
  glErrors.push(rawGl.getError());

  // Steady-state 60 frames after growth: 12 groups/frame, each merges into 1 bufferSubData of 40 bytes
  gl.resetCumulativeStats();
  const steadyFrames = 60;
  const steadyFrameStats = [];
  let steadyAllFrameStatsExact = true;
  const skippedBefore = stateCache.skippedRedundantCalls;
  for (let f = 0; f < steadyFrames; f += 1) {
    gl.resetFrameCounters();
    for (let g = 0; g < 12; g += 1) {
      const slot = g * 200 + (f % 50);
      const fieldA = Float32Array.of(f + 0.125, g + 0.25, f * 2 + 0.5, g * 3 + 0.75);
      const fieldB = Uint8Array.of((f + g) & 0xff, (f * 3 + g) & 0xff, (f * 5 + g + 1) & 0xff, (f * 7 + g + 2) & 0xff, 1, 3, 5, 7);
      uploader.writeInstance(slot, fieldA, 16, 16);
      uploader.writeInstance(slot, fieldB, 48, 8);
      expected.set(new Uint8Array(fieldA.buffer), slot * stride + 16);
      expected.set(fieldB, slot * stride + 48);
    }
    const res = uploader.flushUploads();
    const st = gl.getFrameStats();
    if (res.calls !== 12 || res.bytesUploaded !== 480 || st.bufferSubData !== 12 || st.bufferSubDataBytes !== 480 || st.bufferData !== 0 || st.bufferDataBytes !== 0) {
      steadyAllFrameStatsExact = false;
    }
    if (f < 3 || f === steadyFrames - 1) {
      steadyFrameStats.push({
        frame: f,
        resultCalls: res.calls,
        resultBytes: res.bytesUploaded,
        glBufferSubData: st.bufferSubData,
        glBufferSubDataBytes: st.bufferSubDataBytes,
        glBufferData: st.bufferData,
        glBufferDataBytes: st.bufferDataBytes,
      });
    }
  }
  const steadyCum = gl.getCumulativeStats();
  const skippedDelta = stateCache.skippedRedundantCalls - skippedBefore;
  const steadyReadback = compareBytes(
    readGpuBuffer(gl, stateCache, gl.ARRAY_BUFFER, uploader.buffer, uploader.byteLength),
    expected,
    'full VBO after 60 steady-state frames (1200 field updates)',
  );
  results.steadyStateAfterGrowth = {
    frames: steadyFrames,
    groupsPerFrame: 12,
    cumulativeInstrumentGL: {
      bufferSubData: steadyCum.bufferSubData,
      bufferSubDataBytes: steadyCum.bufferSubDataBytes,
      bufferData: steadyCum.bufferData,
      bufferDataBytes: steadyCum.bufferDataBytes,
    },
    expectedCumulativeBufferSubData: steadyFrames * 12,
    expectedCumulativeBufferSubDataBytes: steadyFrames * 480,
    stateCacheSkippedBindBufferDelta: skippedDelta,
    sampleFrameStats: steadyFrameStats,
    fullReadback: steadyReadback,
  };
  results.steadyStateAfterGrowth.pass = steadyAllFrameStatsExact
    && steadyCum.bufferSubData === steadyFrames * 12
    && steadyCum.bufferSubDataBytes === steadyFrames * 480
    && steadyCum.bufferData === 0
    && steadyCum.bufferDataBytes === 0
    && skippedDelta === steadyFrames
    && steadyReadback.equal;
  glErrors.push(rawGl.getError());

  results.growthEvents = uploader.growthEvents;
  results.uploaderSnapshot = uploader.snapshot();
  results.glErrors = glErrors;
  results.pass = Boolean(
    results.initialFullReadback.equal
    && results.localDirtySubview.pass
    && results.neighborNonPollution.pass
    && results.explicitGrowthRetention.pass
    && results.autoGrowViaWriteInstance.pass
    && results.autoGrowViaMarkDirtyRanges.pass
    && results.steadyStateAfterGrowth.pass
    && glErrors.every((e) => e === 0),
  );
  return { results, uploader, stateCache };
}

function runOrderVboTests(gl, stateCache, uploader) {
  const errors = [];
  const initialOrder = Uint32Array.from({ length: 128 }, (_, i) => 3000 + i * 5);
  uploader.setOrderIndex(initialOrder);
  stateCache.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, uploader.orderBuffer);
  const initialReadback = compareBytes(
    readGpuBuffer(gl, stateCache, gl.ELEMENT_ARRAY_BUFFER, uploader.orderBuffer, initialOrder.byteLength),
    new Uint8Array(initialOrder.buffer, initialOrder.byteOffset, initialOrder.byteLength),
    'order VBO initial 128 u32',
  );

  // Subarray of Uint32Array with non-zero byteOffset (36 bytes), length 180 (> capacity 128 -> order growth)
  const backing = new Uint32Array(220).fill(0x12345678);
  const sub = backing.subarray(9, 9 + 180);
  sub.set(initialOrder, 0);
  sub[1] = 7777; // inside explicit dirty range [4, 8)
  sub[2] = 8888; // outside explicit dirty range -> must NOT be uploaded yet (GPU keeps initialOrder[2])
  for (let i = 128; i < 180; i += 1) sub[i] = 50000 + i; // appended tail beyond previous length

  const orderHandleBefore = uploader.orderBuffer;
  const resExplicit = uploader.setOrderIndex(sub, [[4, 8]]);
  const expectedExplicitStep = new Uint32Array(180);
  expectedExplicitStep.set(initialOrder, 0);
  expectedExplicitStep[1] = 7777;
  for (let i = 128; i < 180; i += 1) expectedExplicitStep[i] = sub[i];

  const explicitReadback = compareBytes(
    readGpuBuffer(gl, stateCache, gl.ELEMENT_ARRAY_BUFFER, uploader.orderBuffer, sub.byteLength),
    new Uint8Array(expectedExplicitStep.buffer, 0, sub.byteLength),
    'order VBO after growth + explicit dirtyRanges (non-dirty index 2 kept old, appended tail uploaded)',
  );

  // Next auto-diff must detect index 2 mismatch (proves mirror not poisoned with un-uploaded 8888)
  const resAuto = uploader.setOrderIndex(sub);
  const autoReadback = compareBytes(
    readGpuBuffer(gl, stateCache, gl.ELEMENT_ARRAY_BUFFER, uploader.orderBuffer, sub.byteLength),
    new Uint8Array(sub.buffer, sub.byteOffset, sub.byteLength),
    'order VBO after follow-up auto-diff converges to full subarray contents',
  );
  errors.push(gl.getError());

  const pass = initialReadback.equal
    && explicitReadback.equal
    && autoReadback.equal
    && uploader.orderBuffer === orderHandleBefore
    && errors.every((e) => e === 0);
  return {
    subByteOffset: sub.byteOffset,
    subByteLength: sub.byteLength,
    orderHandleReusedAcrossGrowth: uploader.orderBuffer === orderHandleBefore,
    orderCapacityIndices: uploader.orderCapacityIndices,
    explicitUploadResult: resExplicit,
    autoUploadResult: resAuto,
    initialReadback,
    explicitReadback,
    autoReadback,
    glErrors: errors,
    pass,
  };
}

function compileProgram(gl, vsSource, fsSource) {
  const compile = (type, src) => {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error(`Shader compile failed: ${log}`);
    }
    return sh;
  };
  const vs = compile(gl.VERTEX_SHADER, vsSource);
  const fs = compile(gl.FRAGMENT_SHADER, fsSource);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error(`Program link failed: ${gl.getProgramInfoLog(prog)}`);
  }
  return prog;
}

function runVaoDrawGrowthTest() {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  document.body.appendChild(canvas);
  const rawGl = createContext(canvas);
  const stateCache = createGLStateCache(rawGl);
  const uploader = createInstanceBufferUploader(rawGl, { capacityInstances: 4, strideBytes: 16, stateCache });

  const positions = [
    [-0.72, 0.0],
    [-0.24, 0.0],
    [0.24, 0.0],
    [0.72, 0.0],
  ];
  for (let i = 0; i < 4; i += 1) {
    uploader.writeInstance(i, new Float32Array([positions[i][0], positions[i][1], 0, 0]), 0, 16);
  }
  uploader.flushUploads();
  uploader.setOrderIndex(Uint32Array.of(0, 1, 2, 2, 1, 3));

  const prog = compileProgram(
    rawGl,
    '#version 300 es\nin vec2 aPos;\nvoid main() {\n'
    + '  float x = (gl_VertexID == 1 || gl_VertexID == 3) ? 1.0 : -1.0;\n'
    + '  float y = (gl_VertexID >= 2) ? 1.0 : -1.0;\n'
    + '  gl_Position = vec4(aPos + vec2(x, y) * 0.06, 0.0, 1.0);\n'
    + '}\n',
    '#version 300 es\nprecision mediump float;\nout vec4 outColor;\nvoid main() { outColor = vec4(0.0, 1.0, 0.0, 1.0); }\n',
  );

  const vao = rawGl.createVertexArray();
  stateCache.bindVertexArray(vao);
  stateCache.bindBuffer(rawGl.ARRAY_BUFFER, uploader.buffer);
  stateCache.vertexAttribPointer(0, 2, rawGl.FLOAT, false, 16, 0);
  rawGl.vertexAttribDivisor(0, 1);
  stateCache.enableVertexAttribArray(0);
  stateCache.bindBuffer(rawGl.ELEMENT_ARRAY_BUFFER, uploader.orderBuffer);

  const appliedBeforeRepeats = stateCache.snapshot().appliedCalls;
  stateCache.vertexAttribPointer(0, 2, rawGl.FLOAT, false, 16, 0);
  stateCache.enableVertexAttribArray(0);
  stateCache.bindBuffer(rawGl.ELEMENT_ARRAY_BUFFER, uploader.orderBuffer);
  const vaoCacheSkipsVerified = stateCache.snapshot().appliedCalls === appliedBeforeRepeats;

  function renderSample(label) {
    rawGl.bindFramebuffer(rawGl.FRAMEBUFFER, null);
    rawGl.viewport(0, 0, 64, 64);
    rawGl.clearColor(0, 0, 0, 1);
    rawGl.clear(rawGl.COLOR_BUFFER_BIT);
    rawGl.useProgram(prog);
    stateCache.bindVertexArray(vao);
    rawGl.drawElementsInstanced(rawGl.TRIANGLES, 6, rawGl.UNSIGNED_INT, 0, 4);
    const px = new Uint8Array(64 * 64 * 4);
    rawGl.readPixels(0, 0, 64, 64, rawGl.RGBA, rawGl.UNSIGNED_BYTE, px);
    let litPixels = 0;
    for (let i = 1; i < px.length; i += 4) if (px[i] > 200) litPixels += 1;
    return { label, litPixels, glError: rawGl.getError(), pixels: px };
  }

  function litNear(px, clipX, clipY) {
    const cx = Math.floor((clipX + 1) * 0.5 * 64);
    const cy = Math.floor((clipY + 1) * 0.5 * 64);
    let count = 0;
    for (let dy = -3; dy <= 3; dy += 1) {
      for (let dx = -3; dx <= 3; dx += 1) {
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < 64 && y >= 0 && y < 64) {
          const idx = (y * 64 + x) * 4 + 1;
          if (px[idx] > 200) count += 1;
        }
      }
    }
    return count;
  }

  const before = renderSample('before growth');
  const beforeHits = positions.map(([x, y]) => litNear(before.pixels, x, y));

  const vboBeforeGrow = uploader.buffer;
  uploader.grow(64);
  const handleReused = uploader.buffer === vboBeforeGrow;

  // Bind an unrelated dummy VBO to current ARRAY_BUFFER to prove VAO attrib pointer still uses its captured VBO
  const dummyVbo = rawGl.createBuffer();
  stateCache.bindBuffer(rawGl.ARRAY_BUFFER, dummyVbo);
  rawGl.bufferData(rawGl.ARRAY_BUFFER, 1024, rawGl.DYNAMIC_DRAW);
  const vaoAttribBuffer = rawGl.getVertexAttrib(0, rawGl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING);

  const afterGrow = renderSample('after 16x VBO grow with dummy bound to current ARRAY_BUFFER');
  const afterGrowHits = positions.map(([x, y]) => litNear(afterGrow.pixels, x, y));

  const newPos1 = [-0.72, 0.72];
  uploader.writeInstance(1, new Float32Array([newPos1[0], newPos1[1], 0, 0]), 0, 16);
  const moveFlush = uploader.flushUploads();
  const afterMove = renderSample('after steady-state bufferSubData moving instance 1');
  const movedNewHit = litNear(afterMove.pixels, newPos1[0], newPos1[1]);
  const movedOldHit = litNear(afterMove.pixels, positions[1][0], positions[1][1]);

  const glErrorsFinal = rawGl.getError();
  rawGl.deleteBuffer(dummyVbo);
  rawGl.deleteVertexArray(vao);
  rawGl.deleteProgram(prog);
  canvas.remove();

  const pass = before.litPixels > 0
    && beforeHits.every((c) => c > 0)
    && before.glError === 0
    && handleReused
    && vaoCacheSkipsVerified
    && vaoAttribBuffer === uploader.buffer
    && afterGrow.litPixels === before.litPixels
    && afterGrowHits.every((c) => c > 0)
    && afterGrow.glError === 0
    && moveFlush.fullUploads === 0
    && moveFlush.calls >= 1
    && movedNewHit > 0
    && movedOldHit === 0
    && glErrorsFinal === 0;

  return {
    beforeGrowth: { litPixels: before.litPixels, neighborhoodHits: beforeHits, glError: before.glError },
    afterGrowth: { litPixels: afterGrow.litPixels, neighborhoodHits: afterGrowHits, glError: afterGrow.glError },
    afterMoveInstance1: {
      movedNewLocationHits: movedNewHit,
      oldLocationHits: movedOldHit,
      flushCalls: moveFlush.calls,
      flushFullUploads: moveFlush.fullUploads,
    },
    handleReusedAcrossGrowth: handleReused,
    vaoAttribBufferMatchesUploaderVbo: vaoAttribBuffer === uploader.buffer,
    stateCacheVaoDedupeVerified: vaoCacheSkipsVerified,
    glErrorAfterDraw: glErrorsFinal,
    pass,
  };
}

function waitForCanvasEvent(canvas, type, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      canvas.removeEventListener(type, onEvent);
      reject(new Error(`Timed out waiting for ${type} after ${timeoutMs}ms`));
    }, timeoutMs);
    function onEvent(ev) {
      if (type === 'webglcontextlost') ev.preventDefault();
      clearTimeout(timer);
      canvas.removeEventListener(type, onEvent);
      resolve(true);
    }
    canvas.addEventListener(type, onEvent);
  });
}

async function runMultiContextAndLossRecovery(mainUploader) {
  const gl1 = mainUploader.gl;
  const stateCache1 = mainUploader.stateCache;
  const gl1Before = readGpuBuffer(gl1, stateCache1, gl1.ARRAY_BUFFER, mainUploader.buffer, mainUploader.byteLength);

  const canvas2 = document.createElement('canvas');
  canvas2.width = 32;
  canvas2.height = 32;
  document.body.appendChild(canvas2);
  const gl2 = createContext(canvas2);
  const gl2Instrumented = instrumentGL(gl2);
  const uploader2 = createInstanceBufferUploader(gl2Instrumented, { capacityInstances: 64, strideBytes: 64 });
  const cache2 = uploader2.stateCache;

  let model2 = lcgBytes(uploader2.byteLength, 98765);
  for (let s = 0; s < 64; s += 1) {
    uploader2.writeBytes(s * 64, model2.subarray(s * 64, (s + 1) * 64), 64);
  }
  uploader2.flushUploads();
  let order2Model = Uint32Array.from({ length: 50 }, (_, i) => 7000 + i * 3);
  uploader2.setOrderIndex(order2Model);

  // Multi-context isolation: context 1 VBO bytes unchanged while context 2 uploads
  const gl1After = readGpuBuffer(gl1, stateCache1, gl1.ARRAY_BUFFER, mainUploader.buffer, mainUploader.byteLength);
  const multiContextReadback = compareBytes(gl1After, gl1Before, 'context 1 VBO unchanged after context 2 uploads');

  // External raw bindBuffer + invalidateAll recovery on real WebGL2 (context 2)
  const rogue = gl2.createBuffer();
  gl2.bindBuffer(gl2.ARRAY_BUFFER, rogue);
  gl2.bufferData(gl2.ARRAY_BUFFER, new Uint8Array(4096), gl2.DYNAMIC_DRAW);
  cache2.invalidateAll();
  const recoveryPatch = Uint8Array.of(41, 42, 43, 44, 45, 46, 47, 48);
  uploader2.writeBytes(128, recoveryPatch, 8);
  model2.set(recoveryPatch, 128);
  uploader2.flushUploads();
  const invalidateReadback = compareBytes(
    readGpuBuffer(gl2, cache2, gl2.ARRAY_BUFFER, uploader2.buffer, uploader2.byteLength),
    model2,
    'context 2 VBO after external bind + invalidateAll + flush',
  );
  const rogueBytes = new Uint8Array(4096);
  cache2.bindBuffer(gl2.ARRAY_BUFFER, rogue);
  gl2.getBufferSubData(gl2.ARRAY_BUFFER, 0, rogueBytes);
  const rogueUntouched = rogueBytes.every((b) => b === 0);
  gl2.deleteBuffer(rogue);

  // Real context loss & restore on context 2
  const loseExt = gl2.getExtension('WEBGL_lose_context');
  if (!loseExt) throw new Error('WEBGL_lose_context extension unavailable on context 2');
  const lostPromise = waitForCanvasEvent(canvas2, 'webglcontextlost', 10000);
  loseExt.loseContext();
  await lostPromise;
  const isLostMidway = gl2.isContextLost();

  const restoredPromise = waitForCanvasEvent(canvas2, 'webglcontextrestored', 20000);
  setTimeout(() => {
    try { loseExt.restoreContext(); } catch { /* reported via event timeout if restore fails */ }
  }, 150);
  await restoredPromise;
  const isLostAfterRestore = gl2.isContextLost();
  const errorAfterContextRestore = gl2.getError();

  const oldHandle = uploader2.buffer;
  uploader2.restoreContext();
  const freshHandleCreated = uploader2.buffer !== oldHandle;
  const restoreReadback = compareBytes(
    readGpuBuffer(gl2, cache2, gl2.ARRAY_BUFFER, uploader2.buffer, uploader2.byteLength),
    model2,
    'context 2 full instance VBO re-uploaded after real context loss + restoreContext()',
  );
  const orderAfterRestore = compareBytes(
    readGpuBuffer(gl2, cache2, gl2.ELEMENT_ARRAY_BUFFER, uploader2.orderBuffer, order2Model.byteLength),
    new Uint8Array(order2Model.buffer, order2Model.byteOffset, order2Model.byteLength),
    'context 2 order VBO re-uploaded after real context loss + restoreContext()',
  );

  // Incremental bufferSubData on restored context
  const postRestorePatch = new Float32Array([13.125, 26.25, 39.375, 52.5]);
  uploader2.writeInstance(7, postRestorePatch, 16, 16);
  const postRestoreFlush = uploader2.flushUploads();
  model2.set(new Uint8Array(postRestorePatch.buffer), 7 * 64 + 16);
  const postRestoreDirtyReadback = compareBytes(
    readGpuBuffer(gl2, cache2, gl2.ARRAY_BUFFER, uploader2.buffer, uploader2.byteLength),
    model2,
    'context 2 incremental bufferSubData after context restore',
  );
  const finalGl2Error = gl2.getError();

  const pass = multiContextReadback.equal
    && invalidateReadback.equal
    && rogueUntouched
    && isLostMidway === true
    && isLostAfterRestore === false
    && errorAfterContextRestore === 0
    && freshHandleCreated
    && restoreReadback.equal
    && orderAfterRestore.equal
    && postRestoreFlush.fullUploads === 0
    && postRestoreDirtyReadback.equal
    && finalGl2Error === 0;

  canvas2.remove();
  return {
    multiContextIsolationReadback: multiContextReadback,
    invalidateAllRecovery: { readback: invalidateReadback, rogueBufferUntouched: rogueUntouched },
    contextLoss: {
      isContextLostDuringLoss: isLostMidway,
      isContextLostAfterRestore: isLostAfterRestore,
      glErrorImmediatelyAfterRestore: errorAfterContextRestore,
      freshVboHandleCreatedByRestoreContext: freshHandleCreated,
      fullInstanceMirrorReadback: restoreReadback,
      orderMirrorReadback: orderAfterRestore,
      postRestoreIncrementalFlush: postRestoreFlush,
      postRestoreIncrementalReadback: postRestoreDirtyReadback,
      finalGlError: finalGl2Error,
    },
    pass,
  };
}

export async function runWebGL2Verification() {
  const mainCanvas = document.createElement('canvas');
  mainCanvas.width = 32;
  mainCanvas.height = 32;
  document.body.appendChild(mainCanvas);
  const rawGl = createContext(mainCanvas);
  const glInfo = gpuInfo(rawGl);

  let instanceSection = { results: { pass: false, error: 'not run' }, stateCache: null, uploader: null };
  let orderSection = { pass: false, error: 'not run' };
  let vaoDrawSection = { pass: false, error: 'not run' };
  let multiContextSection = { pass: false, error: 'not run' };

  try {
    instanceSection = runInstanceVboTests(rawGl);
  } catch (err) {
    instanceSection = { results: { pass: false, error: String(err && err.stack ? err.stack : err) }, stateCache: null, uploader: null };
  }
  if (instanceSection.uploader) {
    try {
      orderSection = runOrderVboTests(rawGl, instanceSection.stateCache, instanceSection.uploader);
    } catch (err) {
      orderSection = { pass: false, error: String(err && err.stack ? err.stack : err) };
    }
  }
  try {
    vaoDrawSection = runVaoDrawGrowthTest();
  } catch (err) {
    vaoDrawSection = { pass: false, error: String(err && err.stack ? err.stack : err) };
  }
  if (instanceSection.uploader) {
    try {
      multiContextSection = await runMultiContextAndLossRecovery(instanceSection.uploader);
    } catch (err) {
      multiContextSection = { pass: false, error: String(err && err.stack ? err.stack : err) };
    }
  }

  const pass = instanceSection.results.pass === true
    && orderSection.pass === true
    && vaoDrawSection.pass === true
    && multiContextSection.pass === true;

  return {
    pass,
    userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency,
    devicePixelRatio: window.devicePixelRatio,
    gpu: glInfo,
    sections: {
      instanceVbo: instanceSection.results,
      orderVbo: orderSection,
      vaoDrawAcrossGrowth: vaoDrawSection,
      multiContextAndContextLoss: multiContextSection,
    },
  };
}
