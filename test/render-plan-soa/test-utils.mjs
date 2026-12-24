// Pure Node test utilities for SoA render bridge tests: recording mock WebGL2 context with real
// backing stores, drawArraysInstanced read-back simulation (reads instance records consecutively
// from GPU ARRAY_BUFFER backing store per draw run stride + byteOffset), and SoA fixtures.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(TEST_DIR, '..', '..', 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

let cachedWasmBytes = null;
export function wasmBytes() {
  if (!cachedWasmBytes) cachedWasmBytes = readFileSync(WASM_PATH);
  return cachedWasmBytes;
}

export function createRecordingMockGL() {
  const ARRAY_BUFFER = 0x8892;
  const ELEMENT_ARRAY_BUFFER = 0x8893;
  const bound = new Map();
  let nextId = 1;
  const calls = [];
  const subDataEvents = [];
  const drawArraysInstancedCalls = [];

  const slotName = (target) => (target === ELEMENT_ARRAY_BUFFER ? 'element' : `buffer:${target}`);
  const toBytes = (data, srcOffset = 0, length) => {
    if (typeof data === 'number') return new Uint8Array(data);
    if (data instanceof ArrayBuffer) return new Uint8Array(data, srcOffset, length);
    const bpe = data.BYTES_PER_ELEMENT || 1;
    const start = data.byteOffset + srcOffset * bpe;
    const byteLength = length !== undefined ? length * bpe : data.byteLength - srcOffset * bpe;
    return new Uint8Array(data.buffer, start, byteLength);
  };

  const gl = {
    ARRAY_BUFFER,
    ELEMENT_ARRAY_BUFFER,
    DYNAMIC_DRAW: 0x88E8,
    STATIC_DRAW: 0x88E4,
    TRIANGLE_STRIP: 0x0005,
    FLOAT: 0x1406,
    calls,
    subDataEvents,
    drawArraysInstancedCalls,
    createBuffer() {
      const buf = { id: nextId++, gpuBytes: new Uint8Array(0) };
      calls.push({ method: 'createBuffer', bufferId: buf.id });
      return buf;
    },
    bindBuffer(target, buf) {
      bound.set(slotName(target), buf);
      calls.push({ method: 'bindBuffer', target, bufferId: buf ? buf.id : null });
    },
    bufferData(target, dataOrSize) {
      const buf = bound.get(slotName(target));
      assert.ok(buf, 'bufferData requires bound buffer');
      const bytes = typeof dataOrSize === 'number' ? new Uint8Array(dataOrSize) : toBytes(dataOrSize);
      buf.gpuBytes = new Uint8Array(bytes);
      calls.push({ method: 'bufferData', target, byteLength: bytes.byteLength, bufferId: buf.id });
    },
    bufferSubData(target, dstByteOffset, data, srcOffset, length) {
      const buf = bound.get(slotName(target));
      assert.ok(buf, 'bufferSubData requires bound buffer');
      const view = toBytes(data, srcOffset, length);
      assert.ok(dstByteOffset >= 0 && dstByteOffset + view.byteLength <= buf.gpuBytes.byteLength,
        `bufferSubData [${dstByteOffset}, ${dstByteOffset + view.byteLength}) exceeds buffer size ${buf.gpuBytes.byteLength}`);
      buf.gpuBytes.set(view, dstByteOffset);
      calls.push({ method: 'bufferSubData', target, byteOffset: dstByteOffset, byteLength: view.byteLength, bufferId: buf.id });
      subDataEvents.push({ target, byteOffset: dstByteOffset, byteEnd: dstByteOffset + view.byteLength, byteLength: view.byteLength, buffer: buf });
    },
    drawArraysInstanced(mode, first, count, instanceCount) {
      const buf = bound.get(slotName(ARRAY_BUFFER));
      drawArraysInstancedCalls.push({ mode, first, count, instanceCount, buffer: buf });
      calls.push({ method: 'drawArraysInstanced', mode, first, count, instanceCount });
    },
    subDataForBuffer(buf, target = ARRAY_BUFFER) {
      return subDataEvents.filter((ev) => ev.buffer === buf && (target === undefined || ev.target === target));
    },
  };
  return gl;
}

// Simulates WebGL2 drawArraysInstanced submission from the mock GL's real ARRAY_BUFFER backing store.
// For each draw submission { byteOffset, stride, count, programFamily, ... } (matching vertexAttribPointer
// per-run offsets in prototypes/batch/app.mjs setInstanceOffset), instances are read CONSECUTIVELY:
//   byteAddress = draw.byteOffset + instanceIdx * stride.
// Shaders (prototypes/mountir/shaders.mjs and prototypes/text-batch/renderer.mjs):
//   q = A*p + C where A = a_mat_linear (@16: m0,m1,m2,m3), C = (mat_t.x @32, mat_t.y @36)
//   vec opacity = v_meta.y = mat_t.z (@40), primParam = mat_t.w (@44, primMode = mod(v,256))
//   tex v_uv = a_uv_rect.xy + a_pos * a_uv_rect.zw (@16), v_clamp = a_clamp (@32),
//       v_meta = (a_mat_t_opacity_texmode.z @88, a_mat_t_opacity_texmode.w @92), a_param (@96)
export function simulateDrawArraysInstanced(gpuBytesOrGL, drawCalls, options = {}) {
  const gpuBytes = gpuBytesOrGL instanceof Uint8Array ? gpuBytesOrGL : findInstanceBufferBytes(gpuBytesOrGL);
  const outInstances = [];
  const byDraw = [];
  const list = drawCalls || [];

  for (let di = 0; di < list.length; di += 1) {
    const draw = list[di];
    if (draw.kind === 'barrier') continue;
    const count = draw.count !== undefined ? draw.count : (draw.instanceCount || 0);
    const stride = draw.stride || draw.runStride || (draw.programFamily === 'tex-b' ? 128 : 208);
    const isTex = draw.isTex !== undefined
      ? Boolean(draw.isTex)
      : (draw.programFamily === 'tex-b' || draw.programFamily === 'clip-text-b' || stride === 128);
    const drawRecord = { drawIndex: di, byteOffset: draw.byteOffset, stride, count, instances: [] };

    for (let i = 0; i < count; i += 1) {
      const baseByte = draw.byteOffset + i * stride;
      assert.ok(baseByte >= 0 && baseByte + stride <= gpuBytes.byteLength,
        `drawArraysInstanced reads [${baseByte}, ${baseByte + stride}) outside GPU ARRAY_BUFFER (${gpuBytes.byteLength}B)`);
      const view = new DataView(gpuBytes.buffer, gpuBytes.byteOffset + baseByte, stride);
      const f = (byteOffset) => view.getFloat32(byteOffset, true);

      const x0 = f(0);
      const y0 = f(4);
      const x1 = f(8);
      const y1 = f(12);
      const matLinearBase = isTex ? 64 : 16;
      const matTBase = isTex ? 80 : 32;
      const m0 = f(matLinearBase);
      const m1 = f(matLinearBase + 4);
      const m2 = f(matLinearBase + 8);
      const m3 = f(matLinearBase + 12);
      const cx = f(matTBase);
      const cy = f(matTBase + 4);
      const corners = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]];
      const mapped = corners.map(([px, py]) => [m0 * px + m2 * py + cx, m1 * px + m3 * py + cy]);
      const minX = Math.min(...mapped.map((p) => p[0]));
      const minY = Math.min(...mapped.map((p) => p[1]));
      const maxX = Math.max(...mapped.map((p) => p[0]));
      const maxY = Math.max(...mapped.map((p) => p[1]));

      const rec = {
        drawIndex: di,
        indexInDraw: i,
        byteOffset: baseByte,
        localRectEdges: [x0, y0, x1, y1],
        screenRect: [minX, minY, maxX - minX, maxY - minY],
        matrixLinear: [m0, m1, m2, m3],
        translate: [cx, cy],
        programFamily: draw.programFamily || (isTex ? 'tex-b' : 'vec-a'),
        textureSet: draw.textureSet,
        batchKeyWords: draw.batchKeyWords,
        clipSetId: draw.clipSetId,
        scissorId: draw.scissorId,
        passIslandId: draw.passIslandId,
        blendMode: draw.blendMode,
      };

      if (isTex) {
        const uv0 = f(16);
        const v0 = f(20);
        const spanU = f(24);
        const spanV = f(28);
        const texModeParam = f(92);
        rec.uvRect = [uv0, v0, spanU, spanV];
        rec.clamp = [f(32), f(36), f(40), f(44)];
        rec.color = [f(48), f(52), f(56), f(60)];
        rec.tint = rec.color;
        rec.opacity = f(88);
        rec.texModeParam = texModeParam;
        rec.texMode = texModeParam % 256;
        rec.texLayer = f(96);
        rec.filterParamRow = f(100);
        rec.auxU = f(104);
        rec.auxV = f(108);
        rec.clampTexel = (uNorm, vNorm, texWidth, texHeight) => {
          // shader: texel = clamp(v_uv * u_texSize, v_clamp.xy, v_clamp.zw)
          const uTex = uNorm * texWidth;
          const vTex = vNorm * texHeight;
          return [
            Math.min(Math.max(f(32), uTex), f(40)),
            Math.min(Math.max(f(36), vTex), f(44)),
          ];
        };
      } else {
        const primParam = f(44);
        rec.opacity = f(40);
        rec.primParam = primParam;
        rec.primMode = primParam % 256;
        rec.subFlags = Math.floor(primParam / 256);
        rec.color = [f(48), f(52), f(56), f(60)];
        rec.tint = rec.color;
      }
      drawRecord.instances.push(rec);
      outInstances.push(rec);
    }
    byDraw.push(drawRecord);
  }
  return {
    instances: outInstances,
    byDraw,
    colors: outInstances.map((r) => r.color),
    rects: outInstances.map((r) => r.screenRect),
  };
}

function findInstanceBufferBytes(glOrUploader) {
  if (!glOrUploader) throw new TypeError('simulateDrawArraysInstanced: expected Uint8Array gpuBytes or bridge/uploader');
  if (glOrUploader.buffer && glOrUploader.buffer.gpuBytes) return glOrUploader.buffer.gpuBytes;
  throw new TypeError('simulateDrawArraysInstanced: pass bridge.uploader.buffer.gpuBytes or gpu-uploader');
}

export function makeSyntheticSoa(rows) {
  const count = rows.length;
  const soa = {
    boxCount: count,
    stride: 12,
    nodeIds: new Uint32Array(count),
    nodeKeys: new Array(count),
    x: new Float32Array(count),
    y: new Float32Array(count),
    w: new Float32Array(count),
    h: new Float32Array(count),
    contentX: new Float32Array(count),
    contentY: new Float32Array(count),
    contentW: new Float32Array(count),
    contentH: new Float32Array(count),
    baselineY: new Float32Array(count),
    flags: new Uint32Array(count),
    lineCount: new Uint32Array(count),
  };
  rows.forEach((r, i) => {
    soa.nodeIds[i] = r.nodeId !== undefined ? r.nodeId : i + 1;
    soa.nodeKeys[i] = r.nodeKey;
    soa.x[i] = r.x;
    soa.y[i] = r.y;
    soa.w[i] = r.w;
    soa.h[i] = r.h;
    soa.contentX[i] = r.contentX !== undefined ? r.contentX : r.x + 4;
    soa.contentY[i] = r.contentY !== undefined ? r.contentY : r.y + 4;
    soa.contentW[i] = r.contentW !== undefined ? r.contentW : r.w - 8;
    soa.contentH[i] = r.contentH !== undefined ? r.contentH : r.h - 8;
    soa.baselineY[i] = r.baselineY !== undefined ? r.baselineY : 14;
    soa.flags[i] = r.flags !== undefined ? r.flags : 3;
    soa.lineCount[i] = r.lineCount !== undefined ? r.lineCount : 1;
  });
  return soa;
}

export function cardStyle(widthPx, extra = {}) {
  return {
    display: 'block',
    boxSizing: 'border-box',
    justifySelf: 'start',
    alignSelf: 'start',
    width: `${widthPx}px`,
    height: '80px',
    padding: '6px',
    ...extra,
  };
}

export function makeHudCardsDescriptor() {
  return {
    viewport: { width: 800, height: 600, dpr: 1 },
    nodes: [
      { key: 'app', tag: 'div', style: { display: 'block', boxSizing: 'border-box', width: '800px', height: '600px' } },
      { key: 'hud', parentKey: 'app', tag: 'div', style: { display: 'block', boxSizing: 'border-box', width: '760px', height: '48px', padding: '8px' } },
      {
        key: 'grid',
        parentKey: 'app',
        tag: 'div',
        style: { display: 'grid', boxSizing: 'border-box', width: '760px', gridTemplateColumns: '140px 140px 140px 140px 140px', rowGap: '16px', columnGap: '16px' },
      },
      ...[0, 1, 2, 3, 4].map((i) => ({ key: `card${i}`, parentKey: 'grid', tag: 'div', style: cardStyle(120) })),
    ],
  };
}

export function createLcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}
