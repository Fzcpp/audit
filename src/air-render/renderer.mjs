/**
 * air-render WebGL2-only 实例化渲染核心。
 * - 只使用注入的 WebGL2RenderingContext（或同形 mock gl），能力不满足立即抛 Error("WebGL2 required")。
 * - 单位 quad（loc 0，divisor 0）+ 实例 VBO（loc 1..11，vec4，divisor 1，stride 176B）严格按契约配置。
 * - 预乘 alpha 混合 ONE / ONE_MINUS_SRC_ALPHA，关闭 DEPTH_TEST/STENCIL_TEST；片元内 aClipRect 裁剪。
 * - WebGL2 没有 baseInstance：每个 batch 绘制前在已绑定 VAO 上把实例属性指针重指向
 *   `first * INSTANCE_STRIDE_BYTES + offsetFloats * 4`，再 drawArraysInstanced(TRIANGLE_STRIP, 0, 4, n)。
 * - drawPlan 同时接受：
 *     RenderBatcher 输出 `{ instances, count, batches/ batchesInfo, gradTable }`；
 *     M520 air-runtime 新形状 `{ items, instances, count, textures, gradTable, ... }` + packed；
 *     M520 旧形状 RenderPlan `{ items, ... }` + packed `{ buffer, instanceCount, strideFloats, ... }`；
 *     裸 Float32Array（或对象 spec 数组）。
 *   旧 M520 plan item（flags 无阴影位 / gradient 无 stopBase）在绘制前按规范槽位重打包。
 * - 纹理句柄只来自 p.textures / options.textures / textureBindings / constructor textures（不把数值
 *   texturePages ID 列表当作句柄）；句柄必须是非 null 对象/函数（WebGLTexture 或 { handle } 包装），
 *   缺失时默认抛结构化 Error（code=ERR_AIR_RENDER_TEXTURE_MISSING），可选 missingTexturePolicy:'skip'。
 * - 共享上下文：beginFrame 快照、endFrame 还原 VAO/ARRAY_BUFFER/activeTexture/纹理单元 0,1,2/程序/viewport/
 *   colorMask/混合方程（RGB+Alpha）与因子（RGB+Alpha，blendFuncSeparate 还原；blendColor 的 RGBA 亦保存还原）/
 *   clearColor（COLOR_CLEAR_VALUE 的 RGBA，beginFrame 清屏覆盖前快照、还原时以 gl.clearColor 写回）/
 *   caps（isEnabled 开关）/scissor 矩形/depthFunc+cullFace+depthMask+frontFace/framebuffer 绑定（FRAMEBUFFER 及
 *   READ/DRAW_FRAMEBUFFER_BINDING，绑定目标顺序为整体优先、缺失时回退到 READ/DRAW 双目标）；
 *   快照覆盖的全部字段均为外部（如 Three.js）可在帧间修改的可变管线状态：部分受管或未完全受管的上下
 *   文逐帧实时查询，完全受管上下文（gl-state-tracker 包装未被打断）通过随 setter 同步的 tracker 镜像读取，
 *   且每次快照返回独立对象/数组，保留多份快照无别名污染。不可变 MAX_* 能力常量经 _staticContextCaps()
 *   按 gl WeakMap 缓存一次（上下文丢失或 _invalidateContextStateCache() 后自动失效重查）；
 *   scissor 采用 GL 左下原点（top-left CSS y 转换为 pixelHeight-(y+h)*dpr）。
 * - M989 共享 GL 交错隔离：每个 drawPlan 结束（成功或抛错）都把原生 GL 还原到 drawPlan 入口状态
 *   （beginFrame 的 pre-AIR 快照仍归 endFrame）；boot 的跨平面插入若拿到的是不做该还原的外国 renderer，
 *   则由 boot 侧在 game drain 前后经 restoreRendererContextState() 还原缓存的 pre-AIR 快照。
 *   这样 Three.js 的 WebGLBindingStates 缓存不会读到 AIR 实例 VAO（loc 1..11 divisor 1）。
 * - 帧统计对象与 _lastClip 在构造函数分配并复用，lastFrame 双缓冲快照，稳态不新建统计对象。
 * - BACKDROP_BLUR（kind 8）实例是 composite pass 输入：默认 program 下（program 解析后
 *   等于 this.program，包括调用方显式传入默认 program 的情形）drawPlan 跳过它们
 *   （全 backdrop 批计 skippedBatches，混合批中的 backdrop 实例计 skippedInstances），
 *   只有 batch 携带与默认 program 不同的显式 program 时才按普通纹理 quad 路径绘制：
 *   此时 backdrop 实例的 texOrAtlasPage 参与纹理解析（b.texture 优先，次之非 backdrop
 *   段的 texturedPage，最后 backdrop 段自身的 page），与普通纹理段共用同一绑定逻辑。
 * - 混合页 caller batch（M598 G4）：`batchesInfo` 给出的单个 batch 若横跨两个纹理页
 *   （`_scanBatchInstances.mixedPages`），drawPlan 按连续同页段拆分绘制（顺序不变），
 *   每段单独解析/绑定纹理；`splitBatches` 统计页切换次数。batch 自带显式 texture 句柄
 *   或 texturePage 时不拆分（调用方已声明统一绑定）。未混合页帧的绘制序列不变，
 *   `splitBatches` 为 0。同批含 BACKDROP_BLUR（默认 program 跳过）时同样按页拆分：
 *   backdrop 实例终止当前段并被跳过，后续段重新解析纹理。外来 program 批中
 *   backdrop 页不同于纹理页（或跨两个 backdrop 页）时同样拆分（M643 R1）：
 *   尾部纯 backdrop 段按自身页解析/绑定（缺失页 fail-closed/skip 计数），
 *   首部 backdrop 仍并入其后纹理段（M629 B1 钉住语义不变）。
 * - 外来 program（M598 G5）：非默认 program 同样获得标准四 uniform
 *   （uViewport/uDpr/uTexture/uGradTable；location 按 program 对象缓存于 WeakMap，
 *   缺失或不可解析时逐项跳过，绝不抛错），在 program 切换与 resize 后重应用；
 *   主 program 路径的语义与计数不变。
 * - 具体 clip-path（M788）：plan/spec 携带 resolvedClipPath 时经 clip 数据纹理
 *   （uClipTable/uClipScroll，TEXTURE_UNIT_CLIP）按槽绘制，clippedInstances
 *   计入 lastFrame；无 clip 的帧绘制路径不变。
 * - `-webkit-text-stroke` 字形描边（M1015）：plan item 携带 `textStroke`
 *   对象（或扁平 strokeWidth/strokeColor）时经 repack 路径落屏——空心填充
 *   （color alpha 为 0，flippy .title-outline 形态）展开为单个 GLYPH_STROKE
 *   实例（aExtra=[strokeWidthPx, sdfRadiusPx, 0, 0] CSS px、aBorderColor=
 *   描边色），可见填充展开为 [空心描边副本, 填充]。判据与 batch 的
 *   normalizeTextStrokeSpec / expandGlyphStrokeSpecs 同口径，无描边帧路径不变。
 * - CSS outline 空心带（M852）：plan item 携带 `outline` 对象（或扁平
 *   outlineWidth/outlineColor/outlineOffset/outlineStyle）时经 repack 路径
 *   展开为 OUTLINE 位纯描边实例 + 填充实例；`role: 'outline'` 纯带 item
 *   按 aExtra [width, offset, ...] 打包。无 outline 的帧绘制路径不变。
 * - conic-gradient 填充（M900）：kind=CONTRACT_KIND.CONIC_GRAD（10）实例由
 *   batch 扫描置 `needGrad` 绑定 uGradTable（与线性/径向同路径）；携带
 *   `gradient: { kind:'conic', ... }` 的计划条目（未预 intern stopBase）经
 *   `planItemHasConicGradient` 判据进入 repack 路径 intern 落屏。无 conic 的
 *   帧绘制路径不变。
 */

import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_STRIDE_BYTES,
  INSTANCE_ATTRIBS,
  QUAD_ATTRIB,
  RENDER_KIND,
} from '../air-contracts/instance-layout.mjs';
import {
  MAIN_VERTEX_SHADER,
  MAIN_FRAGMENT_SHADER,
  STENCIL_CLIP_VERTEX_SHADER,
  STENCIL_CLIP_FRAGMENT_SHADER,
  INSTANCE_FLAGS,
  CONIC_GRAD_KIND,
  TEXTURE_UNIT_MAIN,
  TEXTURE_UNIT_GRAD,
  TEXTURE_UNIT_CLIP,
  CLIP_TABLE_WIDTH,
} from './shaders.mjs';
import {
  RenderBatcher,
  GradientTableBuilder,
  parseColor,
  groupInstances,
  writeRenderInstance,
  writeInstanceWithTextShadow,
  expandGlyphTextShadowSpecs,
  normalizeTextStrokeSpec,
  expandBoxShadowSpecs,
  expandOutlineSpecs,
  expandFormControlSpecs,
  expandShadowSpecs,
  writeInstanceWithPerSideBorders,
  ensureGradientTableGLTexture,
  normalizeGradientTableInput,
  ensureClipTableGLTexture,
  normalizeClipTableInput,
  ClipShapeTableBuilder,
  readClipShapeFromTable,
  clipShapeCoveragePx,
  unwrapTextureHandle,
  isTextureHandleLike,
  isTexturedRenderKind,
  nextPowerOfTwo,
} from './batch.mjs';
// M10: the live instance VBO is owned by gpu-uploader's dirty-range instance
// uploader (createInstanceBufferUploader: retained buffer handle, CPU staging
// mirror, 64-byte gap merge, exact-capacity growth) and createGLStateCache is
// the shared ARRAY_BUFFER bind cache. mergeByteRanges keeps the explicit
// dirty-range contract for callers of drawPlan({dirtyRanges}). Pure JS /
// browser-safe.
import {
  mergeByteRanges,
  createGLStateCache,
  createInstanceBufferUploader,
} from '../gpu-uploader/index.mjs';
import { createStencilClipStack, STENCIL_CLIP_ERROR_CODES } from './stencil-clip.mjs';
import { STENCIL_CLIP_PRE_NORMALIZED, normalizeClipShape } from './stencil-clip.mjs';
import { RenderContractError } from '../air-contracts/scene-validate.mjs';
import { readTrackedViewport, readTrackedCapEnabled, readTrackedCurrentProgram, readTrackedActiveTexture, readTrackedTextureBinding, readTrackedBlend, readTrackedVao, readTrackedScissorBox, isFullyTrackedContext, readCachedTrackedParameter } from '../air-composite/gl-state-tracker.mjs';

export const WEBGL2_REQUIRED_METHODS = Object.freeze([
  'createVertexArray',
  'bindVertexArray',
  'vertexAttribDivisor',
  'texStorage2D',
  'drawArraysInstanced',
]);

export const RENDER_ERROR_CODES = Object.freeze({
  TEXTURE_MISSING: 'ERR_AIR_RENDER_TEXTURE_MISSING',
});

// M414: marker carried on packed instance streams produced by the
// render-plan S2i Stage B kernel (abi-v7). Such a stream is already
// instance-expanded (per-item instance-range table), so the legacy plan-item
// repack must never run on it even when `items.length === count` (e.g. a
// gradient-only frame where every item expanded to exactly one instance).
export const KERNEL_EXPANDED_INSTANCE_STREAM = 'kernel-expanded';

const BORDER_SPEC_EXTRA_KEYS = Object.freeze(['borderWidths', 'borderColors', 'borderWidthTop', 'borderWidthRight', 'borderWidthBottom', 'borderWidthLeft']);
const BORDER_NEED_SCRATCH_MAX_ROWS = 65536;
let borderNeedScratch = new Int32Array(256);

function expandKernelStreamPerSideBorders(instances, drawCount, planItems, metaItems, ranges) {
  if (!ArrayBuffer.isView(instances) || drawCount <= 0) return null;
  const stride = INSTANCE_STRIDE_FLOATS;
  const itemsArr = Array.isArray(planItems) && planItems.length > 0 ? planItems : (Array.isArray(metaItems) ? metaItems : null);
  if (!itemsArr) return null;
  const ownerOfInst = new Int32Array(drawCount).fill(-1);
  const countOfRow = new Int32Array(Math.max(itemsArr.length, 0));
  let rangesOk = false;
  if (ranges && (ArrayBuffer.isView(ranges) || Array.isArray(ranges)) && ranges.length >= itemsArr.length * 2) {
    let expectedStart = 0;
    let valid = true;
    for (let r = 0; r < itemsArr.length; r += 1) {
      const st = Number(ranges[r * 2]) >>> 0;
      const ct = Number(ranges[r * 2 + 1]) >>> 0;
      if (st !== expectedStart || ct < 1) { valid = false; break; }
      expectedStart += ct;
      countOfRow[r] = ct;
    }
    if (valid && expectedStart === drawCount) {
      for (let r = 0; r < itemsArr.length; r += 1) {
        const st = Number(ranges[r * 2]) >>> 0;
        const ct = Number(ranges[r * 2 + 1]) >>> 0;
        for (let k = 0; k < ct; k += 1) ownerOfInst[st + k] = r;
      }
      rangesOk = true;
    }
  }
  if (!rangesOk) {
    if (itemsArr.length !== drawCount) return null;
    for (let i = 0; i < drawCount; i += 1) { ownerOfInst[i] = i; countOfRow[i] = 1; }
  }

  const needByRow = itemsArr.length <= BORDER_NEED_SCRATCH_MAX_ROWS
    ? (borderNeedScratch.length < itemsArr.length
      ? (borderNeedScratch = new Int32Array(Math.min(BORDER_NEED_SCRATCH_MAX_ROWS, Math.max(itemsArr.length, borderNeedScratch.length * 2))))
      : borderNeedScratch)
    : new Int32Array(itemsArr.length);
  let anyNeed = false;
  for (let r = 0; r < itemsArr.length; r += 1) {
    const it0 = itemsArr[r];
    const needRow = it0 && countOfRow[r] === 1
      && (planItemHasNonUniformBorderWidths(it0) || planItemHasNonUniformBorderColors(it0)) ? 1 : 0;
    needByRow[r] = needRow;
    if (needRow === 1) anyNeed = true;
  }
  if (!anyNeed) return null;

  let outBuf = new Float32Array(Math.max(drawCount, 16) * stride);
  let outU32 = new Uint32Array(outBuf.buffer, outBuf.byteOffset, outBuf.length);
  const inU32 = instances instanceof Float32Array
    ? new Uint32Array(instances.buffer, instances.byteOffset, instances.length)
    : null;
  let outCount = 0;
  let outMeta = [];
  let anyExpanded = false;
  const ensureCap = (extraInstances) => {
    if ((outCount + extraInstances) * stride > outBuf.length) {
      const grown = new Float32Array(Math.max(outBuf.length * 2, (outCount + extraInstances + 16) * stride));
      grown.set(outBuf.subarray(0, outCount * stride));
      outBuf = grown;
      outU32 = new Uint32Array(outBuf.buffer, outBuf.byteOffset, outBuf.length);
    }
  };
  const pushOrig = (srcOff, mItem) => {
    ensureCap(1);
    const dst = outCount * stride;
    if (inU32 !== null) {
      for (let k = 0; k < stride; k += 1) outU32[dst + k] = inU32[srcOff + k];
    } else {
      outBuf.set(instances.subarray(srcOff, srcOff + stride), dst);
    }
    outMeta.push(mItem);
    outCount += 1;
  };
  for (let i = 0; i < drawCount; i += 1) {
    const rowIdx = ownerOfInst[i];
    const it = rowIdx >= 0 ? itemsArr[rowIdx] : null;
    const rowInstCount = rowIdx >= 0 ? countOfRow[rowIdx] : 1;
    const need = rowIdx >= 0 && rowInstCount === 1 && needByRow[rowIdx] === 1;
    if (!need) { pushOrig(i * stride, it); continue; }
    const o = i * stride;
    const spec = {
      kind: Math.round(Number(instances[o + 20]) || RENDER_KIND.BOX),
      role: typeof it.role === 'string' ? it.role : undefined,
      rect: Array.from(instances.subarray(o, o + 4)),
      radius: Array.from(instances.subarray(o + 12, o + 16)),
      radiusY: Array.from(instances.subarray(o + 40, o + 44)),
      color: Array.from(instances.subarray(o + 16, o + 20)),
      aPosSize: instances.subarray(o, o + 4),
      aMatLoc1: instances.subarray(o + 4, o + 8),
      aMatLoc2: instances.subarray(o + 8, o + 12),
      aRadius: instances.subarray(o + 12, o + 16),
      aColor: Array.from(instances.subarray(o + 16, o + 20)),
      aParams: instances.subarray(o + 20, o + 24),
      aExtra: instances.subarray(o + 24, o + 28),
      aBorderColor: Array.from(instances.subarray(o + 28, o + 32)),
      aClipRect: instances.subarray(o + 32, o + 36),
      aUVRect: instances.subarray(o + 36, o + 40),
      aRadiusY: instances.subarray(o + 40, o + 44),
    };
    for (let ek = 0; ek < BORDER_SPEC_EXTRA_KEYS.length; ek += 1) {
      const k = BORDER_SPEC_EXTRA_KEYS[ek];
      if (it[k] !== undefined) spec[k] = it[k];
    }
    spec.borderWidth = it.borderWidth !== undefined ? Number(it.borderWidth) : (Number(instances[o + 24]) || 0);
    if (it.borderColor !== undefined) spec.borderColor = it.borderColor;
    if (it.extra !== undefined && it.aExtra === undefined) spec.extra = spec.aExtra;
    ensureCap(24);
    let next;
    try {
      next = writeInstanceWithPerSideBorders(outBuf, outCount, spec);
    } catch (_e) {
      pushOrig(o, it);
      continue;
    }
    if (!Number.isInteger(next) || next <= outCount + 1) {
      // No expansion happened (writer wrote 1 identity instance); overwrite slot cleanly via pushOrig semantics
      if (next === outCount + 1) { outMeta.push(it); outCount = next; anyExpanded = anyExpanded; }
      continue;
    }
    const added = next - outCount;
    for (let m = 0; m < added; m += 1) outMeta.push(it);
    outCount = next;
    anyExpanded = true;
  }
  if (!anyExpanded) return null;
  return { instances: outBuf.subarray(0, outCount * stride), instanceCount: outCount, meta: outMeta };
}

function isKernelExpandedStreamCandidate(candidate) {
  return Boolean(candidate && typeof candidate === 'object' && !ArrayBuffer.isView(candidate) && !Array.isArray(candidate)
    && candidate.instanceStream === KERNEL_EXPANDED_INSTANCE_STREAM);
}

function isKernelExpandedStream(packedObj, planObj, ctxObj) {
  return isKernelExpandedStreamCandidate(packedObj)
    || isKernelExpandedStreamCandidate(planObj)
    || isKernelExpandedStreamCandidate(ctxObj && ctxObj.packed);
}

// Group-FBO offscreen draw target (`drawPlan(plan, packed, { target })`):
// `{ framebuffer, viewport: [x, y, width, height] }` with the viewport in
// device pixels. Returns null when no target is requested so normal frames
// keep the default-framebuffer path untouched; malformed targets fail closed.
export function normalizeOffscreenTarget(ctxArg) {
  if (!ctxArg || typeof ctxArg !== 'object' || ArrayBuffer.isView(ctxArg) || Array.isArray(ctxArg)) return null;
  const raw = ctxArg.target;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    throw new RangeError('drawPlan: ctx.target must be an object { framebuffer, viewport }');
  }
  const viewportRaw = raw.viewport;
  if (!Array.isArray(viewportRaw) && !ArrayBuffer.isView(viewportRaw)) {
    throw new RangeError('drawPlan: ctx.target.viewport must be [x, y, width, height]');
  }
  if (viewportRaw.length < 4) {
    throw new RangeError('drawPlan: ctx.target.viewport must have 4 entries [x, y, width, height]');
  }
  const v0 = Number(viewportRaw[0]);
  const v1 = Number(viewportRaw[1]);
  const v2 = Number(viewportRaw[2]);
  const v3 = Number(viewportRaw[3]);
  if (!Number.isFinite(v0) || !Number.isFinite(v1) || !Number.isFinite(v2) || !Number.isFinite(v3) || v2 <= 0 || v3 <= 0) {
    throw new RangeError('drawPlan: ctx.target.viewport must be finite with positive width and height');
  }
  const viewport = [v0, v1, v2, v3];
  return {
    framebuffer: raw.framebuffer !== undefined ? raw.framebuffer : null,
    viewport,
  };
}

const GL = Object.freeze({
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE_BINDING_2D: 0x8069,
  ARRAY_BUFFER_BINDING: 0x8894,
  VERTEX_ARRAY_BINDING: 0x85b5,
  CURRENT_PROGRAM: 0x8b8d,
  VIEWPORT: 0x0ba2,
  COLOR_WRITEMASK: 0x0c23,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
  BLEND_COLOR: 0x8005,
  COLOR_CLEAR_VALUE: 0x0c22,
  SCISSOR_BOX: 0x0c10,
  FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER_BINDING: 0x8caa,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca9,
  ELEMENT_ARRAY_BUFFER_BINDING: 0x8895,
  DEPTH_WRITEMASK: 0x0b70,
  DEPTH_FUNC: 0x0b74,
  CULL_FACE_MODE: 0x0b45,
  FRONT_FACE: 0x0b46,
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  SCISSOR_TEST: 0x0c11,
  STENCIL_TEST: 0x0b90,
  BLEND: 0x0be2,
  MAX_TEXTURE_SIZE: 0x0d33,
  MAX_TEXTURE_IMAGE_UNITS: 0x8872,
  MAX_RENDERBUFFER_SIZE: 0x84e8,
  MAX_VIEWPORT_DIMS: 0x0d3a,
  MAX_VARYING_VECTORS: 0x8dfc,
  FUNC_ADD: 0x8006,
  TEXTURE0: 0x84c0,
  TEXTURE_2D: 0x0de1,
  ONE: 1,
  ZERO: 0,
});

const IMMUTABLE_CAP_QUERIES = Object.freeze([
  ['MAX_TEXTURE_SIZE', GL.MAX_TEXTURE_SIZE],
  ['MAX_TEXTURE_IMAGE_UNITS', GL.MAX_TEXTURE_IMAGE_UNITS],
  ['MAX_RENDERBUFFER_SIZE', GL.MAX_RENDERBUFFER_SIZE],
  ['MAX_VIEWPORT_DIMS', GL.MAX_VIEWPORT_DIMS],
  ['MAX_VARYING_VECTORS', GL.MAX_VARYING_VECTORS],
]);

const contextStaticCapsCache = new WeakMap();

function clearContextStaticCaps(gl) {
  if (isObjectLike(gl)) contextStaticCapsCache.delete(gl);
}

function readContextStaticCaps(gl) {
  if (!isObjectLike(gl)) return null;
  if (typeof gl.isContextLost === 'function') {
    try {
      if (gl.isContextLost()) {
        contextStaticCapsCache.delete(gl);
        return null;
      }
    } catch (_err) {
      contextStaticCapsCache.delete(gl);
    }
  }
  const cached = contextStaticCapsCache.get(gl);
  if (cached !== undefined) return cached;
  let caps = null;
  if (typeof gl.getParameter === 'function') {
    caps = {};
    for (let i = 0; i < IMMUTABLE_CAP_QUERIES.length; i += 1) {
      const [name, fallbackEnum] = IMMUTABLE_CAP_QUERIES[i];
      const enumVal = gl[name] !== undefined ? gl[name] : fallbackEnum;
      try {
        const value = gl.getParameter(enumVal);
        if (value && typeof value.length === 'number') {
          caps[name] = [value[0], value[1]];
        } else {
          caps[name] = value;
        }
      } catch (_err) {
        caps[name] = undefined;
      }
    }
  }
  contextStaticCapsCache.set(gl, caps);
  return caps;
}

// M989: texture units AIR binds its samplers on. Snapshot/restore only ever
// touch these units (never a foreign unit such as a game's unit 5/7).
const AIR_TEXTURE_UNITS = Object.freeze([TEXTURE_UNIT_MAIN, TEXTURE_UNIT_GRAD, TEXTURE_UNIT_CLIP]);
const CONTEXT_CAP_NAMES = ['BLEND', 'DEPTH_TEST', 'CULL_FACE', 'SCISSOR_TEST', 'STENCIL_TEST'];
// M738: shared frozen record for snapshots taken on a GL without isEnabled.
const EMPTY_CONTEXT_CAPS = Object.freeze({});

function resolveContextCapEnum(gl, name) {
  if (gl[name] !== undefined) return gl[name];
  return GL[name];
}

function copyQuadParam(raw) {
  if (!raw || typeof raw.length !== 'number') return null;
  return [raw[0], raw[1], raw[2], raw[3]];
}

function paramEnum(gl, name) {
  return gl[name] !== undefined ? gl[name] : GL[name];
}

function safeGetParameter(gl, pname) {
  try {
    return gl.getParameter(pname);
  } catch (_err) {
    return undefined;
  }
}

// M989: query an optional shared-context field (blendColor, depthMask,
// depthFunc, cullFaceMode, frontFace, framebuffer bindings) only when the
// GL actually advertises the enum constant. A mock/minimal GL without the
// constant never sees the query (and undefined is never passed to
// getParameter); a throwing getParameter degrades to undefined so restore
// can skip the field. Reads are client-cached in real WebGL2: no sync stall.
function optionalContextParam(gl, name) {
  const pname = gl[name];
  if (pname === undefined) return undefined;
  return safeGetParameter(gl, pname);
}

function cachedOptionalContextParam(gl, fullyTracked, name) {
  const pname = gl[name];
  if (pname === undefined) return undefined;
  if (fullyTracked) {
    const cached = readCachedTrackedParameter(gl, pname);
    if (cached && cached.hit) return cached.value;
  }
  return safeGetParameter(gl, pname);
}

function cachedQuadContextParam(gl, fullyTracked, name) {
  const pname = gl[name];
  if (pname === undefined) return null;
  if (fullyTracked) {
    const cached = readCachedTrackedParameter(gl, pname);
    if (cached && cached.hit) return cached.value;
  }
  return copyQuadParam(safeGetParameter(gl, pname));
}

function cloneContextSnapshotForFrame(snap) {
  return {
    ...snap,
    textures: { ...snap.textures },
    caps: { ...snap.caps },
    viewport: Array.isArray(snap.viewport) ? snap.viewport.slice() : snap.viewport,
    colorMask: Array.isArray(snap.colorMask) ? snap.colorMask.slice() : snap.colorMask,
    clearColor: Array.isArray(snap.clearColor) ? snap.clearColor.slice() : snap.clearColor,
    scissorBox: Array.isArray(snap.scissorBox) ? snap.scissorBox.slice() : snap.scissorBox,
    blendColor: Array.isArray(snap.blendColor) ? snap.blendColor.slice() : snap.blendColor,
  };
}

const TRACKED_CAP_MUTATOR_NAME = 'trackedGLStateMutator';

function readCachedQuadHit(gl, name) {
  const pname = gl[name];
  if (pname === undefined) return null;
  const cached = readCachedTrackedParameter(gl, pname);
  if (!cached || !cached.hit) return null;
  const value = cached.value;
  if (!value || typeof value.length !== 'number' || value.length < 4) return null;
  if (value[0] === undefined || value[0] === null || value[1] === undefined || value[1] === null
    || value[2] === undefined || value[2] === null || value[3] === undefined || value[3] === null) return null;
  return value;
}

function sameSavedQuad(savedQuad, liveQuad) {
  return Boolean(savedQuad && savedQuad.length >= 4 && liveQuad)
    && savedQuad[0] === liveQuad[0] && savedQuad[1] === liveQuad[1]
    && savedQuad[2] === liveQuad[2] && savedQuad[3] === liveQuad[3];
}

function readRestoreDiffMirror(gl) {
  try {
    if (!isFullyTrackedContext(gl)) return null;
    const capWrappersTracked = typeof gl.isEnabled === 'function'
      && typeof gl.enable === 'function' && typeof gl.disable === 'function'
      && gl.enable.name === TRACKED_CAP_MUTATOR_NAME && gl.disable.name === TRACKED_CAP_MUTATOR_NAME;

    const vao = readTrackedVao(gl);
    if (vao === undefined) return null;
    const program = readTrackedCurrentProgram(gl);
    if (program === undefined) return null;
    const activeTexture = readTrackedActiveTexture(gl);
    if (activeTexture === undefined || activeTexture === null) return null;

    const texture0 = gl.TEXTURE0 !== undefined ? gl.TEXTURE0 : GL.TEXTURE0;
    const textures = new Array(AIR_TEXTURE_UNITS.length);
    for (let i = 0; i < AIR_TEXTURE_UNITS.length; i += 1) {
      const value = readTrackedTextureBinding(gl, texture0 + AIR_TEXTURE_UNITS[i]);
      if (value === undefined) return null;
      textures[i] = value;
    }

    const blend = readTrackedBlend(gl);
    if (!blend || blend.length < 6) return null;
    for (let i = 0; i < 6; i += 1) {
      if (blend[i] === undefined || blend[i] === null) return null;
    }

    const colorMask = readCachedQuadHit(gl, 'COLOR_WRITEMASK');
    if (!colorMask) return null;

    let clearColor = null;
    if (gl.COLOR_CLEAR_VALUE !== undefined) {
      clearColor = readCachedQuadHit(gl, 'COLOR_CLEAR_VALUE');
      if (!clearColor) return null;
    }
    let blendColor = null;
    if (gl.BLEND_COLOR !== undefined) {
      blendColor = readCachedQuadHit(gl, 'BLEND_COLOR');
      if (!blendColor) return null;
    }

    let depthMask;
    if (gl.DEPTH_WRITEMASK !== undefined) {
      const cached = readCachedTrackedParameter(gl, gl.DEPTH_WRITEMASK);
      if (!cached || !cached.hit || cached.value === undefined || cached.value === null) return null;
      depthMask = Boolean(cached.value);
    }
    const scalarCached = (name) => {
      if (gl[name] === undefined) return undefined;
      const cached = readCachedTrackedParameter(gl, gl[name]);
      if (!cached || !cached.hit || cached.value === undefined || cached.value === null) return undefined;
      return cached.value;
    };
    const depthFunc = scalarCached('DEPTH_FUNC');
    if (gl.DEPTH_FUNC !== undefined && depthFunc === undefined) return null;
    const cullFaceMode = scalarCached('CULL_FACE_MODE');
    if (gl.CULL_FACE_MODE !== undefined && cullFaceMode === undefined) return null;
    const frontFace = scalarCached('FRONT_FACE');
    if (gl.FRONT_FACE !== undefined && frontFace === undefined) return null;

    let drawFramebuffer;
    let readFramebuffer;
    if (gl.DRAW_FRAMEBUFFER_BINDING !== undefined || gl.FRAMEBUFFER_BINDING !== undefined) {
      const drawPname = gl.DRAW_FRAMEBUFFER_BINDING !== undefined ? gl.DRAW_FRAMEBUFFER_BINDING : gl.FRAMEBUFFER_BINDING;
      const cachedDraw = readCachedTrackedParameter(gl, drawPname);
      if (!cachedDraw || !cachedDraw.hit || cachedDraw.value === undefined) return null;
      drawFramebuffer = cachedDraw.value;
    }
    if (gl.READ_FRAMEBUFFER_BINDING !== undefined) {
      const cachedRead = readCachedTrackedParameter(gl, gl.READ_FRAMEBUFFER_BINDING);
      if (!cachedRead || !cachedRead.hit || cachedRead.value === undefined) return null;
      readFramebuffer = cachedRead.value;
    }

    const viewport = typeof gl.viewport === 'function' && gl.viewport.name === TRACKED_CAP_MUTATOR_NAME
      ? readCachedQuadHit(gl, 'VIEWPORT')
      : null;
    const scissorBox = typeof gl.scissor === 'function' && gl.scissor.name === TRACKED_CAP_MUTATOR_NAME
      ? readCachedQuadHit(gl, 'SCISSOR_BOX')
      : null;

    let caps = null;
    if (capWrappersTracked) {
      caps = {
        BLEND: readTrackedCapEnabled(gl, 'BLEND'),
        DEPTH_TEST: readTrackedCapEnabled(gl, 'DEPTH_TEST'),
        CULL_FACE: readTrackedCapEnabled(gl, 'CULL_FACE'),
        SCISSOR_TEST: readTrackedCapEnabled(gl, 'SCISSOR_TEST'),
        STENCIL_TEST: readTrackedCapEnabled(gl, 'STENCIL_TEST'),
      };
    }

    return {
      vao,
      program,
      activeTexture,
      textures,
      viewport,
      scissorBox,
      colorMask,
      clearColor,
      blend,
      blendColor,
      depthMask,
      depthFunc,
      cullFaceMode,
      frontFace,
      drawFramebuffer,
      readFramebuffer,
      caps,
    };
  } catch {
    return null;
  }
}

const QUAD_VERTICES = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
const UNKNOWN = Object.freeze({ unknownBinding: true });
const DEFAULT_CLEAR_COLOR = Object.freeze([0, 0, 0, 0]);
const FLOAT_BYTES = Float32Array.BYTES_PER_ELEMENT;
const MAX_GRAD_TEXTURES = 8;
const MAX_CLIP_TEXTURES = 8;
const PARAMS_OFFSET = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
const CLIP_OFFSET = INSTANCE_ATTRIBS.find((a) => a.name === 'aClipRect').offsetFloats;
const SHADOW_FLAG_MASK = INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW;
// M1447: same dirty-range coalescing contract as gpu-uploader's instance VBO
// uploader (gap <= 64 merges, alignment 4 bytes so bufferSubData receives
// 4-aligned Float32Array subarray views inside the source view bounds).
const INSTANCE_UPLOAD_MERGE_GAP_BYTES = 64;
const INSTANCE_UPLOAD_ALIGN_BYTES = 4;

// Every renderer on one gl shares the same ARRAY_BUFFER bind cache so two
// renderers can never hold contradictory beliefs about which buffer is bound.
const SHARED_GL_STATE_CACHES = new WeakMap();

function sharedGlStateCacheFor(gl) {
  let cache = SHARED_GL_STATE_CACHES.get(gl);
  if (!cache) {
    cache = createGLStateCache(gl);
    SHARED_GL_STATE_CACHES.set(gl, cache);
  }
  return cache;
}

function isObjectLike(v) {
  return v !== null && (typeof v === 'object' || typeof v === 'function');
}

function finiteNumber(value, fallback) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function throwMissingTexture(page) {
  const err = new Error(`air-render: missing WebGLTexture for texture page ${String(page)} (provide textures/textureBindings handles; numeric texturePages IDs are not handles)`);
  err.code = RENDER_ERROR_CODES.TEXTURE_MISSING;
  err.page = page;
  throw err;
}

function firstDefined(a, b, c, d, e, f, g, h, i) {
  if (a !== undefined) return a;
  if (b !== undefined) return b;
  if (c !== undefined) return c;
  if (d !== undefined) return d;
  if (e !== undefined) return e;
  if (f !== undefined) return f;
  if (g !== undefined) return g;
  if (h !== undefined) return h;
  if (i !== undefined) return i;
  return undefined;
}

function firstNonNil(a, b, c, d, e, f, g, h, i) {
  if (a !== undefined && a !== null) return a;
  if (b !== undefined && b !== null) return b;
  if (c !== undefined && c !== null) return c;
  if (d !== undefined && d !== null) return d;
  if (e !== undefined && e !== null) return e;
  if (f !== undefined && f !== null) return f;
  if (g !== undefined && g !== null) return g;
  if (h !== undefined && h !== null) return h;
  if (i !== undefined && i !== null) return i;
  return undefined;
}

export function assertWebGL2(gl) {
  if (!isObjectLike(gl)) throw new Error('WebGL2 required');
  for (const name of WEBGL2_REQUIRED_METHODS) {
    if (typeof gl[name] !== 'function') throw new Error('WebGL2 required');
  }
  return gl;
}

function safeDeleteShader(gl, shader) {
  if (shader && typeof gl.deleteShader === 'function') gl.deleteShader(shader);
}

export function compileShaderProgram(gl, vertexSource = MAIN_VERTEX_SHADER, fragmentSource = MAIN_FRAGMENT_SHADER) {
  assertWebGL2(gl);
  const compileOne = (type, label, source) => {
    const shader = gl.createShader(type);
    if (!shader) throw new Error(`${label} shader creation failed`);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const infoLog = (typeof gl.getShaderInfoLog === 'function' ? gl.getShaderInfoLog(shader) : '') || '';
      safeDeleteShader(gl, shader);
      const err = new Error(`${label} shader compile failed: ${infoLog}`);
      err.infoLog = infoLog;
      throw err;
    }
    return shader;
  };

  const vs = compileOne(gl.VERTEX_SHADER, 'vertex', vertexSource);
  let fs;
  try {
    fs = compileOne(gl.FRAGMENT_SHADER, 'fragment', fragmentSource);
  } catch (err) {
    safeDeleteShader(gl, vs);
    throw err;
  }

  const program = gl.createProgram();
  if (!program) {
    safeDeleteShader(gl, vs);
    safeDeleteShader(gl, fs);
    throw new Error('WebGL2 program creation failed');
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const infoLog = (typeof gl.getProgramInfoLog === 'function' ? gl.getProgramInfoLog(program) : '') || '';
    if (typeof gl.deleteProgram === 'function') gl.deleteProgram(program);
    safeDeleteShader(gl, vs);
    safeDeleteShader(gl, fs);
    const err = new Error(`Program link failed: ${infoLog}`);
    err.infoLog = infoLog;
    throw err;
  }
  safeDeleteShader(gl, vs);
  safeDeleteShader(gl, fs);
  return program;
}

const DEFERRED_PROGRAM_HANDLE_KEY = Symbol.for('air.renderer.deferredProgramHandle');
const PARALLEL_LINK_INTERNAL_KEY = Symbol.for('air.parallelLink.internal');

function collectBuiltinUniformLocations(gl, program) {
  return {
    viewport: typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(program, 'uViewport') : null,
    dpr: typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(program, 'uDpr') : null,
    texture: typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(program, 'uTexture') : null,
    gradTable: typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(program, 'uGradTable') : null,
    clipTable: typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(program, 'uClipTable') : null,
    clipScroll: typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(program, 'uClipScroll') : null,
  };
}

// Deferred builtin program single-handle policy (ADR-037):
// - within DEFERRED_LINK_TIMEOUT_MS (15000ms) and still linking: report 'pending'
//   without touching the program so callers skip non-blockingly and keep the SAME handle;
// - linkState 'failed', timeout budget exceeded, or ready handle yielding no program:
//   release ownership once (cancel if not transferred) and throw typed fail-closed error
//   (PROGRAM_LINK_FAILED / PROGRAM_LINK_TIMEOUT / PROGRAM_TAKE_FAILED) with cause.
//   Never start a second compile/link on failure or timeout.
const DEFERRED_LINK_TIMEOUT_MS = 15000;

function deferredProgramError(code, message, cause) {
  const err = new Error(message, cause === undefined ? undefined : { cause });
  err.name = 'DeferredProgramError';
  err.code = code;
  return err;
}

function cancelDeferredHandle(handle) {
  const internal = handle && handle[PARALLEL_LINK_INTERNAL_KEY];
  const transferred = Boolean(internal && typeof internal.isProgramTransferred === 'function' && internal.isProgramTransferred());
  if (!transferred && handle && typeof handle.cancel === 'function') handle.cancel();
}

function getDeferredLinkState(self) {
  if (self._deferredProgramFailure) throw self._deferredProgramFailure;
  const handle = self._deferredProgramHandle;
  if (!handle) return 'none';
  const internal = handle[PARALLEL_LINK_INTERNAL_KEY];
  let state = null;
  if (internal && typeof internal.linkState === 'function') {
    state = internal.linkState();
  } else if (internal && typeof internal.isDoneSettled === 'function' && internal.isDoneSettled()) {
    state = 'ready';
  }
  if (state === 'ready' || state === 'failed') return state;
  if (state !== null && state !== 'pending') {
    throw deferredProgramError('PROGRAM_LINK_FAILED', `air-render: deferred program handle reported invalid linkState ${String(state)}`);
  }
  if (typeof self._deferredProgramStartedAtMs !== 'number') {
    self._deferredProgramStartedAtMs = Date.now();
  } else if (Date.now() - self._deferredProgramStartedAtMs >= DEFERRED_LINK_TIMEOUT_MS) {
    return 'timeout';
  }
  return 'pending';
}

function materializeDeferredBuiltinProgram(self) {
  const handle = self._deferredProgramHandle;
  if (!handle) return;
  let prog = null;
  try {
    const state = getDeferredLinkState(self);
    if (state === 'pending') return;
    if (state === 'timeout') {
      throw deferredProgramError(
        'PROGRAM_LINK_TIMEOUT',
        `air-render: deferred builtin program link exceeded ${DEFERRED_LINK_TIMEOUT_MS}ms budget (no fallback compile)`,
      );
    }
    if (state === 'failed') {
      throw deferredProgramError('PROGRAM_LINK_FAILED', 'air-render: deferred builtin program link failed (no fallback compile)');
    }
    if (typeof handle.takeProgram === 'function') prog = handle.takeProgram();
    if (!prog) {
      const internal = handle[PARALLEL_LINK_INTERNAL_KEY];
      if (internal && typeof internal.takePendingProgram === 'function') {
        prog = internal.takePendingProgram();
      }
    }
    if (!prog && typeof handle.takePendingProgram === 'function') {
      prog = handle.takePendingProgram();
    }
    if (!prog) {
      throw deferredProgramError('PROGRAM_LINK_FAILED', 'air-render: deferred builtin program handle produced no linked program (no fallback compile)');
    }
  } catch (err) {
    self._deferredProgramHandle = null;
    self._deferredProgramStartedAtMs = null;
    const typed = err && (err.code === 'PROGRAM_LINK_FAILED' || err.code === 'PROGRAM_LINK_TIMEOUT' || err.code === 'PROGRAM_TAKE_FAILED')
      ? err
      : deferredProgramError(
        'PROGRAM_TAKE_FAILED',
        `air-render: deferred builtin program handle failed to yield program: ${err && err.message ? err.message : String(err)}`,
        err,
      );
    self._deferredProgramFailure = typed;
    try {
      cancelDeferredHandle(handle);
    } catch {
      const wrapped = deferredProgramError(
        typed.code,
        `air-render: deferred builtin program failure cleanup failed: ${typed.message}`,
        typed,
      );
      self._deferredProgramFailure = wrapped;
      throw wrapped;
    }
    throw typed;
  }
  self._deferredProgramHandle = null;
  self._deferredProgramStartedAtMs = null;
  self.program = prog;
  self._uniforms = collectBuiltinUniformLocations(self.gl, prog);
  self._ownsProgram = true;
  self._builtinShaderClipActive = true;
  self._samplersProgram = UNKNOWN;
  self._uniformsDirty = true;
}

function deferredDrawPendingSkipResult(planArg, packedArg) {
  let count = 0;
  const p = planArg && typeof planArg === 'object' && !ArrayBuffer.isView(planArg) ? planArg : null;
  const pk = packedArg && typeof packedArg === 'object' && !ArrayBuffer.isView(packedArg) ? packedArg : null;
  if (p && Number.isInteger(p.count) && p.count > 0) count = p.count;
  else if (p && Number.isInteger(p.instanceCount) && p.instanceCount > 0) count = p.instanceCount;
  else if (pk && Number.isInteger(pk.instanceCount) && pk.instanceCount > 0) count = pk.instanceCount;
  else if (ArrayBuffer.isView(planArg) || Array.isArray(planArg)) count = Math.floor(planArg.length / INSTANCE_STRIDE_FLOATS);
  return { instanceCount: count, drawCalls: 0, deferredProgramPending: true };
}

function resolveColor4(color, fallback, out) {
  const src = color || fallback;
  if (typeof src.length === 'number') {
    out[0] = Number(src[0]) || 0;
    out[1] = Number(src[1]) || 0;
    out[2] = Number(src[2]) || 0;
    out[3] = src[3] === undefined ? 1 : (Number(src[3]) || 0);
  } else {
    out[0] = Number(src.r) || 0;
    out[1] = Number(src.g) || 0;
    out[2] = Number(src.b) || 0;
    out[3] = src.a === undefined ? 1 : (Number(src.a) || 0);
  }
}

function sanitizeTextureHandle(entry) {
  const unwrapped = unwrapTextureHandle(entry);
  return isTextureHandleLike(unwrapped) ? unwrapped : null;
}

function lookupTexture(textures, page) {
  if (textures === null || textures === undefined) return null;
  let raw;
  if (typeof textures === 'function') {
    raw = textures(page);
  } else if (textures instanceof Map) {
    raw = textures.get(page);
  } else if (Array.isArray(textures) || ArrayBuffer.isView(textures)) {
    raw = Number.isInteger(page) && page >= 0 ? textures[page] : undefined;
  } else if (typeof textures === 'object') {
    if (typeof textures.get === 'function') raw = textures.get(page);
    else if (Object.prototype.hasOwnProperty.call(textures, page)) raw = textures[page];
  }
  return sanitizeTextureHandle(raw);
}

// M1478: draw-call reason breakdown. Every emitted gl.drawArraysInstanced is
// attributed to exactly ONE primary reason why it could not merge with the
// previously emitted draw in the same frame:
//   program  - bound program changed since the previous emitted draw
//   scissor  - effective scissor state (enabled/disabled or rect) changed
//   texture  - main texture binding (unit 0) changed
//   grad     - gradient table texture (unit 1) changed
//   clip     - clip table texture (unit 2) changed
//   pass     - pass/state boundary: full render state was re-applied
//              (_applyRenderState after a boot-style cache reset or external
//              GL restore) or restoreRendererContextState rewound the context
//   blend    - reserved for per-draw blend/depth/colorMask changes; this
//              renderer applies one fixed premultiplied blend per pass, so no
//              per-draw blend state exists and the bucket stays 0
//   other    - first draw of the frame (no previous draw yet) or a separate
//              draw whose effective state did not change (e.g. backdrop-split
//              runs, or page-split runs whose pages alias one texture handle)
// Priority when several states changed at once:
// pass > program > scissor > texture > grad > clip > other.
// `total` is incremented together with `drawCalls`, so the reason counters
// always sum to `total` === `drawCalls`. `batchCount` counts batch entries
// that emitted at least one draw (drawCalls - batchCount = extra split runs).
function makeEmptyDrawReasonStats() {
  return {
    program: 0,
    texture: 0,
    grad: 0,
    clip: 0,
    scissor: 0,
    pass: 0,
    blend: 0,
    other: 0,
    total: 0,
    batchCount: 0,
  };
}

function resetDrawReasonStats(reasonStats) {
  reasonStats.program = 0;
  reasonStats.texture = 0;
  reasonStats.grad = 0;
  reasonStats.clip = 0;
  reasonStats.scissor = 0;
  reasonStats.pass = 0;
  reasonStats.blend = 0;
  reasonStats.other = 0;
  reasonStats.total = 0;
  reasonStats.batchCount = 0;
}

function makeEmptyFrameStats(frameIndex, instanceBufferBytes, timed) {
  return {
    frameMs: null,
    layoutMs: null,
    buildMs: null,
    uploadMs: timed ? 0 : null,
    drawMs: timed ? 0 : null,
    instanceCount: 0,
    drawCalls: 0,
    drawCallsByReason: makeEmptyDrawReasonStats(),
    textureUploads: 0,
    programSwitches: 0,
    textureBinds: 0,
    clipChanges: 0,
    uploadBytes: 0,
    instanceUploadBytes: 0,
    instanceUploadCalls: 0,
    textureUploadBytes: 0,
    instanceBufferBytes,
    frameIndex,
    missingTextures: 0,
    skippedBatches: 0,
    skippedInstances: 0,
    splitBatches: 0,
    clippedInstances: 0,
  };
}

function resetFrameStats(stats, frameIndex, instanceBufferBytes, timed) {
  stats.frameMs = null;
  stats.layoutMs = null;
  stats.buildMs = null;
  stats.uploadMs = timed ? 0 : null;
  stats.drawMs = timed ? 0 : null;
  stats.instanceCount = 0;
  stats.drawCalls = 0;
  resetDrawReasonStats(stats.drawCallsByReason);
  stats.textureUploads = 0;
  stats.programSwitches = 0;
  stats.textureBinds = 0;
  stats.clipChanges = 0;
  stats.uploadBytes = 0;
  stats.instanceUploadBytes = 0;
  stats.instanceUploadCalls = 0;
  stats.textureUploadBytes = 0;
  stats.instanceBufferBytes = instanceBufferBytes;
  stats.frameIndex = frameIndex;
  stats.missingTextures = 0;
  stats.skippedBatches = 0;
  stats.skippedInstances = 0;
  stats.splitBatches = 0;
  stats.clippedInstances = 0;
  return stats;
}

// M51: plan-item carrier probe for the per-frame canonicalization sweep. The
// sweep only has to run when the item (or its nested `fields`) carries one of
// the declaration keys below; probing the union once keeps plain
// BOX/GLYPH/Gradient items on a flat own-property scan instead of ~12
// predicate calls, closures and array allocations. A prototype hit is a
// conservative false positive (falls through to the full sweep) so results
// stay byte-identical; hostile traps take the full sweep.
const PLAN_CANONICALIZATION_KEYS = Object.freeze([
  'shadow', 'textShadow', 'textShadows', 'textGradient', 'boxShadow', 'boxShadows',
  'outline', 'outlineWidth', 'outlineColor', 'outlineOffset', 'outlineStyle',
  'formControl', 'accentColor', 'formControlKind', 'formFraction', 'checked', 'indeterminate',
  'textStroke', 'strokeWidth', 'strokeColor',
  'gradient', 'resolvedClipPath', 'clipPath', 'clipSlot', 'clipHandle',
  'borderWidths', 'borderWidthTop', 'borderWidthRight', 'borderWidthBottom', 'borderWidthLeft',
  'borderColors',
]);

const hasOwn = Object.prototype.hasOwnProperty;
const EMPTY_RECORD = Object.freeze({});
const PLAN_CANONICALIZATION_KEY_SET = new Set(PLAN_CANONICALIZATION_KEYS);
const OBJECT_PROTO_NAMES_IN_SET = Object.getOwnPropertyNames(Object.prototype)
  .some((name) => PLAN_CANONICALIZATION_KEY_SET.has(name));

// M837: one `Object.getOwnPropertyNames` pass + Set lookup replaces the 31
// `hasOwnProperty` calls. Own-name enumeration includes non-enumerable own
// properties, so this matches the legacy `hasOwn.call(item, key)` sweep
// exactly. Inner `fields` keys were read prototype-inclusively (`key in
// inner`), so its prototype chain is walked the same way. Object.prototype
// itself is skipped when none of its own names are carrier keys.
function scanInnerCarrierKeys(inner) {
  const set = PLAN_CANONICALIZATION_KEY_SET;
  let current = inner;
  while (current !== null && current !== undefined) {
    if (current === Object.prototype && !OBJECT_PROTO_NAMES_IN_SET) return false;
    const names = Object.getOwnPropertyNames(current);
    for (let i = 0; i < names.length; i += 1) {
      if (set.has(names[i])) return true;
    }
    const proto = Object.getPrototypeOf(current);
    if (!OBJECT_PROTO_NAMES_IN_SET && (proto === Object.prototype || proto === null)) return false;
    current = proto;
  }
  return false;
}

function planItemHasCanonicalizationCarrier(item) {
  const ownNames = Object.getOwnPropertyNames(item);
  const set = PLAN_CANONICALIZATION_KEY_SET;
  for (let i = 0; i < ownNames.length; i += 1) {
    if (set.has(ownNames[i])) return true;
  }
  // These three are read prototype-inclusively in the predicates below.
  if ('shadow' in item || 'textGradient' in item || 'gradient' in item) return true;
  const f = item.fields;
  const inner = f !== null && typeof f === 'object' ? f : null;
  if (inner) return scanInnerCarrierKeys(inner);
  return false;
}

function pickItemField(item, inner, key) {
  let v;
  if (hasOwn.call(item, key) && (v = item[key]) !== undefined) return v;
  if (inner !== null && hasOwn.call(inner, key) && (v = inner[key]) !== undefined) return v;
  return undefined;
}

function planItemRequiresCanonicalization(item, clipAncestry) {
  if (!item || typeof item !== 'object') return false;
  // M51: without any declaration carrier the remaining repack triggers are
  // the conic kind carrier (kind 'conic' string, or a numeric CONIC kind
  // with no interned stopBase) and the pure role-declared outline /
  // form-control band items (M852/M873 flag-word reconciliation).
  let hasCarrier = true;
  try { hasCarrier = planItemHasCanonicalizationCarrier(item); } catch (_e) { hasCarrier = true; }
  if (!hasCarrier) {
    if (planItemHasConicGradient(item)) return true;
    let roleProbeFailed = false;
    try {
      const f = item.fields;
      const inner = f !== null && typeof f === 'object' ? f : null;
      const role = item.role !== undefined ? item.role : (inner ? inner.role : undefined);
      if (role === 'outline' || role === 'form-control') {
        // M51 R2 (rev-m51-r1 P2-1): mirror planItemHasOutline /
        // planItemHasFormControl — a pure band item whose packed slots
        // already carry the OUTLINE/FORM_CONTROL bit needs no repack.
        const mask = role === 'outline' ? INSTANCE_FLAGS.OUTLINE : INSTANCE_FLAGS.FORM_CONTROL;
        const flags = Math.round(finiteNumber(item.flags, 0));
        if ((flags & mask) === 0) {
          const flagsInner = inner && inner.flags !== undefined ? Math.round(finiteNumber(inner.flags, 0)) : 0;
          if ((flagsInner & mask) === 0) return true;
        }
      }
    } catch (_e) { roleProbeFailed = true; }
    if (!roleProbeFailed) {
      // M1415: tree-inherited clip (ancestor item may live in another slice)
      // is a repack trigger carried by nodeId, not by an item-level key.
      if (clipAncestry && planItemInheritsTreeClip(item, clipAncestry)) return true;
      return false;
    }
    // Hostile role/flags getter: fall through to the full sweep below.
  }
  const flags = Math.round(finiteNumber(item.flags, 0));
  if (item.shadow && (flags & SHADOW_FLAG_MASK) === 0) return true;
  if ((item.kind === RENDER_KIND.LINEAR_GRAD || item.kind === RENDER_KIND.RADIAL_GRAD)
    && item.gradient && typeof item.gradient === 'object'
    && item.gradient.stopBase === undefined) {
    return true;
  }
  // M900: a conic plan item (kind 10, or a gradient object whose kind carrier
  // reads 'conic') with no pre-interned stopBase must repack so its stops are
  // interned and its from/center packed; already-packed conic instances
  // (numeric kind 10 with interned slots) keep the direct path untouched.
  // M700 R2 (rev2 P2-2): a GLYPH plan item carrying text-shadow layers must
  // go through the repack path so `_repackLegacyPlanItems` expands it into
  // shadow copies + fill instead of silently dropping the layers.
  // M741 (M730 fruit-ninja B2): a BOX plan item carrying `boxShadow` layers
  // (the raw resolver/plan array form, which `packRenderPlan` writes as a
  // plain fill with no shadow slots) needs the same repack so its layers
  // become OUTER/INSET_SHADOW instances instead of vanishing.
  if (planItemHasGlyphGradient(item)) return true;
  // M1015: paintable text stroke must canonicalize (see planItemHasTextStroke)
  // — including alpha-0 hollow fills, whose expansion is a single instance
  // (expandGlyphStrokeSpecs identity) so the length>1 trigger below misses it.
  if (planItemHasTextStroke(item)) return true;
  if (planItemHasTextShadow(item)) return true;
  if (planItemHasBoxShadow(item)) return true;
  if (planItemHasConicGradient(item)) return true;
  if (planItemHasOutline(item)) return true;
  if (planItemHasFormControl(item)) return true;
  if (planItemHasResolvedClip(item)) return true;
  // M1069: non-uniform per-side `borderWidths` ([t, r, b, l]) must enter
  // `_repackLegacyPlanItems` so the canonical batch expansion can decompose
  // it into a zero-border fill plus per-side strips. Uniform 4-tuples,
  // scalar-only `borderWidth`, and all-zero widths keep the direct fast path.
  if (planItemHasNonUniformBorderWidths(item)) return true;
  // M584: non-uniform per-side `borderColors` ([t, r, b, l]) takes the same
  // repack so the batch expansion can paint each side its own single-color
  // strip. Uniform / all-transparent tuples keep the direct fast path.
  if (planItemHasNonUniformBorderColors(item)) return true;
  // M788 R2 (P2-1): a plain descendant of a clipped ancestor also forces
  // the repack so the propagation sweep can stamp the inherited shape.
  if (planItemClipSignal(item).hasSignal) return true;
  // M1415: a descendant that resolves a tree-inherited clip (ancestor item
  // may live in another slice) must canonicalize to gain CLIP_PATH + slot.
  if (clipAncestry && planItemInheritsTreeClip(item, clipAncestry)) return true;
  return false;
}

// M1069: mirrors the acceptance guardrails of the canonical per-side border
// decomposition in `batch.mjs` (`normalizePerSideBorderWidths` +
// `expandPerSideBorderSpecs`) without importing optional batch exports, so
// this module stays loadable both before and after that decomposition lands.
// Never throws; hostile getters degrade to false (uniform fast path).
function planItemHasNonUniformBorderWidths(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item) || ArrayBuffer.isView(item)) return false;
  try {
    // M51: no per-side width carrier -> uniform fast path (no closures, no
    // longhand array, no params probes for plain items).
    const inner = item.fields && typeof item.fields === 'object' ? item.fields : null;
    const outerHas = ('borderWidths' in item) || ('borderWidthTop' in item) || ('borderWidthRight' in item)
      || ('borderWidthBottom' in item) || ('borderWidthLeft' in item);
    const innerHas = inner !== null && (('borderWidths' in inner) || ('borderWidthTop' in inner) || ('borderWidthRight' in inner)
      || ('borderWidthBottom' in inner) || ('borderWidthLeft' in inner));
    if (!outerHas && !innerHas) return false;
    let t = -1;
    let r = -1;
    let b = -1;
    let l = -1;
    let haveWidths = false;
    const rawWidths = pickItemField(item, inner, 'borderWidths');
    if (Array.isArray(rawWidths) || ArrayBuffer.isView(rawWidths)) {
      t = Math.max(0, finiteNumber(rawWidths[0], 0));
      r = Math.max(0, finiteNumber(rawWidths[1], 0));
      b = Math.max(0, finiteNumber(rawWidths[2], 0));
      l = Math.max(0, finiteNumber(rawWidths[3], 0));
      haveWidths = true;
    } else if (typeof rawWidths === 'number' && Number.isFinite(rawWidths)) {
      t = Math.max(0, finiteNumber(rawWidths, 0));
      r = t;
      b = t;
      l = t;
      haveWidths = true;
    }
    if (!haveWidths) {
      const top = pickItemField(item, inner, 'borderWidthTop');
      const right = pickItemField(item, inner, 'borderWidthRight');
      const bottom = pickItemField(item, inner, 'borderWidthBottom');
      const left = pickItemField(item, inner, 'borderWidthLeft');
      if (top === undefined && right === undefined && bottom === undefined && left === undefined) return false;
      t = Math.max(0, finiteNumber(top, 0));
      r = Math.max(0, finiteNumber(right, 0));
      b = Math.max(0, finiteNumber(bottom, 0));
      l = Math.max(0, finiteNumber(left, 0));
    }
    if (t === r && r === b && b === l) return false;
    if (!(t > 0) && !(r > 0) && !(b > 0) && !(l > 0)) return false;

    let kindRaw = pickItemField(item, inner, 'kind');
    if (kindRaw === undefined) {
      const params = pickItemField(item, inner, 'aParams');
      kindRaw = params ? params[0] : undefined;
    }
    const kind = kindRaw !== undefined ? Math.round(finiteNumber(kindRaw, RENDER_KIND.BOX)) : RENDER_KIND.BOX;
    if (kind !== RENDER_KIND.BOX && kind !== 0
      && kind !== RENDER_KIND.LINEAR_GRAD && kind !== RENDER_KIND.RADIAL_GRAD
      && kind !== CONIC_GRAD_KIND) return false;

    const role = pickItemField(item, inner, 'role');
    if (role === 'form-control' || role === 'outline' || role === 'per-side-border') return false;
    let flagsRaw = pickItemField(item, inner, 'flags');
    if (flagsRaw === undefined) {
      const params = pickItemField(item, inner, 'aParams');
      flagsRaw = params ? params[3] : 0;
    }
    if (flagsRaw !== null && flagsRaw !== undefined && (typeof flagsRaw === 'object' || typeof flagsRaw === 'function')) return false;
    const flags = Math.max(0, Math.round(finiteNumber(flagsRaw, 0))) & 0x7ff;
    const guardMask = INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW
      | INSTANCE_FLAGS.OUTLINE | INSTANCE_FLAGS.FORM_CONTROL;
    if ((flags & guardMask) !== 0) return false;
    if (pickItemField(item, inner, 'outerShadow') === true || pickItemField(item, inner, 'insetShadow') === true) return false;
    const shadowObj = pickItemField(item, inner, 'shadow');
    if (shadowObj && typeof shadowObj === 'object') return false;
    if (pickItemField(item, inner, 'boxShadow') !== undefined || pickItemField(item, inner, 'boxShadows') !== undefined) return false;
    if (pickItemField(item, inner, 'outline') !== undefined || pickItemField(item, inner, 'outlines') !== undefined) return false;
    if (pickItemField(item, inner, 'formControl') !== undefined) return false;

    const posSizeRaw = pickItemField(item, inner, 'aPosSize');
    const rectRaw = pickItemField(item, inner, 'rect');
    let rw = 0;
    let rh = 0;
    if (posSizeRaw) {
      rw = posSizeRaw && typeof posSizeRaw.length === 'number' && posSizeRaw.length >= 4
        ? finiteNumber(posSizeRaw[2], 0) : 0;
      rh = posSizeRaw && typeof posSizeRaw.length === 'number' && posSizeRaw.length >= 4
        ? finiteNumber(posSizeRaw[3], 0) : 0;
    } else if (rectRaw && typeof rectRaw.length === 'number') {
      rw = finiteNumber(rectRaw[2], 0);
      rh = finiteNumber(rectRaw[3], 0);
    } else if (rectRaw && typeof rectRaw === 'object') {
      rw = finiteNumber(rectRaw.w !== undefined ? rectRaw.w : rectRaw.width, 0);
      rh = finiteNumber(rectRaw.h !== undefined ? rectRaw.h : rectRaw.height, 0);
    } else {
      const wRaw = pickItemField(item, inner, 'w');
      const hRaw = pickItemField(item, inner, 'h');
      rw = finiteNumber(wRaw !== undefined ? wRaw : pickItemField(item, inner, 'width'), 0);
      rh = finiteNumber(hRaw !== undefined ? hRaw : pickItemField(item, inner, 'height'), 0);
    }
    return rw > 0 && rh > 0;
  } catch (_e) {
    return false;
  }
}

// M584: mirrors the acceptance guardrails of the canonical per-side border
// color decomposition in `batch.mjs` (`normalizePerSideBorderColors` +
// `expandPerSideBorderSpecs`) without importing the normalizer, so the two
// modules stay independently loadable. A tuple is non-uniform only when at
// least one side is visibly different from another (fully transparent sides
// compare equal regardless of rgb); the item must also resolve a box-family
// kind, a positive rect, no shadow/outline/form-control carrier, and at
// least one side that is both visible-width and non-transparent — otherwise
// the batch expansion would be the identity and the repack a needless copy.
// Never throws; hostile getters degrade to false (direct fast path).
function planItemHasNonUniformBorderColors(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item) || ArrayBuffer.isView(item)) return false;
  try {
    const inner = item.fields && typeof item.fields === 'object' ? item.fields : null;
    const outerHas = ('borderColors' in item);
    const innerHas = inner !== null && ('borderColors' in inner);
    if (!outerHas && !innerHas) return false;
    const raw = pickItemField(item, inner, 'borderColors');
    if (!Array.isArray(raw) && !ArrayBuffer.isView(raw)) return false;
    if (raw.length < 4) return false;
    let fallback = [0, 0, 0, 0];
    const aBorderColorField = pickItemField(item, inner, 'aBorderColor');
    const singleRaw = aBorderColorField !== undefined ? aBorderColorField : pickItemField(item, inner, 'borderColor');
    if (singleRaw !== undefined) fallback = parseColor(singleRaw);
    const colors = new Array(4);
    for (let i = 0; i < 4; i += 1) {
      const entry = raw[i];
      if (entry === undefined || entry === null) {
        colors[i] = fallback.slice();
        continue;
      }
      try {
        colors[i] = parseColor(entry);
      } catch (_e) {
        colors[i] = fallback.slice();
      }
    }
    const c0 = colors[0];
    const firstVis = c0[3] > 0;
    const first0 = firstVis ? c0[0] : 0;
    const first1 = firstVis ? c0[1] : 0;
    const first2 = firstVis ? c0[2] : 0;
    const first3 = firstVis ? c0[3] : 0;
    let nonUniform = false;
    for (let i = 1; i < 4; i += 1) {
      const c = colors[i];
      const vis = c[3] > 0;
      if ((vis ? c[0] : 0) !== first0 || (vis ? c[1] : 0) !== first1
        || (vis ? c[2] : 0) !== first2 || (vis ? c[3] : 0) !== first3) {
        nonUniform = true;
        break;
      }
    }
    if (!nonUniform) return false;

    let kindRaw = pickItemField(item, inner, 'kind');
    if (kindRaw === undefined) {
      const params = pickItemField(item, inner, 'aParams');
      kindRaw = params ? params[0] : undefined;
    }
    const kind = kindRaw !== undefined ? Math.round(finiteNumber(kindRaw, RENDER_KIND.BOX)) : RENDER_KIND.BOX;
    if (kind !== RENDER_KIND.BOX && kind !== 0
      && kind !== RENDER_KIND.LINEAR_GRAD && kind !== RENDER_KIND.RADIAL_GRAD
      && kind !== CONIC_GRAD_KIND) return false;

    const role = pickItemField(item, inner, 'role');
    if (role === 'form-control' || role === 'outline' || role === 'per-side-border') return false;
    let flagsRaw = pickItemField(item, inner, 'flags');
    if (flagsRaw === undefined) {
      const params = pickItemField(item, inner, 'aParams');
      flagsRaw = params ? params[3] : 0;
    }
    if (flagsRaw !== null && flagsRaw !== undefined && (typeof flagsRaw === 'object' || typeof flagsRaw === 'function')) return false;
    const flags = Math.max(0, Math.round(finiteNumber(flagsRaw, 0))) & 0x7ff;
    const guardMask = INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW
      | INSTANCE_FLAGS.OUTLINE | INSTANCE_FLAGS.FORM_CONTROL;
    if ((flags & guardMask) !== 0) return false;
    if (pickItemField(item, inner, 'outerShadow') === true || pickItemField(item, inner, 'insetShadow') === true) return false;
    const shadowObj = pickItemField(item, inner, 'shadow');
    if (shadowObj && typeof shadowObj === 'object') return false;
    if (pickItemField(item, inner, 'boxShadow') !== undefined || pickItemField(item, inner, 'boxShadows') !== undefined) return false;
    if (pickItemField(item, inner, 'outline') !== undefined || pickItemField(item, inner, 'outlines') !== undefined) return false;
    if (pickItemField(item, inner, 'formControl') !== undefined) return false;

    const posSizeRaw = pickItemField(item, inner, 'aPosSize');
    const rectRaw = pickItemField(item, inner, 'rect');
    let rw = 0;
    let rh = 0;
    if (posSizeRaw) {
      rw = posSizeRaw && typeof posSizeRaw.length === 'number' && posSizeRaw.length >= 4
        ? finiteNumber(posSizeRaw[2], 0) : 0;
      rh = posSizeRaw && typeof posSizeRaw.length === 'number' && posSizeRaw.length >= 4
        ? finiteNumber(posSizeRaw[3], 0) : 0;
    } else if (rectRaw && typeof rectRaw.length === 'number') {
      rw = finiteNumber(rectRaw[2], 0);
      rh = finiteNumber(rectRaw[3], 0);
    } else if (rectRaw && typeof rectRaw === 'object') {
      rw = finiteNumber(rectRaw.w !== undefined ? rectRaw.w : rectRaw.width, 0);
      rh = finiteNumber(rectRaw.h !== undefined ? rectRaw.h : rectRaw.height, 0);
    } else {
      const wRaw = pickItemField(item, inner, 'w');
      const hRaw = pickItemField(item, inner, 'h');
      rw = finiteNumber(wRaw !== undefined ? wRaw : pickItemField(item, inner, 'width'), 0);
      rh = finiteNumber(hRaw !== undefined ? hRaw : pickItemField(item, inner, 'height'), 0);
    }
    if (!(rw > 0) || !(rh > 0)) return false;

    let widths = null;
    const rawWidths = pickItemField(item, inner, 'borderWidths');
    if (Array.isArray(rawWidths) || ArrayBuffer.isView(rawWidths)) {
      widths = [
        Math.max(0, finiteNumber(rawWidths[0], 0)),
        Math.max(0, finiteNumber(rawWidths[1], 0)),
        Math.max(0, finiteNumber(rawWidths[2], 0)),
        Math.max(0, finiteNumber(rawWidths[3], 0)),
      ];
    } else if (typeof rawWidths === 'number' && Number.isFinite(rawWidths)) {
      const v = Math.max(0, rawWidths);
      widths = [v, v, v, v];
    }
    if (widths === null) {
      const l0 = pickItemField(item, inner, 'borderWidthTop');
      const l1 = pickItemField(item, inner, 'borderWidthRight');
      const l2 = pickItemField(item, inner, 'borderWidthBottom');
      const l3 = pickItemField(item, inner, 'borderWidthLeft');
      if (l0 !== undefined || l1 !== undefined || l2 !== undefined || l3 !== undefined) {
        widths = [
          Math.max(0, finiteNumber(l0, 0)),
          Math.max(0, finiteNumber(l1, 0)),
          Math.max(0, finiteNumber(l2, 0)),
          Math.max(0, finiteNumber(l3, 0)),
        ];
      }
    }
    if (widths === null) {
      let scalar = pickItemField(item, inner, 'borderWidth');
      if (scalar === undefined) scalar = pickItemField(item, inner, 'border');
      if (Array.isArray(scalar)) scalar = scalar[0];
      if (scalar === undefined) {
        const extraNow = pickItemField(item, inner, 'extra');
        const extraRaw = extraNow !== undefined ? extraNow : pickItemField(item, inner, 'aExtra');
        const slot = (kind === RENDER_KIND.LINEAR_GRAD || kind === CONIC_GRAD_KIND) ? 3 : 0;
        if (extraRaw && typeof extraRaw.length === 'number' && extraRaw.length > slot) scalar = extraRaw[slot];
      }
      const v = Math.max(0, finiteNumber(scalar, 0));
      widths = [v, v, v, v];
    }
    for (let i = 0; i < 4; i += 1) {
      if (widths[i] > 0 && colors[i][3] > 0) return true;
    }
    return false;
  } catch (_e) {
    return false;
  }
}

// True when expanding this item would yield more than one instance. The
// expansion guardrails (box-shadow carriers, transparent fills, missing
// rects) live in expandGlyphTextShadowSpecs, so a non-expanding item keeps
// returning false here and never forces a needless repack.
// M900: true when a plan item declares a conic gradient that still needs
// packing — either the numeric CONTRACT_KIND.CONIC_GRAD kind (10) or a
// `gradient` object whose kind carrier (kind/type/gradientType, mirroring
// the M854/M709 carrier set) reads 'conic' — with no pre-interned stopBase.
// The carrier sniff is defensive only (hostile getters -> false); the real
// geometry/stops normalization lives in batch.createInstanceFields. A conic
// item whose gradient already carries stopBase is considered packed and
// keeps the direct path.
function planItemHasConicGradient(item) {
  if (!item || typeof item !== 'object') return false;
  try {
    const inner = item.fields && typeof item.fields === 'object' ? item.fields : null;
    const kind = pickItemField(item, inner, 'kind');
    const gradient = pickItemField(item, inner, 'gradient');
    const gradObj = gradient && typeof gradient === 'object' && !Array.isArray(gradient) && !ArrayBuffer.isView(gradient)
      ? gradient : null;
    // A pre-interned stopBase on either carrier means stops are already
    // packed; the numeric-kind path below must honor it too (a kind-10 item
    // carrying an interned gradient must not force a repack).
    if (pickItemField(item, inner, 'stopBase') !== undefined) return false;
    if (gradObj && gradObj.stopBase !== undefined) return false;
    if (kind !== undefined && (kind === 'conic'
      || (typeof kind === 'string' && kind.trim().toLowerCase() === 'conic')
      || Math.round(finiteNumber(kind, NaN)) === CONIC_GRAD_KIND)) return true;
    if (gradObj) {
      if (typeof gradObj.kind === 'string' && gradObj.kind.trim().toLowerCase() === 'conic') return true;
      if (typeof gradObj.type === 'string' && gradObj.type.trim().toLowerCase() === 'conic') return true;
      if (typeof gradObj.gradientType === 'string' && gradObj.gradientType.trim().toLowerCase() === 'conic') return true;
    }
    return false;
  } catch (_e) {
    return false;
  }
}

// M820: a GLYPH plan item carrying a textGradient source must go through
// the repack path so createInstanceFields interns its stops and stamps
// GLYPH_GRADIENT_FILL (mirrors the text-shadow/box-shadow repack triggers).
function planItemHasGlyphGradient(item) {
  if (!item || typeof item !== 'object') return false;
  try {
    const inner = item.fields && typeof item.fields === 'object' ? item.fields : null;
    const tg = item.textGradient !== undefined ? item.textGradient : (inner ? inner.textGradient : undefined);
    if (tg === undefined || tg === null) return false;
    const kind = item.kind !== undefined ? Math.round(finiteNumber(item.kind, RENDER_KIND.BOX)) : RENDER_KIND.BOX;
    return kind === RENDER_KIND.GLYPH;
  } catch (_e) { return false; }
}
// M1015: a GLYPH plan item carrying a paintable text stroke (`textStroke`
// box, outer or fields-nested, or the flat strokeWidth/strokeColor aliases)
// must go through the repack path so createInstanceFields stamps the
// GLYPH_STROKE bit with aExtra=[strokeWidthPx, sdfRadiusPx, 0, 0] (CSS px)
// and aBorderColor=stroke color, exactly as the shader's stroke branch
// expects. The legacy M520 packed buffer is written verbatim (kind/flags/
// extra slots only) and drops the stroke declaration entirely — a hollow
// .title-outline glyph (color alpha 0) then uploads an invisible plain
// instance with no stroke at all. Guardrail lives in
// normalizeTextStrokeSpec (GLYPH-only, finite positive width, alpha>0
// color, never throws), so stroke-free / unpaintable items keep the
// direct path byte-identically (mirrors expandGlyphTextShadowSpecs being
// the length>1 trigger for visible fills via planItemHasTextShadow).
function planItemHasTextStroke(item) {
  if (!item || typeof item !== 'object') return false;
  try {
    return normalizeTextStrokeSpec(item) !== null;
  } catch (_e) {
    return false;
  }
}

function planItemHasTextShadow(item) {
  if (!item || typeof item !== 'object') return false;
  try {
    // M923 R2 (rev-m923-rc07 P2-2): expandGlyphTextShadowSpecs now also
    // splits stroke-only specs ([hollow stroke copy, fill]), so this
    // trigger covers stroke-only repack too: a packed-once stroked glyph
    // item must enter `_repackLegacyPlanItems` to gain its explicit
    // stroke-before-fill instance pair. Already-hollow / stroke-free
    // items still expand to identity (length 1) and keep the direct path
    // (hollow paintable strokes canonicalize via planItemHasTextStroke).
    // M837: cheap own/prototype pre-check (no allocation) — without any
    // text-shadow/stroke carrier the expander is the identity element.
    if (!hasTextShadowCarrier(item)) return false;
    return expandGlyphTextShadowSpecs(item).length > 1;
  } catch (_e) {
    return false;
  }
}

function hasTextShadowCarrier(item) {
  if ('textShadow' in item || 'textShadows' in item || 'textStroke' in item
    || 'strokeWidth' in item || 'strokeColor' in item) return true;
  const inner = item.fields && typeof item.fields === 'object' ? item.fields : null;
  if (inner !== null && ('textShadow' in inner || 'textShadows' in inner || 'textStroke' in inner
    || 'strokeWidth' in inner || 'strokeColor' in inner)) return true;
  return false;
}

function planItemHasBoxShadow(item) {
  if (!item || typeof item !== 'object') return false;
  try {
    if (!('boxShadow' in item || 'boxShadows' in item || (item.fields && typeof item.fields === 'object'
      && ('boxShadow' in item.fields || 'boxShadows' in item.fields)))) return false;
    return expandBoxShadowSpecs(item).length > 1;
  } catch (_e) {
    return false;
  }
}

// M852: a plan item carrying a paintable CSS outline (an `outline`
// object/string/tuple or flat outlineWidths, or a pure `role: 'outline'`
// band item with width/offset in extra/aExtra) must go through the repack
// path so `_repackLegacyPlanItems` expands it into an OUTLINE band instance
// + fill instead of silently dropping the declaration. The expansion
// guardrail (style/width/color validity) lives in expandOutlineSpecs, so
// a non-painting outline (none/hidden/non-solid/zero-width/transparent)
// keeps returning false and never forces a needless repack. A pure
// role:'outline' item itself never expands; it repacks only when its
// packed slots lack the OUTLINE bit (checked here via the flag word).
function planItemHasOutline(item) {
  if (!item || typeof item !== 'object') return false;
  try {
    const innerProbe = item.fields && typeof item.fields === 'object' ? item.fields : null;
    const hasProbe = 'outline' in item || 'outlines' in item || 'outlineWidth' in item
      || 'outlineColor' in item || 'outlineOffset' in item || 'outlineStyle' in item
      || (innerProbe !== null && ('outline' in innerProbe || 'outlines' in innerProbe
        || 'outlineWidth' in innerProbe || 'outlineColor' in innerProbe
        || 'outlineOffset' in innerProbe || 'outlineStyle' in innerProbe));
    if (hasProbe && expandOutlineSpecs(item).length > 1) return true;
    const inner = item.fields && typeof item.fields === 'object' ? item.fields : null;
    const role = item.role !== undefined ? item.role : (inner ? inner.role : undefined);
    if (role !== 'outline') return false;
    const flags = Math.round(finiteNumber(item.flags, 0));
    if ((flags & INSTANCE_FLAGS.OUTLINE) !== 0) return false;
    const flagsInner = inner && inner.flags !== undefined ? Math.round(finiteNumber(inner.flags, 0)) : 0;
    if ((flagsInner & INSTANCE_FLAGS.OUTLINE) !== 0) return false;
    return true;
  } catch (_e) {
    return false;
  }
}

// M873: a plan item carrying a native form-control declaration
// (`formControl` object/tuple or flat accent aliases) must go through
// the repack path so it expands into pure FORM_CONTROL primitives
// (range track+thumb, checkbox, radio) instead of painting as a plain
// BOX fill. The expansion guardrail lives in expandFormControlSpecs, so
// a non-painting declaration keeps returning false. A pure
// `role: 'form-control'` primitive item never expands; it repacks only
// when its packed slots lack the FORM_CONTROL bit (flag-word check,
// mirroring planItemHasOutline). Render-plan hook (documented in
// batch.mjs): emit either a control-box item carrying `formControl`, or
// pure primitives with role 'form-control', extra [mode, slot1, slot2,
// slot3], color=base, borderColor=accent/mark.
function planItemHasFormControl(item) {
  if (!item || typeof item !== 'object') return false;
  try {
    const ex = expandFormControlSpecs(item);
    if (ex.length > 1) return true;
    // Single-instance expansions (checkbox/radio) replace the control-box
    // item with one pure primitive copy rather than returning it verbatim;
    // identity expansion (ex[0] === item) is a pure primitive or a
    // non-painting declaration and falls through to the flag-word check.
    if (ex.length === 1 && ex[0] !== item && ex[0] && ex[0].role === 'form-control') return true;
    const inner = item.fields && typeof item.fields === 'object' ? item.fields : null;
    const role = item.role !== undefined ? item.role : (inner ? inner.role : undefined);
    if (role !== 'form-control') return false;
    const flags = Math.round(finiteNumber(item.flags, 0));
    if ((flags & INSTANCE_FLAGS.FORM_CONTROL) !== 0) return false;
    const flagsInner = inner && inner.flags !== undefined ? Math.round(finiteNumber(inner.flags, 0)) : 0;
    if ((flagsInner & INSTANCE_FLAGS.FORM_CONTROL) !== 0) return false;
    return true;
  } catch (_e) {
    return false;
  }
}

// M788 R2 (rev-m788-r1 P2-1): nearest-ancestor clip propagation across
// the flat plan item list. The air-runtime walker emits items in tree
// pre-order (an ancestor always precedes its descendants) but stamps no
// inherited resolvedClipPath on descendant items, so the repack sweep
// below threads the active ancestor shape onto later plain descendants.
// Approximation, documented: the active frame pops when an item's rect
// is disjoint from the clip rect (the next painted subtree has begun),
// an item's own resolved shape replaces the inherited one (nested-clip
// intersection stays the multi-clip follow-up), symbolic-only clipPath
// signals and explicit prepacked slots clear the frame (their geometry
// cannot be re-interned here), and items carrying either are never
// stamped. True tree inheritance belongs in the walker (follow-up).
// M51: shared scratch for planItemClipSignal (callers consume the fields
// synchronously before the next call) so the per-item sweep allocates no
// signal objects.
const CLIP_SIGNAL_SCRATCH = { shape: null, hasSignal: false, hasSlot: false };

function planItemClipSignal(item) {
  const out = CLIP_SIGNAL_SCRATCH;
  out.shape = null;
  out.hasSignal = false;
  out.hasSlot = false;
  if (!item || typeof item !== 'object') return out;
  try {
    const inner = item.fields && typeof item.fields === 'object' ? item.fields : null;
    const shape = pickItemField(item, inner, 'resolvedClipPath');
    if (shape !== undefined && shape !== null) { out.shape = shape; out.hasSignal = true; }
    const slotRaw = pickItemField(item, inner, 'clipSlot');
    const slot = slotRaw !== undefined ? slotRaw : pickItemField(item, inner, 'clipHandle');
    if (typeof slot === 'number' && Number.isFinite(slot) && Math.round(slot) >= 0) out.hasSlot = true;
    const symbolic = pickItemField(item, inner, 'clipPath');
    if (symbolic !== undefined && symbolic !== null) out.hasSignal = true;
    return out;
  } catch (_e) {
    return out;
  }
}

function planItemClipRect(item) {
  const read = (value) => {
    if (!value || typeof value !== 'object') return null;
    if (typeof value.length === 'number' && value.length >= 4) {
      const r = [Number(value[0]), Number(value[1]), Number(value[2]), Number(value[3])];
      return r.every(Number.isFinite) ? r : null;
    }
    const r = [
      Number(value.x !== undefined ? value.x : value.left),
      Number(value.y !== undefined ? value.y : value.top),
      Number(value.w !== undefined ? value.w : (value.width !== undefined ? value.width : 0)),
      Number(value.h !== undefined ? value.h : (value.height !== undefined ? value.height : 0)),
    ];
    return r.every(Number.isFinite) ? r : null;
  };
  try {
    const inner = item && item.fields && typeof item.fields === 'object' ? item.fields : null;
    return read(item && item.clipBox) || read(inner && inner.clipBox)
      || read(item && item.rect) || read(inner && inner.rect);
  } catch (_e) {
    return null;
  }
}

function rectsOverlap(a, b) {
  if (!a || !b) return false;
  return a[0] <= b[0] + b[2] && b[0] <= a[0] + a[2] && a[1] <= b[1] + b[3] && b[1] <= a[1] + a[3];
}

function planItemInheritedClipShapesLegacy(items) {
  const inherited = new Map();
  const stack = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const signal = planItemClipSignal(item);
    if (!signal.hasSignal && !signal.hasSlot) {
      // M51: only an active clip frame can inherit; skip the rect probe
      // (and its array) while the stack is empty.
      if (stack.length > 0) {
        const rect = planItemClipRect(item);
        while (stack.length > 0 && rect && !rectsOverlap(rect, stack[stack.length - 1].rect)) stack.pop();
        if (rect && stack.length > 0) inherited.set(i, stack[stack.length - 1].shape);
      }
    }
    if (signal.shape !== null) {
      stack.push({ shape: signal.shape, rect: planItemClipRect(item) || [0, 0, 0, 0] });
    } else if (signal.hasSignal || signal.hasSlot) {
      stack.length = 0;
    }
  }
  return inherited;
}

// M1415: tree-ancestry helpers. buildRenderPlan publishes `nodeParentIds`
// (child nodeId -> parent nodeId) and `nodeClipShapes` (clip-owner nodeId ->
// resolvedClipPath) when a plan declares resolved clip-path geometry. The
// renderer resolves inherited clips through that real DOM ancestry so:
//  - a sliced draw view (which may not contain the ancestor item) still
//    clips descendants identically to the unsliced plan;
//  - overlapping fixed siblings never inherit an unrelated clip
//    (the old bbox/paint-order heuristic is only the synthetic fallback for
//    hand-built plans without tree metadata or items without a nodeId).
function planItemNodeId(item) {
  if (!item || typeof item !== 'object') return -1;
  try {
    const inner = item.fields && typeof item.fields === 'object' && !Array.isArray(item.fields) ? item.fields : null;
    const raw = item.nodeId !== undefined ? item.nodeId : (inner ? inner.nodeId : undefined);
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return raw;
    if (typeof raw === 'string' && raw !== '') {
      const n = Number(raw);
      if (Number.isInteger(n) && n >= 0) return n;
    }
  } catch (_e) { /* fall through */ }
  return -1;
}

function lookupAncestryMap(map, key) {
  if (map === null || map === undefined) return undefined;
  try {
    if (typeof map.get === 'function') return map.get(key);
    if (typeof map !== 'object') return undefined;
    if (Object.prototype.hasOwnProperty.call(map, key)) return map[key];
    const asString = String(key);
    if (Object.prototype.hasOwnProperty.call(map, asString)) return map[asString];
    if (typeof key === 'string') {
      const asNumber = Number(key);
      if (Number.isInteger(asNumber) && Object.prototype.hasOwnProperty.call(map, asNumber)) return map[asNumber];
    }
  } catch (_e) { /* hostile map: treat as absent */ }
  return undefined;
}

function normalizeClipAncestry(source) {
  if (!source || typeof source !== 'object' || ArrayBuffer.isView(source) || Array.isArray(source)) return null;
  let parents = null;
  let shapes = null;
  try {
    parents = source.nodeParentIds !== undefined && source.nodeParentIds !== null ? source.nodeParentIds : null;
    shapes = source.nodeClipShapes !== undefined && source.nodeClipShapes !== null ? source.nodeClipShapes : null;
  } catch (_e) {
    return null;
  }
  if (parents === null && shapes === null) return null;
  return { nodeParentIds: parents, nodeClipShapes: shapes };
}

function makeClipAncestrySlot() {
  return { nodeParentIds: null, nodeClipShapes: null };
}

function fillClipAncestrySlot(slot, source) {
  if (!source || typeof source !== 'object' || ArrayBuffer.isView(source) || Array.isArray(source)) return null;
  let parents = null;
  let shapes = null;
  try {
    parents = source.nodeParentIds !== undefined && source.nodeParentIds !== null ? source.nodeParentIds : null;
    shapes = source.nodeClipShapes !== undefined && source.nodeClipShapes !== null ? source.nodeClipShapes : null;
  } catch (_e) {
    return null;
  }
  if (parents === null && shapes === null) return null;
  slot.nodeParentIds = parents;
  slot.nodeClipShapes = shapes;
  return slot;
}

function resolvePlanClipAncestryReused(out, s0, s1, s2, s3) {
  return fillClipAncestrySlot(out[0], s0)
    || fillClipAncestrySlot(out[1], s1)
    || fillClipAncestrySlot(out[2], s2)
    || fillClipAncestrySlot(out[3], s3);
}

function resolveTreeClipShape(nodeId, ancestry) {
  if (!ancestry || typeof nodeId !== 'number' || !Number.isInteger(nodeId) || nodeId < 0) return null;
  let current = nodeId;
  for (let depth = 0; depth < 2048; depth += 1) {
    const shape = lookupAncestryMap(ancestry.nodeClipShapes, current);
    if (shape !== undefined && shape !== null && typeof shape === 'object') return shape;
    const parent = lookupAncestryMap(ancestry.nodeParentIds, current);
    if (parent === undefined || parent === null || parent === -1 || parent === '-1') return null;
    if (typeof parent !== 'number' && typeof parent !== 'string') return null;
    const next = typeof parent === 'string' && /^-?\d+$/.test(parent) ? Number(parent) : parent;
    if (next === current) return null;
    current = next;
  }
  return null;
}

function planItemInheritsTreeClip(item, ancestry) {
  if (!ancestry || !item || typeof item !== 'object') return false;
  const signal = planItemClipSignal(item);
  if (signal.shape !== null || signal.hasSignal || signal.hasSlot) return false;
  const nodeId = planItemNodeId(item);
  if (nodeId < 0) return false;
  return Boolean(resolveTreeClipShape(nodeId, ancestry));
}

function planItemInheritedClipShapes(items, ancestry) {
  if (!ancestry) return planItemInheritedClipShapesLegacy(items);
  const inherited = new Map();
  let legacy = null;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const signal = planItemClipSignal(item);
    if (signal.shape !== null || signal.hasSignal || signal.hasSlot) continue;
    const nodeId = planItemNodeId(item);
    if (nodeId >= 0) {
      const shape = resolveTreeClipShape(nodeId, ancestry);
      if (shape) inherited.set(i, shape);
    } else {
      // Synthetic item without a nodeId: geometry containment fallback only.
      // Computed lazily so all-nodeId plans skip the legacy paint-order scan.
      if (legacy === null) legacy = planItemInheritedClipShapesLegacy(items);
      if (legacy.has(i)) inherited.set(i, legacy.get(i));
    }
  }
  return inherited;
}

function withInheritedClip(item, shape) {
  if (!item || typeof item !== 'object' || Array.isArray(item) || ArrayBuffer.isView(item)) return item;
  try {
    if (item.fields && typeof item.fields === 'object' && !Array.isArray(item.fields)) {
      return { ...item, fields: { ...item.fields, resolvedClipPath: shape } };
    }
    return { ...item, resolvedClipPath: shape };
  } catch (_e) {
    return item;
  }
}

// M788: a plan item carrying a concrete resolvedClipPath must go through
// the repack path so its shape is interned (or fail-closed dropped) by
// writeRenderInstance instead of being silently ignored.
function planItemHasResolvedClip(item) {
  if (!item || typeof item !== 'object') return false;
  try {
    if (Object.prototype.hasOwnProperty.call(item, 'resolvedClipPath')
      && item.resolvedClipPath !== undefined && item.resolvedClipPath !== null) return true;
    const inner = item.fields && typeof item.fields === 'object' ? item.fields : null;
    return Boolean(inner && Object.prototype.hasOwnProperty.call(inner, 'resolvedClipPath')
      && inner.resolvedClipPath !== undefined && inner.resolvedClipPath !== null);
  } catch (_e) {
    return false;
  }
}

function applyContextStateDiff(self, saved, gl, live) {
  // M1221: keep BLEND cap restore in finally even when a diff setter throws.
  try {
    const savedVao = saved.vao !== undefined ? saved.vao : null;
    if (live.vao !== savedVao && typeof gl.bindVertexArray === 'function') {
      gl.bindVertexArray(savedVao);
    }
    self._vaoBoundThisFrame = false;
    if (typeof gl.bindBuffer === 'function') {
      const arrayBufferTarget = gl.ARRAY_BUFFER !== undefined ? gl.ARRAY_BUFFER : 0x8892;
      gl.bindBuffer(arrayBufferTarget, saved.arrayBuffer !== undefined ? saved.arrayBuffer : null);
      if (saved.vao !== undefined && saved.vao !== null && saved.vao === self.vao
        && saved.elementArrayBuffer !== undefined && typeof gl.ELEMENT_ARRAY_BUFFER === 'number') {
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, saved.elementArrayBuffer);
      }
    }
    const texture0Enum = gl.TEXTURE0 !== undefined ? gl.TEXTURE0 : GL.TEXTURE0;
    if (typeof gl.activeTexture === 'function' && typeof gl.bindTexture === 'function') {
      const target2d = gl.TEXTURE_2D !== undefined ? gl.TEXTURE_2D : GL.TEXTURE_2D;
      const savedTextures = saved.textures || {};
      let currentActive = live.activeTexture;
      let boundAnyUnit = false;
      try {
        for (let i = 0; i < AIR_TEXTURE_UNITS.length; i += 1) {
          const unit = AIR_TEXTURE_UNITS[i];
          const targetTexture = savedTextures[unit];
          if (targetTexture === undefined || live.textures[i] === targetTexture) continue;
          const unitEnum = texture0Enum + unit;
          if (currentActive !== unitEnum) {
            gl.activeTexture(unitEnum);
            currentActive = unitEnum;
          }
          boundAnyUnit = true;
          gl.bindTexture(target2d, targetTexture);
        }
      } finally {
        // M1298: restore saved ACTIVE_TEXTURE last whenever any unit bind ran
        // (or ACTIVE_TEXTURE itself drifted); skip only when nothing touched it.
        const savedActive = saved.activeTexture !== undefined && saved.activeTexture !== null ? saved.activeTexture : texture0Enum;
        if (boundAnyUnit || currentActive !== savedActive) {
          gl.activeTexture(savedActive);
        }
      }
    }
    const savedProgram = saved.program !== undefined ? saved.program : null;
    if (typeof gl.useProgram === 'function') {
      if (live.program !== savedProgram) gl.useProgram(savedProgram);
      self._frameProgram = savedProgram;
    }
    if (saved.framebuffer !== undefined || saved.readFramebuffer !== undefined || saved.drawFramebuffer !== undefined) {
      if (typeof gl.bindFramebuffer === 'function') {
        if (saved.framebuffer !== undefined) {
          if (live.drawFramebuffer === undefined || live.readFramebuffer === undefined
            || live.drawFramebuffer !== saved.framebuffer || live.readFramebuffer !== saved.framebuffer) {
            const framebufferTarget = gl.FRAMEBUFFER !== undefined ? gl.FRAMEBUFFER : 0x8d40;
            gl.bindFramebuffer(framebufferTarget, saved.framebuffer);
          }
        } else {
          const readTarget = gl.READ_FRAMEBUFFER !== undefined ? gl.READ_FRAMEBUFFER : 0x8ca8;
          const drawTarget = gl.DRAW_FRAMEBUFFER !== undefined ? gl.DRAW_FRAMEBUFFER : 0x8ca9;
          if (saved.readFramebuffer !== undefined
            && (live.readFramebuffer === undefined || live.readFramebuffer !== saved.readFramebuffer)) {
            gl.bindFramebuffer(readTarget, saved.readFramebuffer);
          }
          if (saved.drawFramebuffer !== undefined
            && (live.drawFramebuffer === undefined || live.drawFramebuffer !== saved.drawFramebuffer)) {
            gl.bindFramebuffer(drawTarget, saved.drawFramebuffer);
          }
        }
      }
    }
    if (saved.viewport && typeof gl.viewport === 'function' && !sameSavedQuad(saved.viewport, live.viewport)) {
      gl.viewport(saved.viewport[0], saved.viewport[1], saved.viewport[2], saved.viewport[3]);
    }
    if (saved.colorMask && typeof gl.colorMask === 'function' && !sameSavedQuad(saved.colorMask, live.colorMask)) {
      gl.colorMask(saved.colorMask[0], saved.colorMask[1], saved.colorMask[2], saved.colorMask[3]);
    }
    if (saved.clearColor && typeof gl.clearColor === 'function' && !sameSavedQuad(saved.clearColor, live.clearColor)) {
      gl.clearColor(saved.clearColor[0], saved.clearColor[1], saved.clearColor[2], saved.clearColor[3]);
    }
    const blendOne = gl.ONE !== undefined ? gl.ONE : GL.ONE;
    const blendZero = gl.ZERO !== undefined ? gl.ZERO : GL.ZERO;
    const srcRGB = saved.blendSrc !== undefined && saved.blendSrc !== null ? saved.blendSrc : blendOne;
    const dstRGB = saved.blendDst !== undefined && saved.blendDst !== null ? saved.blendDst : blendZero;
    const srcAlpha = saved.blendSrcAlpha !== undefined && saved.blendSrcAlpha !== null ? saved.blendSrcAlpha : srcRGB;
    const dstAlpha = saved.blendDstAlpha !== undefined && saved.blendDstAlpha !== null ? saved.blendDstAlpha : dstRGB;
    const blendFactorsMatch = live.blend[0] === srcRGB && live.blend[1] === dstRGB
      && live.blend[2] === srcAlpha && live.blend[3] === dstAlpha;
    if (!blendFactorsMatch) {
      if (typeof gl.blendFuncSeparate === 'function') {
        gl.blendFuncSeparate(srcRGB, dstRGB, srcAlpha, dstAlpha);
      } else if (typeof gl.blendFunc === 'function') {
        gl.blendFunc(srcRGB, dstRGB);
      }
    }
    const funcAdd = gl.FUNC_ADD !== undefined ? gl.FUNC_ADD : GL.FUNC_ADD;
    const eqRGB = saved.blendEquation !== undefined && saved.blendEquation !== null ? saved.blendEquation : funcAdd;
    const eqAlpha = saved.blendEquationAlpha !== undefined && saved.blendEquationAlpha !== null ? saved.blendEquationAlpha : eqRGB;
    if (live.blend[4] !== eqRGB || live.blend[5] !== eqAlpha) {
      if (typeof gl.blendEquationSeparate === 'function') {
        gl.blendEquationSeparate(eqRGB, eqAlpha);
      } else if (typeof gl.blendEquation === 'function') {
        gl.blendEquation(eqRGB);
      }
    }
    if (saved.blendColor && typeof gl.blendColor === 'function' && !sameSavedQuad(saved.blendColor, live.blendColor)) {
      gl.blendColor(saved.blendColor[0], saved.blendColor[1], saved.blendColor[2], saved.blendColor[3]);
    }
    if (saved.scissorBox && typeof gl.scissor === 'function' && !sameSavedQuad(saved.scissorBox, live.scissorBox)) {
      gl.scissor(saved.scissorBox[0], saved.scissorBox[1], saved.scissorBox[2], saved.scissorBox[3]);
    }
    if (saved.depthMask !== undefined && saved.depthMask !== null && typeof gl.depthMask === 'function'
      && (live.depthMask === undefined || live.depthMask !== Boolean(saved.depthMask))) {
      gl.depthMask(Boolean(saved.depthMask));
    }
    if (saved.depthFunc !== undefined && saved.depthFunc !== null && typeof gl.depthFunc === 'function'
      && (live.depthFunc === undefined || live.depthFunc !== saved.depthFunc)) {
      gl.depthFunc(saved.depthFunc);
    }
    if (saved.cullFaceMode !== undefined && saved.cullFaceMode !== null && typeof gl.cullFace === 'function'
      && (live.cullFaceMode === undefined || live.cullFaceMode !== saved.cullFaceMode)) {
      gl.cullFace(saved.cullFaceMode);
    }
    if (saved.frontFace !== undefined && saved.frontFace !== null && typeof gl.frontFace === 'function'
      && (live.frontFace === undefined || live.frontFace !== saved.frontFace)) {
      gl.frontFace(saved.frontFace);
    }
    if (saved.caps && typeof gl.enable === 'function' && typeof gl.disable === 'function') {
      for (let i = 0; i < CONTEXT_CAP_NAMES.length; i += 1) {
        const name = CONTEXT_CAP_NAMES[i];
        if (name === 'BLEND') continue;
        if (saved.caps[name] === undefined) continue;
        if (live.caps && live.caps[name] === Boolean(saved.caps[name])) continue;
        const capEnum = resolveContextCapEnum(gl, name);
        if (saved.caps[name]) gl.enable(capEnum);
        else gl.disable(capEnum);
      }
    }
  } finally {
    self._restoreBlendCap(saved, gl);
  }
}

export class WebGL2InstancedRenderer {
  constructor(options = {}) {
    const gl = assertWebGL2(options.gl);
    this.gl = gl;
    // M1447: shared per-context ARRAY_BUFFER bind cache (gpu-uploader).
    this._glStateCache = sharedGlStateCacheFor(gl);
    this.dpr = options.dpr !== undefined ? Number(options.dpr) : 1;
    if (!Number.isFinite(this.dpr) || this.dpr <= 0) throw new RangeError('createWebGL2Renderer: dpr must be a positive finite number');
    const defaultW = gl.drawingBufferWidth ? gl.drawingBufferWidth / this.dpr : 800;
    const defaultH = gl.drawingBufferHeight ? gl.drawingBufferHeight / this.dpr : 600;
    this.width = options.width !== undefined ? Number(options.width) : defaultW;
    this.height = options.height !== undefined ? Number(options.height) : defaultH;
    if (!Number.isFinite(this.width) || this.width <= 0 || !Number.isFinite(this.height) || this.height <= 0) {
      throw new RangeError('createWebGL2Renderer: width and height must be positive finite numbers');
    }
    this._updatePixelSize();

    this._now = typeof options.now === 'function' ? options.now : null;
    this._frameIndex = 0;
    this._hasBegunOnce = false;
    this._inFrame = false;
    this._disposed = false;
    this._stateReadyThisFrame = false;
    this._savedState = null;
    this._startFrameSnapshotReuse = null;
    this._externalGlState = null;
    // M1077 P1-1: monotonic stamp recording snapshot recency. _startFrame
    // stamps _savedState; captureExternalGlState/_snapshotExternalGlState
    // stamp _externalGlState. _restoreContextState prefers the NEWER of the
    // two, so a persistent external mirror that boot has stopped refreshing
    // (canvas2d auto-flip, stand-alone renderer use) can never resurrect
    // stale viewport/blend/caps over the current frame's entry state.
    this._glSnapshotSeq = 0;
    // M989: set once a stand-alone drawPlan opened the implicit frame via
    // _startFrame. Such frames restore per drawPlan call (see drawPlan);
    // an explicit beginFrame frame clears it and restores only at endFrame
    // (boot brackets its own game drain meanwhile).
    this._drawPlanOpenedFrame = false;
    this._scissorOn = false;
    // M1478: effective scissor rect (GL bottom-left origin) last applied by
    // _applyBatchScissor, tracked for draw reason attribution without
    // getParameter queries.
    this._scissorX = 0;
    this._scissorY = 0;
    this._scissorW = 0;
    this._scissorH = 0;
    // Offscreen render target override (group-FBO content draw). Null for
    // normal frames, which always bind the default framebuffer (M1390).
    this._frameTarget = null;

    this._textures = options.textures !== undefined ? options.textures : options.textureBindings;
    this._textureBindings = options.textureBindings !== undefined ? options.textureBindings : options.textures;
    this._missingTexturePolicy = options.missingTexturePolicy === 'skip' ? 'skip' : 'throw';
    this._boundPlan = null;
    this._boundPacked = null;
    this._frameTextures = null;
    this._frameTextureBindings = null;
    this._frameGradTable = undefined;
    this._frameClipTable = undefined;
    this._clipScrollX = 0;
    this._clipScrollY = 0;

    // M10: exact capacity sizing — no power-of-two rounding here; the
    // gpu-uploader instance uploader owns the VBO store and grows it to the
    // exact instance count needed (plus its ramp) while retaining the handle.
    this._gpuCapacityInstances = Math.max(1, Math.floor(Number(options.initialCapacity) || 256));
    this.instanceBufferBytes = this._gpuCapacityInstances * INSTANCE_STRIDE_BYTES;

    this.batcher = options.batcher instanceof RenderBatcher
      ? options.batcher
      : new RenderBatcher({ initialCapacity: this._gpuCapacityInstances });

    // prelinkedBuiltinProgram contract: caller guarantees options.program was
    // compiled and linked from unmodified MAIN_VERTEX_SHADER / MAIN_FRAGMENT_SHADER.
    const prelinkedBuiltinProgram = Boolean(
      options.program
      && options.prelinkedBuiltinProgram === true
      && !options.vertexShader
      && !options.fragmentShader,
    );
    const prelinkedOwnership = prelinkedBuiltinProgram
      && options.prelinkedOwnership
      && typeof options.prelinkedOwnership === 'object'
      ? options.prelinkedOwnership
      : null;
    const deferredHandleCandidate = options && typeof options === 'object'
      ? options[DEFERRED_PROGRAM_HANDLE_KEY]
      : null;
    const deferredBuiltinHandle = deferredHandleCandidate
      && !options.program
      && !options.vertexShader
      && !options.fragmentShader
      ? deferredHandleCandidate
      : null;
    this._deferredProgramHandle = deferredBuiltinHandle;
    this._deferredProgramStartedAtMs = deferredBuiltinHandle ? Date.now() : null;
    this._deferredProgramFailure = null;
    this._prelinkedOwnership = deferredBuiltinHandle ? null : prelinkedOwnership;
    this._ownsProgram = deferredBuiltinHandle ? true : (prelinkedBuiltinProgram || !options.program);
    this._builtinShaderClipActive = Boolean(deferredBuiltinHandle)
      || prelinkedBuiltinProgram
      || (!options.program && !options.vertexShader && !options.fragmentShader);
    if (deferredBuiltinHandle) {
      this.program = null;
      this._uniforms = null;
    } else {
      this.program = options.program || compileShaderProgram(
        gl,
        options.vertexShader || MAIN_VERTEX_SHADER,
        options.fragmentShader || MAIN_FRAGMENT_SHADER,
      );
      this._uniforms = collectBuiltinUniformLocations(gl, this.program);
    }

    this._gradStatesByData = new WeakMap();
    this._gradStateList = [];
    this._clipStatesByData = new WeakMap();
    this._clipStateList = [];
    this._foreignUniforms = new WeakMap();
    this._defaultGradTexture = this._createDefaultGradTexture();
    this._defaultClipTexture = this._createDefaultClipTexture();

    this.vao = gl.createVertexArray();
    this.quadBuffer = gl.createBuffer();
    this.instanceBuffer = gl.createBuffer();
    // M10: the instance VBO store (initial allocation, retained-handle growth,
    // dirty-range merge + bufferSubData) lives in gpu-uploader's instance
    // uploader; the renderer only reads its staging mirror for dirty detection.
    this._instanceUploader = createInstanceBufferUploader(gl, {
      buffer: this.instanceBuffer,
      stateCache: this._glStateCache,
      capacityInstances: this._gpuCapacityInstances,
      strideBytes: INSTANCE_STRIDE_BYTES,
      mergeGapBytes: INSTANCE_UPLOAD_MERGE_GAP_BYTES,
      alignBytes: INSTANCE_UPLOAD_ALIGN_BYTES,
    });
    this.instanceBufferBytes = this._instanceUploader.byteLength;
    this._setupVao();
    this._vaoBound = false;

    this._stats = makeEmptyFrameStats(0, this.instanceBufferBytes, Boolean(this._now));
    this._lastFrameViews = [
      makeEmptyFrameStats(0, this.instanceBufferBytes, Boolean(this._now)),
      makeEmptyFrameStats(0, this.instanceBufferBytes, Boolean(this._now)),
    ];
    this._frameViewToggle = 0;
    this._lastFrameView = this._lastFrameViews[0];
    this.lastFrame = this._lastFrameView;

    // M1478: draw reason attribution state — effective GL state observed at
    // the previously emitted drawArraysInstanced in this frame (scalars only,
    // reused every frame; never returned directly to callers).
    this._drawReasonHasPrev = false;
    this._passBoundaryPending = false;
    this._drawReasonProgram = UNKNOWN;
    this._drawReasonTexture = UNKNOWN;
    this._drawReasonGradTexture = UNKNOWN;
    this._drawReasonClipTexture = UNKNOWN;
    this._drawReasonScissorOn = false;
    this._drawReasonScissorX = 0;
    this._drawReasonScissorY = 0;
    this._drawReasonScissorW = 0;
    this._drawReasonScissorH = 0;

    this._lastClip = [0, 0, -1, 0];
    this._hasLastClip = false;
    this._stencilClipStack = null;
    this._stencilClipOwned = null;
    this._gradTableCheckedThisFrame = new Set();
    this._clipTableCheckedThisFrame = new Set();
    this._uploadViewSource = null;
    this._uploadViewCount = -1;
    this._uploadView = null;
    // M10: cached byte/word views of the current upload source (rebuilt only
    // when the source buffer/offset/length changes), a reused flat scratch for
    // dirty range pairs, and a cached word view of the uploader staging mirror
    // (rebuilt when the uploader swaps staging on growth).
    this._uploadViewsBuffer = null;
    this._uploadViewsBytesOffset = -1;
    this._uploadViewsBytesLength = -1;
    this._uploadByteView = null;
    this._uploadWordView = null;
    this._dirtyRangeScratch = new Int32Array(64);
    this._stagingWordsSource = null;
    this._stagingWords = null;
    this._uploadFlushCalls = 0;
    this._uploadFlushBytes = 0;
    // M1447 R1 P1: >0 only while _drawPlanImpl runs its batch loop. Internal
    // _bindInstanceAttribOffsets calls in that unbroken operation dedup through
    // the bind cache; direct/external calls (depth 0) re-invalidate first.
    this._drawBindScopeDepth = 0;
    // M562: per-drawPlan uniform write cache (location -> last value). Cleared
    // at every drawPlan entry/exit so values written by external code (Three,
    // boot hooks) between calls are never assumed to still hold.
    this._uniformWriteCache = new Map();
    this._clipAncestryOut = [makeClipAncestrySlot(), makeClipAncestrySlot(), makeClipAncestrySlot(), makeClipAncestrySlot()];
    this._clearColorScratch = [0, 0, 0, 0];
    this._instanceUploadStats = {
      uploads: 0,
      bufferSubDataCalls: 0,
      bytesUploaded: 0,
      fullUploads: 0,
      skippedUnchanged: 0,
      lastRangeCount: 0,
      lastBytesUploaded: 0,
    };

    this._fallbackBatches = [];
    this._fallbackPool = [];
    this._fallbackResult = {};
    this._fallbackOptions = {
      textures: undefined,
      gradTable: undefined,
      clipTable: undefined,
      meta: undefined,
      batches: this._fallbackBatches,
      batchPool: this._fallbackPool,
      result: this._fallbackResult,
      gradientTableBuilder: undefined,
    };
    this._scanResult = { needGrad: false, hasTextured: false, texturedPage: -1, mixedPages: false, backdropCount: 0, backdropPage: -1, mixedBackdropPages: false, hasClipPath: false };
    this._texResult = { handle: null, page: 0, missing: false };
    this._fallbackGradBuilder = new GradientTableBuilder();
    this._fallbackClipBuilder = new ClipShapeTableBuilder();
    this._repackBuffer = null;
    this._repackBuilder = new GradientTableBuilder();
    this._repackClipBuilder = new ClipShapeTableBuilder();
    // M37: stencil clip geometry caches. `_clipStencilVersionCache` maps a
    // versioned clip table object to its per-slot shape objects (a version
    // bump from ClipShapeTableBuilder/descriptor invalidates it);
    // `_clipStencilContentCache` keys the same shapes by clip content so a
    // per-frame reset/rebuild of identical shapes still hits. Cached shapes
    // carry a pre-normalized geometry symbol consumed by stencil-clip.mjs,
    // so polygon validation + ear-clip triangulation run once per unique
    // clip shape instead of once per clipped run per frame.
    this._clipStencilVersionCache = new WeakMap();
    this._clipStencilContentCache = new Map();

    this._resetFrameState(0);
    if (this._prelinkedOwnership) {
      try { this._prelinkedOwnership.claimed = true; } catch { /* best-effort token */ }
    }
  }

  _updatePixelSize() {
    this.pixelWidth = Math.max(1, Math.round(this.width * this.dpr));
    this.pixelHeight = Math.max(1, Math.round(this.height * this.dpr));
  }

  _createDefaultGradTexture() {
    const gl = this.gl;
    let prevActive;
    if (typeof gl.getParameter === 'function') {
      try {
        prevActive = gl.getParameter(GL.ACTIVE_TEXTURE);
      } catch (err) {
        prevActive = undefined;
      }
    }
    const tex = gl.createTexture();
    try {
      gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, 2, 1);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const seed = new Float32Array([1, 1, 1, 1, 0, 0, 0, 0]);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 1, gl.RGBA, gl.FLOAT, seed);
      gl.bindTexture(gl.TEXTURE_2D, null);
    } finally {
      if (typeof gl.activeTexture === 'function') {
        gl.activeTexture(prevActive !== undefined && prevActive !== null ? prevActive : (gl.TEXTURE0 !== undefined ? gl.TEXTURE0 : GL.TEXTURE0));
      }
    }
    return tex;
  }

  _createDefaultClipTexture() {
    const gl = this.gl;
    let prevActive;
    if (typeof gl.getParameter === 'function') {
      try {
        prevActive = gl.getParameter(GL.ACTIVE_TEXTURE);
      } catch (err) {
        prevActive = undefined;
      }
    }
    const tex = gl.createTexture();
    try {
      gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, CLIP_TABLE_WIDTH, 1);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const seed = new Float32Array(CLIP_TABLE_WIDTH * 4);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, CLIP_TABLE_WIDTH, 1, gl.RGBA, gl.FLOAT, seed);
      gl.bindTexture(gl.TEXTURE_2D, null);
    } finally {
      if (typeof gl.activeTexture === 'function') {
        gl.activeTexture(prevActive !== undefined && prevActive !== null ? prevActive : (gl.TEXTURE0 !== undefined ? gl.TEXTURE0 : GL.TEXTURE0));
      }
    }
    return tex;
  }

  _setupVao() {
    const gl = this.gl;
    gl.bindVertexArray(this.vao);

    this._bindArrayBuffer(this.quadBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, QUAD_VERTICES, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(QUAD_ATTRIB.location);
    gl.vertexAttribPointer(
      QUAD_ATTRIB.location,
      QUAD_ATTRIB.size,
      gl.FLOAT,
      false,
      0,
      QUAD_ATTRIB.offsetFloats * FLOAT_BYTES,
    );
    gl.vertexAttribDivisor(QUAD_ATTRIB.location, QUAD_ATTRIB.divisor);

    // M10: the uploader allocated the instance buffer data store at
    // construction; the VAO only captures the buffer binding + attrib layout.
    this._bindArrayBuffer(this.instanceBuffer);
    for (let ai = 0; ai < INSTANCE_ATTRIBS.length; ai += 1) {
      const attrib = INSTANCE_ATTRIBS[ai];
      gl.enableVertexAttribArray(attrib.location);
      gl.vertexAttribPointer(
        attrib.location,
        attrib.size,
        gl.FLOAT,
        false,
        INSTANCE_STRIDE_BYTES,
        attrib.offsetFloats * FLOAT_BYTES,
      );
      gl.vertexAttribDivisor(attrib.location, attrib.divisor);
    }

    gl.bindVertexArray(null);
    this._bindArrayBuffer(null);
  }

  // M853: `keepStats` is the segmented-frame re-begin (`beginFrame` with
  // `keepFrameStats: true` inside an open frame). The frame's cumulative draw
  // stats and the draw-reason attribution chain keep accumulating across
  // segments while every GL state cache below still resets exactly as for a
  // fresh frame, so cross-segment state correctness is unchanged.
  _resetFrameState(frameIndex, keepStats = false) {
    if (keepStats) {
      this._stats.frameIndex = frameIndex;
    } else {
      resetFrameStats(this._stats, frameIndex, this.instanceBufferBytes, Boolean(this._now));
      this._frameStartMs = this._now ? this._now() : null;
    }
    this._frameProgram = UNKNOWN;
    this._frameTexture = UNKNOWN;
    this._frameGradTexture = UNKNOWN;
    this._frameClipTexture = UNKNOWN;
    this._clipScrollX = 0;
    this._clipScrollY = 0;
    this._samplersProgram = UNKNOWN;
    this._uniformsDirty = true;
    this._foreignDirty = false;
    this._vaoBoundThisFrame = false;
    this._stateReadyThisFrame = false;
    this._hasLastClip = false;
    this._lastClip[0] = 0;
    this._lastClip[1] = 0;
    this._lastClip[2] = -1;
    this._lastClip[3] = 0;
    this._scissorOn = false;
    this._scissorX = 0;
    this._scissorY = 0;
    this._scissorW = 0;
    this._scissorH = 0;
    // M1478: fresh frame stats start with no previous emitted draw; the
    // first draw of the frame is always attributed to `other`.
    this._drawReasonHasPrev = false;
    this._passBoundaryPending = false;
    this._uploadViewSource = null;
    this._uploadViewCount = -1;
    // M1447: a new frame is an external-state boundary (foreign game code may
    // have rebound ARRAY_BUFFER), so the bind cache starts unknown.
    this._invalidateBufferBindingCache();
    if (this._gradTableCheckedThisFrame) this._gradTableCheckedThisFrame.clear();
    if (this._clipTableCheckedThisFrame) this._clipTableCheckedThisFrame.clear();
    this._uniformWriteCache.clear();
  }

  _startFrame() {
    const reuse = this._startFrameSnapshotReuse;
    this._startFrameSnapshotReuse = null;
    if (!this._hasBegunOnce) {
      this._frameIndex = 0;
      this._hasBegunOnce = true;
    } else {
      this._frameIndex += 1;
    }
    this._inFrame = true;
    this._frameViewToggle = this._frameViewToggle === 0 ? 1 : 0;
    this._lastFrameView = this._lastFrameViews[this._frameViewToggle];
    this.lastFrame = this._lastFrameView;
    this._resetFrameState(this._frameIndex);
    this._savedState = reuse && reuse.valid ? cloneContextSnapshotForFrame(reuse) : this._snapshotContextState();
    if (this._savedState) this._savedState._seq = ++this._glSnapshotSeq;
  }

  _staticContextCaps() {
    return readContextStaticCaps(this.gl);
  }

  _invalidateContextStateCache() {
    clearContextStaticCaps(this.gl);
    this._invalidateBufferBindingCache();
  }

  _snapshotContextState() {
    const gl = this.gl;
    if (typeof gl.getParameter !== 'function') return null;
    try {
      const fullyTracked = isFullyTrackedContext(gl) === true;
      const activeTexture = readTrackedActiveTexture(gl);
      const texture0Enum = gl.TEXTURE0 !== undefined ? gl.TEXTURE0 : GL.TEXTURE0;
      const hasActiveTexture = typeof gl.activeTexture === 'function';
      // M738: without activeTexture the single raw TEXTURE_BINDING_2D query
      // still happens once at the same point in the read order.
      const onlyBinding = hasActiveTexture ? undefined : gl.getParameter(GL.TEXTURE_BINDING_2D);
      const textures = {
        0: hasActiveTexture ? (readTrackedTextureBinding(gl, texture0Enum) ?? null) : onlyBinding,
        1: hasActiveTexture ? (readTrackedTextureBinding(gl, texture0Enum + 1) ?? null) : onlyBinding,
        2: hasActiveTexture ? (readTrackedTextureBinding(gl, texture0Enum + 2) ?? null) : onlyBinding,
      };
      // M738: one caps literal when isEnabled exists; otherwise share the
      // frozen empty record instead of allocating a throwaway {} per snapshot.
      const caps = typeof gl.isEnabled === 'function' ? {
        DEPTH_TEST: Boolean(readTrackedCapEnabled(gl, 'DEPTH_TEST')),
        CULL_FACE: Boolean(readTrackedCapEnabled(gl, 'CULL_FACE')),
        SCISSOR_TEST: Boolean(readTrackedCapEnabled(gl, 'SCISSOR_TEST')),
        STENCIL_TEST: Boolean(readTrackedCapEnabled(gl, 'STENCIL_TEST')),
        BLEND: Boolean(readTrackedCapEnabled(gl, 'BLEND')),
      } : EMPTY_CONTEXT_CAPS;
      // M738: the trackers already return fresh quad copies (slice()).
      const viewport = readTrackedViewport(gl);
      const cachedColorMask = fullyTracked ? readCachedTrackedParameter(gl, GL.COLOR_WRITEMASK) : null;
      const colorMask = cachedColorMask && cachedColorMask.hit
        ? cachedColorMask.value
        : copyQuadParam(gl.getParameter(GL.COLOR_WRITEMASK));
      // M1339: the external clear color is mutable shared state too. When the
      // context is fully tracked, clearColor writes (renderer, Three, host)
      // pass through the tracker's clearColor wrapper, so the mirror is live;
      // otherwise keep the raw query.
      const clearColor = cachedQuadContextParam(gl, fullyTracked, 'COLOR_CLEAR_VALUE');
      const scissorBox = readTrackedScissorBox(gl);
      const trackedBlend = readTrackedBlend(gl);
      return {
        valid: true,
        vao: readTrackedVao(gl),
        arrayBuffer: gl.getParameter(GL.ARRAY_BUFFER_BINDING),
        // M989: element-array binding belongs to the currently bound VAO. It
        // is read here (with that VAO still bound) for diagnostics and for
        // the AIR-VAO cleanup path; restore never re-applies it to a foreign
        // VAO (see _applyContextState).
        elementArrayBuffer: optionalContextParam(gl, 'ELEMENT_ARRAY_BUFFER_BINDING'),
        activeTexture,
        textures,
        program: readTrackedCurrentProgram(gl),
        viewport,
        colorMask,
        clearColor,
        scissorBox,
        blendSrc: trackedBlend[0] !== undefined ? trackedBlend[0] : safeGetParameter(gl, GL.BLEND_SRC_RGB),
        blendDst: trackedBlend[1] !== undefined ? trackedBlend[1] : safeGetParameter(gl, GL.BLEND_DST_RGB),
        blendSrcAlpha: trackedBlend[2] !== undefined ? trackedBlend[2] : safeGetParameter(gl, GL.BLEND_SRC_ALPHA),
        blendDstAlpha: trackedBlend[3] !== undefined ? trackedBlend[3] : safeGetParameter(gl, GL.BLEND_DST_ALPHA),
        blendEquation: trackedBlend[4] !== undefined ? trackedBlend[4] : safeGetParameter(gl, GL.BLEND_EQUATION_RGB),
        blendEquationAlpha: trackedBlend[5] !== undefined ? trackedBlend[5] : safeGetParameter(gl, GL.BLEND_EQUATION_ALPHA),
        blendColor: cachedQuadContextParam(gl, fullyTracked, 'BLEND_COLOR'),
        depthMask: cachedOptionalContextParam(gl, fullyTracked, 'DEPTH_WRITEMASK'),
        depthFunc: cachedOptionalContextParam(gl, fullyTracked, 'DEPTH_FUNC'),
        cullFaceMode: cachedOptionalContextParam(gl, fullyTracked, 'CULL_FACE_MODE'),
        frontFace: cachedOptionalContextParam(gl, fullyTracked, 'FRONT_FACE'),
        framebuffer: cachedOptionalContextParam(gl, fullyTracked, 'FRAMEBUFFER_BINDING'),
        readFramebuffer: cachedOptionalContextParam(gl, fullyTracked, 'READ_FRAMEBUFFER_BINDING'),
        drawFramebuffer: cachedOptionalContextParam(gl, fullyTracked, 'DRAW_FRAMEBUFFER_BINDING'),
        caps,
      };
    } catch (err) {
      return null;
    }
  }

  // M989: apply a snapshot to the live context. Shared by endFrame (the
  // beginFrame pre-AIR snapshot) and by the per-drawPlan entry restore, and
  // exposed to boot via restoreRendererContextState() for foreign renderers
  // whose drawPlan does not restore itself. Order matters: the saved VAO is
  // rebound FIRST — ELEMENT_ARRAY_BUFFER and the vertex attrib pointers live
  // on the bound VAO, so touching them while the AIR VAO is still bound would
  // clobber the foreign VAO's element binding / attrib state. The saved
  // ELEMENT_ARRAY_BUFFER_BINDING is therefore never re-applied to a foreign
  // VAO; it is only restored when the saved VAO *is* the AIR VAO (the entry
  // state of a drawPlan that started with AIR's own VAO ambient-bound),
  // where AIR legitimately owns that binding.
  _applyContextState(saved) {
    const gl = this.gl;
    // M1447: the raw gl.bindBuffer calls below bypass the shared bind cache,
    // so clear it first; the next AIR bind re-issues a real GL call.
    this._invalidateBufferBindingCache();
    // M562: external state restore ends renderer ownership of uniform values.
    this._uniformWriteCache.clear();
    const live = saved && typeof saved === 'object' ? readRestoreDiffMirror(gl) : null;
    if (live) {
      applyContextStateDiff(this, saved, gl, live);
      return;
    }
    // M1221: the BLEND cap restore lives in the finally below so a throwing
    // setter anywhere in this restore cannot skip it and strand AIR's
    // _applyRenderState BLEND enable on the shared context.
    try {
    if (typeof gl.bindVertexArray === 'function') gl.bindVertexArray(saved.vao !== undefined ? saved.vao : null);
    this._vaoBoundThisFrame = false;
    if (typeof gl.bindBuffer === 'function') {
      const arrayBufferTarget = gl.ARRAY_BUFFER !== undefined ? gl.ARRAY_BUFFER : 0x8892;
      gl.bindBuffer(arrayBufferTarget, saved.arrayBuffer !== undefined ? saved.arrayBuffer : null);
      if (saved.vao !== undefined && saved.vao !== null && saved.vao === this.vao
        && saved.elementArrayBuffer !== undefined && typeof gl.ELEMENT_ARRAY_BUFFER === 'number') {
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, saved.elementArrayBuffer);
      }
    }
    const texture0Enum = gl.TEXTURE0 !== undefined ? gl.TEXTURE0 : GL.TEXTURE0;
    if (typeof gl.activeTexture === 'function' && typeof gl.bindTexture === 'function') {
      const target2d = gl.TEXTURE_2D !== undefined ? gl.TEXTURE_2D : GL.TEXTURE_2D;
      const savedTextures = saved.textures || {};
      try {
        for (let i = 0; i < AIR_TEXTURE_UNITS.length; i += 1) {
          const unit = AIR_TEXTURE_UNITS[i];
          // M989: skip the bind when the saved binding is unknown (undefined
          // from a partial mock snapshot) instead of clobbering the unit with
          // null. A known null still restores as null.
          if (savedTextures[unit] === undefined) continue;
          gl.activeTexture(texture0Enum + unit);
          gl.bindTexture(target2d, savedTextures[unit]);
        }
      } finally {
        // M1298: the saved ACTIVE_TEXTURE is restored LAST and even when a
        // unit bind throws mid-loop, so physical ACTIVE_TEXTURE is never left
        // on loop unit 0/1/2 (Three's JS cache relies on it matching).
        gl.activeTexture(saved.activeTexture !== undefined && saved.activeTexture !== null ? saved.activeTexture : texture0Enum);
      }
    }
    if (typeof gl.useProgram === 'function') {
      // The saved program always wins: a foreign program may have been left
      // current by code interleaved between the snapshot and this restore
      // (boot game drain), and useProgram(null) is the correct restore when
      // the entry state had no program. The pre-M989 "only restore when AIR
      // switched programs" gate could leave a foreign program current.
      gl.useProgram(saved.program !== undefined ? saved.program : null);
      this._frameProgram = saved.program !== undefined ? saved.program : null;
    }
    if (saved.framebuffer !== undefined || saved.readFramebuffer !== undefined || saved.drawFramebuffer !== undefined) {
      this._restoreFramebufferBindings(saved);
    }
    if (saved.viewport && typeof gl.viewport === 'function') gl.viewport(saved.viewport[0], saved.viewport[1], saved.viewport[2], saved.viewport[3]);
    if (saved.colorMask && typeof gl.colorMask === 'function') gl.colorMask(saved.colorMask[0], saved.colorMask[1], saved.colorMask[2], saved.colorMask[3]);
    // M1339: older cached snapshots have no clearColor (undefined) and skip —
    // never pass undefined to a setter. A present quad restores verbatim.
    if (saved.clearColor && typeof gl.clearColor === 'function') {
      gl.clearColor(saved.clearColor[0], saved.clearColor[1], saved.clearColor[2], saved.clearColor[3]);
    }
    const blendOne = gl.ONE !== undefined ? gl.ONE : GL.ONE;
    const blendZero = gl.ZERO !== undefined ? gl.ZERO : GL.ZERO;
    const srcRGB = saved.blendSrc !== undefined && saved.blendSrc !== null ? saved.blendSrc : blendOne;
    const dstRGB = saved.blendDst !== undefined && saved.blendDst !== null ? saved.blendDst : blendZero;
    const srcAlpha = saved.blendSrcAlpha !== undefined && saved.blendSrcAlpha !== null ? saved.blendSrcAlpha : srcRGB;
    const dstAlpha = saved.blendDstAlpha !== undefined && saved.blendDstAlpha !== null ? saved.blendDstAlpha : dstRGB;
    if (typeof gl.blendFuncSeparate === 'function') {
      gl.blendFuncSeparate(srcRGB, dstRGB, srcAlpha, dstAlpha);
    } else if (typeof gl.blendFunc === 'function') {
      gl.blendFunc(srcRGB, dstRGB);
    }
    const funcAdd = gl.FUNC_ADD !== undefined ? gl.FUNC_ADD : GL.FUNC_ADD;
    const eqRGB = saved.blendEquation !== undefined && saved.blendEquation !== null ? saved.blendEquation : funcAdd;
    const eqAlpha = saved.blendEquationAlpha !== undefined && saved.blendEquationAlpha !== null ? saved.blendEquationAlpha : eqRGB;
    if (typeof gl.blendEquationSeparate === 'function') {
      gl.blendEquationSeparate(eqRGB, eqAlpha);
    } else if (typeof gl.blendEquation === 'function') {
      gl.blendEquation(eqRGB);
    }
    if (saved.blendColor && typeof gl.blendColor === 'function') {
      gl.blendColor(saved.blendColor[0], saved.blendColor[1], saved.blendColor[2], saved.blendColor[3]);
    }
    if (saved.scissorBox && typeof gl.scissor === 'function') {
      gl.scissor(saved.scissorBox[0], saved.scissorBox[1], saved.scissorBox[2], saved.scissorBox[3]);
    }
    if (saved.depthMask !== undefined && saved.depthMask !== null && typeof gl.depthMask === 'function') {
      gl.depthMask(Boolean(saved.depthMask));
    }
    if (saved.depthFunc !== undefined && saved.depthFunc !== null && typeof gl.depthFunc === 'function') {
      gl.depthFunc(saved.depthFunc);
    }
    if (saved.cullFaceMode !== undefined && saved.cullFaceMode !== null && typeof gl.cullFace === 'function') {
      gl.cullFace(saved.cullFaceMode);
    }
    if (saved.frontFace !== undefined && saved.frontFace !== null && typeof gl.frontFace === 'function') {
      gl.frontFace(saved.frontFace);
    }
    if (saved.caps && typeof gl.enable === 'function' && typeof gl.disable === 'function') {
      for (let i = 0; i < CONTEXT_CAP_NAMES.length; i += 1) {
        const name = CONTEXT_CAP_NAMES[i];
        if (name === 'BLEND') continue; // restored by _restoreBlendCap (finally)
        if (saved.caps[name] === undefined) continue;
        const capEnum = resolveContextCapEnum(gl, name);
        if (saved.caps[name]) gl.enable(capEnum);
        else gl.disable(capEnum);
      }
    }
    } finally {
      this._restoreBlendCap(saved, gl);
    }
  }

  // M1221: restore the BLEND cap only. _applyRenderState unconditionally
  // enables BLEND (premultiplied UI blending), so every restore path that
  // cannot apply a full snapshot — caps unknown (no isEnabled), invalid/absent
  // snapshot, invalid external mirror — must still undo AIR's own BLEND
  // enable; a foreign renderer that caches blend state in JS (Three.js
  // WebGLState) issues no corrective call when its cache already believes
  // blending is off, so AIR residue would blend its NoBlending draws.
  // Best-effort: never throws.
  _restoreBlendCap(saved, glOverride) {
    const gl = glOverride || this.gl;
    try {
      const blendEnum = gl.BLEND !== undefined ? gl.BLEND : GL.BLEND;
      const known = saved && saved.caps ? saved.caps.BLEND : undefined;
      if (known === true) {
        if (typeof gl.enable === 'function') gl.enable(blendEnum);
      } else if (typeof gl.disable === 'function') {
        // Known-off or unknown: AIR enabled BLEND, so disabling is the only
        // residue-free outcome (a foreign cap was recorded when known).
        gl.disable(blendEnum);
      }
    } catch (_err) {
      // Best-effort isolation, mirroring _restoreAfterDrawPlan.
    }
  }

  _restoreFramebufferBindings(saved) {
    const gl = this.gl;
    if (typeof gl.bindFramebuffer !== 'function') return;
    const framebufferTarget = gl.FRAMEBUFFER !== undefined ? gl.FRAMEBUFFER : 0x8d40;
    const readTarget = gl.READ_FRAMEBUFFER !== undefined ? gl.READ_FRAMEBUFFER : 0x8ca8;
    const drawTarget = gl.DRAW_FRAMEBUFFER !== undefined ? gl.DRAW_FRAMEBUFFER : 0x8ca9;
    if (saved.framebuffer !== undefined) {
      gl.bindFramebuffer(framebufferTarget, saved.framebuffer);
      return;
    }
    // Mock/minimal GLs without FRAMEBUFFER_BINDING: restore the read/draw
    // pair when both were captured, else whichever single target is known.
    if (saved.readFramebuffer !== undefined && saved.drawFramebuffer !== undefined) {
      gl.bindFramebuffer(readTarget, saved.readFramebuffer);
      gl.bindFramebuffer(drawTarget, saved.drawFramebuffer);
    } else if (saved.readFramebuffer !== undefined) {
      gl.bindFramebuffer(readTarget, saved.readFramebuffer);
    } else if (saved.drawFramebuffer !== undefined) {
      gl.bindFramebuffer(drawTarget, saved.drawFramebuffer);
    }
  }

  // M989: boot-facing shared-GL handoff. Restores the cached pre-AIR snapshot
  // (taken at beginFrame) to the live context WITHOUT consuming it, so boot
  // can bracket a foreign drawPlan / game drain on a shared WebGL2 context:
  // pre-AIR state goes back in before external game code runs, and the same
  // snapshot is re-applied afterwards (the game pass will have rebound its
  // own VAO/program/textures) so the suffix drawPlan starts from the exact
  // pre-AIR state. endFrame still owns the final restore; this method is a
  // no-op when no frame snapshot is cached (stand-alone drawPlan frames
  // restore themselves per call). Never throws into boot's frame loop.
  restoreRendererContextState() {
    try {
      // M1447: foreign code may have bound any ARRAY_BUFFER since the last AIR
      // bind; start from an unknown bind cache so the next AIR bind is issued.
      this._invalidateBufferBindingCache();
      const saved = this._savedState;
      if (!saved || !saved.valid) {
        // M1221 (legacy/shared-snapshot-unavailable path): there is nothing
        // to reapply, but _applyRenderState may already have enabled BLEND
        // on this shared context — undo AIR's own enable so a foreign
        // JS-cached NoBlending material cannot blend over AIR residue.
        // Factors/equations stay as-is (unknown without a snapshot); the
        // cap is the accumulation-relevant state. Still reports false: no
        // snapshot was restored.
        this._restoreBlendCap(saved);
        return false;
      }
      this._applyContextState(saved);
      // M1478: rewinding the shared context to the pre-AIR snapshot is a pass
      // boundary; the next emitted AIR draw starts a new pass.
      this._passBoundaryPending = true;
      return true;
    } catch (_err) {
      return false;
    }
  }

  _snapshotExternalGlState(glOverride) {
    const snap = this._snapshotContextState();
    const targetGl = glOverride || this.gl;
    if (!snap || !snap.valid) {
      // M1077 P1-1: always re-read the current VAO on every invalid
      // capture so a previous valid mirror cannot freeze the first-recorded
      // VAO forever. A valid mirror is replaced by the fresh invalid
      // marker only outside an open frame: while a frame is open the mirror
      // may hold the only record of the external VAO bound at frame entry,
      // and clobbering it with an unreadable marker would lose it.
      if (targetGl && !this._inFrame) {
        let vao;
        if (typeof targetGl.getParameter === 'function') {
          const vaoEnum = targetGl.VERTEX_ARRAY_BINDING !== undefined ? targetGl.VERTEX_ARRAY_BINDING : GL.VERTEX_ARRAY_BINDING;
          try { vao = targetGl.getParameter(vaoEnum); } catch (_err) { vao = undefined; }
        }
        this._externalGlState = { valid: false, vao: vao !== undefined ? vao : null, _seq: ++this._glSnapshotSeq };
      }
      return this._externalGlState;
    }
    if (!this._externalGlState && !snap.framebuffer && snap.viewport && snap.viewport[0] === 0 && snap.viewport[1] === 0
      && snap.viewport[2] === 1 && snap.viewport[3] === 1) {
      const bw = Number(targetGl.drawingBufferWidth);
      const bh = Number(targetGl.drawingBufferHeight);
      if (Number.isFinite(bw) && Number.isFinite(bh) && bw > 0 && bh > 0 && (bw > 1 || bh > 1)) {
        snap.viewport = [0, 0, Math.round(bw), Math.round(bh)];
      }
    }
    snap._seq = ++this._glSnapshotSeq;
    this._externalGlState = snap;
    return snap;
  }

  captureExternalGlState(snapshot) {
    try {
      if (snapshot && snapshot.valid) {
        snapshot._seq = ++this._glSnapshotSeq;
        this._externalGlState = snapshot;
        return true;
      }
      return Boolean(this._snapshotExternalGlState(this.gl));
    } catch (_err) {
      return false;
    }
  }

  restoreExternalGlState() {
    try {
      // M1447: external state restore bypasses the bind cache.
      this._invalidateBufferBindingCache();
      const saved = this._externalGlState || this._snapshotExternalGlState(this.gl);
      if (!saved) return this.restoreRendererContextState();
      if (saved.valid) {
        this._applyContextState(saved);
      } else {
        if (typeof this.gl.bindVertexArray === 'function') {
          this.gl.bindVertexArray(saved.vao !== undefined ? saved.vao : null);
        }
        // M1221: an invalid mirror has no caps record — still undo AIR's own
        // BLEND enable (see _restoreBlendCap).
        this._restoreBlendCap(saved);
      }
      if (saved.valid || saved.vao !== undefined) {
        this._vaoBoundThisFrame = false;
        this._stateReadyThisFrame = false;
        this._frameProgram = UNKNOWN;
        this._frameTexture = UNKNOWN;
        this._frameGradTexture = UNKNOWN;
        this._frameClipTexture = UNKNOWN;
        this._samplersProgram = UNKNOWN;
        this._uniformsDirty = true;
        this._foreignDirty = true;
        this._scissorOn = false;
      }
      return true;
    } catch (_err) {
      return false;
    }
  }

  _restoreContextState() {
    const gl = this.gl;
    // M1447 R1 P1: restore is an external-state boundary even when the
    // snapshot is missing/invalid (early-return branch below).
    this._invalidateBufferBindingCache();
    // M1077 P1-1: prefer the NEWER snapshot. The persistent external mirror
    // is refreshed by boot while shared-GL handoff is active; once refreshing
    // stops (stand-alone renderer use) the per-frame _savedState captured at
    // _startFrame is fresher and must win. In the shared-GL boot flow the
    // post-drain capture always stamps after _startFrame, so boot behavior is
    // unchanged.
    const externalState = (this._externalGlState && this._externalGlState.valid) ? this._externalGlState : null;
    let saved = this._savedState;
    if (externalState) {
      if (!saved || !saved.valid) {
        saved = externalState;
      } else {
        const savedSeq = typeof saved._seq === 'number' ? saved._seq : -1;
        const externalSeq = typeof externalState._seq === 'number' ? externalState._seq : -1;
        if (externalSeq > savedSeq) saved = externalState;
      }
    }
    this._savedState = null;
    if (!saved || !saved.valid) {
      if (this._vaoBoundThisFrame) {
        if (typeof gl.bindVertexArray === 'function') gl.bindVertexArray(null);
        this._vaoBoundThisFrame = false;
      }
      if (typeof gl.activeTexture === 'function') {
        gl.activeTexture(gl.TEXTURE0 !== undefined ? gl.TEXTURE0 : GL.TEXTURE0);
      }
      // M989: with no snapshot the AIR VAO may still be ambient-bound (e.g. a
      // mock GL without getParameter). The foreign VAO identity is unknown,
      // but leaving code to draw with AIR's divisor-1 VAO is exactly the
      // M989 fault — unbind to the default VAO instead.
      if (typeof gl.bindVertexArray === 'function') gl.bindVertexArray(null);
      // M1221: same residue logic for blend — AIR enabled BLEND in
      // _applyRenderState and there is no snapshot; undo the enable so the
      // next drawer cannot accumulate over AIR's premultiplied blend.
      this._restoreBlendCap(saved, gl);
      return;
    }
    this._applyContextState(saved);
  }

  _applyRenderState() {
    const gl = this.gl;
    // M1390: AIR always paints to the default framebuffer. Binding
    // FRAMEBUFFER to null (which sets both READ and DRAW) guarantees AIR
    // quads never land in a foreign game render target (e.g. a Three.js
    // EffectComposer RT left bound mid-pass); the snapshot/restore paths
    // put the exact foreign binding back after AIR. Guarded for minimal
    // mock GLs without bindFramebuffer.
    // Group-FBO content draws pass an explicit offscreen `ctx.target`
    // (`_frameTarget`) and bind that FBO + its device-pixel viewport instead;
    // normal frames keep the default-framebuffer path byte-identical.
    const target = this._frameTarget;
    if (typeof gl.bindFramebuffer === 'function') {
      const fbTarget = gl.FRAMEBUFFER !== undefined ? gl.FRAMEBUFFER : 0x8d40;
      const targetFb = target && target.framebuffer !== undefined ? target.framebuffer : null;
      gl.bindFramebuffer(fbTarget, targetFb);
    }
    if (target && target.viewport && typeof gl.viewport === 'function') {
      gl.viewport(target.viewport[0], target.viewport[1], target.viewport[2], target.viewport[3]);
    } else {
      gl.viewport(0, 0, this.pixelWidth, this.pixelHeight);
    }
    if (gl.DEPTH_TEST !== undefined) gl.disable(gl.DEPTH_TEST);
    if (gl.CULL_FACE !== undefined) gl.disable(gl.CULL_FACE);
    if (gl.SCISSOR_TEST !== undefined) gl.disable(gl.SCISSOR_TEST);
    if (gl.STENCIL_TEST !== undefined) gl.disable(gl.STENCIL_TEST);
    this._scissorOn = false;
    gl.enable(gl.BLEND);
    if (typeof gl.blendEquation === 'function') {
      gl.blendEquation(gl.FUNC_ADD !== undefined ? gl.FUNC_ADD : GL.FUNC_ADD);
    }
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    if (typeof gl.colorMask === 'function') gl.colorMask(true, true, true, true);
    this._stateReadyThisFrame = true;
    // M1478: re-applying the full render state is a pass boundary (boot's
    // resetRendererFrameCaches / external GL restore handoff). The next
    // emitted draw of an already-drawn frame is attributed to `pass`; the
    // first draw of a fresh frame resolves to `other` first.
    this._passBoundaryPending = true;
  }

  _ensureVaoBound() {
    if (!this._vaoBoundThisFrame) {
      this.gl.bindVertexArray(this.vao);
      this._vaoBoundThisFrame = true;
    }
  }

  _foreignUniformLocations(program) {
    if (!isObjectLike(program)) return null;
    let cached = this._foreignUniforms.get(program);
    if (cached !== undefined) return cached;
    const gl = this.gl;
    cached = null;
    if (typeof gl.getUniformLocation === 'function') {
      try {
        cached = {
          viewport: gl.getUniformLocation(program, 'uViewport'),
          dpr: gl.getUniformLocation(program, 'uDpr'),
          texture: gl.getUniformLocation(program, 'uTexture'),
          gradTable: gl.getUniformLocation(program, 'uGradTable'),
          clipTable: gl.getUniformLocation(program, 'uClipTable'),
          clipScroll: gl.getUniformLocation(program, 'uClipScroll'),
        };
      } catch (err) {
        cached = null;
      }
    }
    try {
      this._foreignUniforms.set(program, cached);
    } catch (err) {
      // Non-extensible program objects still get best-effort setup below via
      // the returned locations; only the cache entry is skipped.
    }
    return cached;
  }

  _applyForeignProgramUniforms(program) {
    const locs = this._foreignUniformLocations(program);
    if (!locs) return;
    this._setUniform2f(locs.viewport, this.width, this.height);
    this._setUniform1f(locs.dpr, this.dpr);
    this._setUniform1i(locs.texture, TEXTURE_UNIT_MAIN);
    this._setUniform1i(locs.gradTable, TEXTURE_UNIT_GRAD);
    this._setUniform1i(locs.clipTable, TEXTURE_UNIT_CLIP);
    this._setUniform2f(locs.clipScroll, this._clipScrollX, this._clipScrollY);
  }

  // M562: single-drawPlan uniform write cache. GL uniform values live per
  // program object, so re-writing the same value within one unbroken drawPlan
  // is redundant. The cache is cleared at every drawPlan entry/exit and every
  // external-state restore, so it never outlives the renderer's ownership of
  // the context.
  _setUniform1i(loc, v0) {
    if (loc === null || loc === undefined) return;
    const gl = this.gl;
    if (typeof gl.uniform1i !== 'function') return;
    const prev = this._uniformWriteCache.get(loc);
    if (prev && prev[0] === 1 && Object.is(prev[1], v0)) return;
    gl.uniform1i(loc, v0);
    if (prev) { prev[0] = 1; prev[1] = v0; } else { this._uniformWriteCache.set(loc, [1, v0]); }
  }

  _setUniform1f(loc, v0) {
    if (loc === null || loc === undefined) return;
    const gl = this.gl;
    if (typeof gl.uniform1f !== 'function') return;
    const prev = this._uniformWriteCache.get(loc);
    if (prev && prev[0] === 2 && Object.is(prev[1], v0)) return;
    gl.uniform1f(loc, v0);
    if (prev) { prev[0] = 2; prev[1] = v0; } else { this._uniformWriteCache.set(loc, [2, v0]); }
  }

  _setUniform2f(loc, v0, v1) {
    if (loc === null || loc === undefined) return;
    const gl = this.gl;
    if (typeof gl.uniform2f !== 'function') return;
    const prev = this._uniformWriteCache.get(loc);
    if (prev && prev[0] === 3 && Object.is(prev[1], v0) && Object.is(prev[2], v1)) return;
    gl.uniform2f(loc, v0, v1);
    if (prev) { prev[0] = 3; prev[1] = v0; prev[2] = v1; } else { this._uniformWriteCache.set(loc, [3, v0, v1]); }
  }

  _useProgramTracked(program) {
    if (this._deferredProgramHandle) {
      if (getDeferredLinkState(this) === 'pending') return;
      materializeDeferredBuiltinProgram(this);
    }
    const gl = this.gl;
    if (program !== this._frameProgram) {
      gl.useProgram(program);
      this._frameProgram = program;
      this._stats.programSwitches += 1;
      // G5: foreign programs receive the standard uniforms on switch too,
      // instead of silently sampling stale values from a previous program.
      if (program !== this.program) this._applyForeignProgramUniforms(program);
    } else if (program !== this.program && this._foreignDirty) {
      this._applyForeignProgramUniforms(program);
      this._foreignDirty = false;
    }
    if (program === this.program && (this._samplersProgram !== program || this._uniformsDirty)) {
      this._applyProgramUniforms();
      this._samplersProgram = program;
      this._uniformsDirty = false;
    }
  }

  _applyProgramUniforms() {
    if (this._deferredProgramHandle || this._deferredProgramFailure) {
      if (getDeferredLinkState(this) === 'pending') return;
      materializeDeferredBuiltinProgram(this);
    }
    const u = this._uniforms;
    this._setUniform2f(u.viewport, this.width, this.height);
    this._setUniform1f(u.dpr, this.dpr);
    this._setUniform1i(u.texture, TEXTURE_UNIT_MAIN);
    this._setUniform1i(u.gradTable, TEXTURE_UNIT_GRAD);
    this._setUniform1i(u.clipTable, TEXTURE_UNIT_CLIP);
    this._setUniform2f(u.clipScroll, this._clipScrollX, this._clipScrollY);
  }

  _bindMainTexture(texture) {
    const tex = texture == null ? null : texture;
    if (tex === null) return;
    if (tex !== this._frameTexture) {
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_MAIN);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      this._frameTexture = tex;
      this._stats.textureBinds += 1;
    }
  }

  _gradStateFor(data) {
    let state = this._gradStatesByData.get(data);
    if (!state) {
      state = { sourceData: data, texture: null, lastUsedFrame: this._frameIndex };
      this._gradStatesByData.set(data, state);
      this._gradStateList.push(state);
      if (this._gradStateList.length > MAX_GRAD_TEXTURES) this._evictGradStates(state);
    }
    state.lastUsedFrame = this._frameIndex;
    return state;
  }

  _evictGradStates(keep) {
    while (this._gradStateList.length > MAX_GRAD_TEXTURES) {
      let victimIndex = -1;
      let victimFrame = Infinity;
      for (let i = 0; i < this._gradStateList.length; i += 1) {
        const s = this._gradStateList[i];
        if (s === keep) continue;
        if (s.lastUsedFrame < victimFrame) {
          victimFrame = s.lastUsedFrame;
          victimIndex = i;
        }
      }
      if (victimIndex < 0) break;
      const victim = this._gradStateList.splice(victimIndex, 1)[0];
      this._gradStatesByData.delete(victim.sourceData);
      if (victim.texture) {
        if (victim.texture === this._frameGradTexture) this._frameGradTexture = UNKNOWN;
        if (typeof this.gl.deleteTexture === 'function') this.gl.deleteTexture(victim.texture);
      }
    }
  }

  _gradTextureFor(tableRef, forceUploadCheck) {
    if (tableRef === null || tableRef === undefined) return this._defaultGradTexture;
    let table = tableRef;
    if (isObjectLike(table) && !ArrayBuffer.isView(table) && typeof table.build === 'function' && !table.data) {
      table = table.build();
    }
    if (isObjectLike(table) && !ArrayBuffer.isView(table) && !table.data && !table.buffer && typeof table.length !== 'number') {
      const direct = sanitizeTextureHandle(table);
      return direct || this._defaultGradTexture;
    }
    const norm = normalizeGradientTableInput(table);
    if (!norm) return this._defaultGradTexture;
    if (!norm.isData) {
      const direct = sanitizeTextureHandle(norm.texture);
      return direct || this._defaultGradTexture;
    }
    const state = this._gradStateFor(norm.data);
    if (!forceUploadCheck
      && state.texture
      && state.uploadedData === norm.data
      && state.uploadedWidth === norm.width
      && state.uploadedHeight === norm.height
      && state.uploadedVersion === norm.version) {
      return state.texture;
    }
    // M1313: ensureGradientTableGLTexture borrows TEXTURE_UNIT_GRAD and
    // restores whatever the unit held (M1312) — e.g. a foreign Three icon /
    // shadow texture. The table is therefore NOT guaranteed to remain bound
    // when the call returns, so never record it in the frame cache here.
    // Invalidate instead; the _bindGradTexture call immediately after this
    // lookup rebinds the table and re-seeds the cache for steady-state hits.
    this._frameGradTexture = UNKNOWN;
    const res = ensureGradientTableGLTexture(this.gl, norm, state);
    if (res.uploaded) {
      this._stats.textureUploads += 1;
      this._stats.textureUploadBytes += res.uploadBytes;
      this._stats.uploadBytes += res.uploadBytes;
    }
    return res.texture || this._defaultGradTexture;
  }

  _bindGradTexture(texture) {
    const tex = texture || this._defaultGradTexture;
    if (tex !== this._frameGradTexture) {
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      this._frameGradTexture = tex;
    }
  }

  _clipStateFor(key, sourceData) {
    let state = this._clipStatesByData.get(key);
    if (!state) {
      state = { key, sourceData, texture: null, lastUsedFrame: this._frameIndex };
      this._clipStatesByData.set(key, state);
      this._clipStateList.push(state);
      if (this._clipStateList.length > MAX_CLIP_TEXTURES) this._evictClipStates(state);
    }
    state.lastUsedFrame = this._frameIndex;
    return state;
  }

  _evictClipStates(keep) {
    while (this._clipStateList.length > MAX_CLIP_TEXTURES) {
      let victimIndex = -1;
      let victimFrame = Infinity;
      for (let i = 0; i < this._clipStateList.length; i += 1) {
        const cs = this._clipStateList[i];
        if (cs === keep) continue;
        if (cs.lastUsedFrame < victimFrame) {
          victimFrame = cs.lastUsedFrame;
          victimIndex = i;
        }
      }
      if (victimIndex < 0) break;
      const victim = this._clipStateList.splice(victimIndex, 1)[0];
      this._clipStatesByData.delete(victim.key !== undefined ? victim.key : victim.sourceData);
      if (victim.texture) {
        if (victim.texture === this._frameClipTexture) this._frameClipTexture = UNKNOWN;
        if (typeof this.gl.deleteTexture === 'function') this.gl.deleteTexture(victim.texture);
      }
    }
  }

  _clipTextureFor(tableRef, forceUploadCheck) {
    if (tableRef === null || tableRef === undefined) return this._defaultClipTexture;
    let table = tableRef;
    if (isObjectLike(table) && !ArrayBuffer.isView(table) && typeof table.build === 'function' && !table.data) {
      table = table.build();
    }
    if (isObjectLike(table) && !ArrayBuffer.isView(table) && !table.data && !table.buffer && typeof table.length !== 'number') {
      const direct = sanitizeTextureHandle(table);
      return direct || this._defaultClipTexture;
    }
    const norm = normalizeClipTableInput(table);
    if (!norm) return this._defaultClipTexture;
    if (!norm.isData) {
      const direct = sanitizeTextureHandle(norm.texture);
      return direct || this._defaultClipTexture;
    }
    // M1415: key the GL state on the builder's stable owner token so growing
    // ClipShapeTableBuilder (which replaces its _data array at 16->32 rows)
    // reuses/refreshes one texture instead of orphaning it behind a WeakMap
    // entry keyed on a stale array; plain data tables still key on the array.
    const state = this._clipStateFor(norm.owner || norm.data, norm.data);
    if (!forceUploadCheck
      && state.texture
      && state.uploadedData === norm.data
      && state.uploadedWidth === norm.width
      && state.uploadedHeight === norm.height
      && state.uploadedVersion === norm.version
      && state.allocatedHeight >= norm.height) {
      return state.texture;
    }
    // M1313: see _gradTextureFor — the M1312 ensure restores the borrowed
    // TEXTURE_UNIT_CLIP binding (foreign shadow map etc.), so drop the frame
    // cache so _bindClipTexture always binds the table before the draw.
    this._frameClipTexture = UNKNOWN;
    const res = ensureClipTableGLTexture(this.gl, norm, state);
    if (res.uploaded) {
      this._stats.textureUploads += 1;
      this._stats.textureUploadBytes += res.uploadBytes;
      this._stats.uploadBytes += res.uploadBytes;
    }
    return res.texture || this._defaultClipTexture;
  }

  _bindClipTexture(texture) {
    const tex = texture || this._defaultClipTexture;
    if (tex !== this._frameClipTexture) {
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      this._frameClipTexture = tex;
    }
  }

  _applyClipScrollOption(source) {
    if (!source || typeof source !== 'object' || ArrayBuffer.isView(source)) return false;
    let x = NaN;
    let y = NaN;
    const nested = source.clipScroll;
    if (nested && typeof nested === 'object') {
      x = finiteNumber(nested.x !== undefined ? nested.x : nested.scrollX, NaN);
      y = finiteNumber(nested.y !== undefined ? nested.y : nested.scrollY, NaN);
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      x = finiteNumber(firstDefined(source.clipScrollX, source.scrollX), NaN);
      y = finiteNumber(firstDefined(source.clipScrollY, source.scrollY), NaN);
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    if (x !== this._clipScrollX || y !== this._clipScrollY) {
      this._clipScrollX = x;
      this._clipScrollY = y;
      this._uniformsDirty = true;
      this._foreignDirty = true;
    }
    return true;
  }

  _applyViewportOption(viewport) {
    if (!viewport || typeof viewport !== 'object') return false;
    const w = finiteNumber(firstDefined(viewport.width, viewport.w), NaN);
    const h = finiteNumber(firstDefined(viewport.height, viewport.h), NaN);
    const hasSize = Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0;
    const dprRaw = finiteNumber(viewport.dpr, NaN);
    const ratio = Number.isFinite(dprRaw) && dprRaw > 0 ? dprRaw : this.dpr;
    if (!hasSize) {
      if (Number.isFinite(dprRaw) && dprRaw > 0 && dprRaw !== this.dpr) {
        this.resize(this.width, this.height, dprRaw);
        return true;
      }
      return false;
    }
    if (w !== this.width || h !== this.height || ratio !== this.dpr) {
      this.resize(w, h, ratio);
      return true;
    }
    return false;
  }

  beginFrame(options = {}) {
    if (this._disposed) throw new Error('air-render: renderer already disposed');
    let deferredPending = false;
    if (this._deferredProgramHandle || this._deferredProgramFailure) {
      if (getDeferredLinkState(this) === 'pending') deferredPending = true;
      else materializeDeferredBuiltinProgram(this);
    }
    const opts = options && typeof options === 'object' ? options : {};
    // M989: an explicit beginFrame owns the frame (drawPlans inside it do
    // not per-call restore; endFrame / boot's split drain restore).
    this._drawPlanOpenedFrame = false;
    // M853: segmented frames re-begin the same frame once per segment; only
    // an explicit `keepFrameStats: true` inside an open frame keeps the
    // cumulative per-frame draw stats (default behavior is unchanged).
    const keepFrameStats = opts.keepFrameStats === true && this._inFrame;
    if (!this._inFrame) this._startFrame();
    else this._resetFrameState(this._frameIndex, keepFrameStats);

    if (opts.viewport) this._applyViewportOption(opts.viewport);
    this._boundPlan = opts.plan !== undefined && opts.plan !== null ? opts.plan : null;
    this._boundPacked = opts.packed !== undefined && opts.packed !== null ? opts.packed : null;
    this._frameTextures = opts.textures !== undefined ? opts.textures : (opts.textureBindings !== undefined ? opts.textureBindings : null);
    this._frameTextureBindings = opts.textureBindings !== undefined ? opts.textureBindings : null;
    this._frameGradTable = firstDefined(
      opts.gradTable,
      opts.packed && typeof opts.packed === 'object' ? opts.packed.gradTable : undefined,
      opts.plan && typeof opts.plan === 'object' ? opts.plan.gradTable : undefined,
    );
    this._frameClipTable = firstDefined(
      opts.clipTable,
      opts.packed && typeof opts.packed === 'object' ? opts.packed.clipTable : undefined,
      opts.plan && typeof opts.plan === 'object' ? opts.plan.clipTable : undefined,
    );
    this._applyClipScrollOption(opts);
    if (opts.viewport) this._applyClipScrollOption(opts.viewport);

    this._applyRenderState();
    this._ensureVaoBound();

    const shouldClear = !deferredPending && (opts.clear === undefined ? true : Boolean(opts.clear));
    if (shouldClear) {
      const clearColor = this._clearColorScratch;
      resolveColor4(opts.color, DEFAULT_CLEAR_COLOR, clearColor);
      this.gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
      this.gl.clear(this.gl.COLOR_BUFFER_BIT);
    }
    this._syncLastFrame();
    return this;
  }

  resize(width, height, dpr = this.dpr) {
    const w = Number(width);
    const h = Number(height);
    const ratio = Number(dpr);
    if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(h) || h <= 0 || !Number.isFinite(ratio) || ratio <= 0) {
      throw new RangeError('resize: width, height and dpr must be positive finite numbers');
    }
    this.width = w;
    this.height = h;
    this.dpr = ratio;
    this._updatePixelSize();
    this._uniformsDirty = true;
    this._foreignDirty = true;
    this.gl.viewport(0, 0, this.pixelWidth, this.pixelHeight);
    if (this._deferredProgramHandle || this._deferredProgramFailure) {
      if (getDeferredLinkState(this) === 'pending') return this;
      materializeDeferredBuiltinProgram(this);
    }
    if (this._inFrame && this._frameProgram === this.program) {
      // Apply immediately for the program already active, but keep _uniformsDirty so the next draw that uses
      // the main program re-syncs uViewport/uDpr as well (covers callers that resize between drawPlan calls).
      this._applyProgramUniforms();
      this._samplersProgram = this.program;
    }
    return this;
  }

  // M10: single-owner buffer allocation. This renderer creates
  // this.instanceBuffer and hands it to gpu-uploader's instance uploader,
  // which is the ONLY allocator for its data store (initial bufferData,
  // retained-handle growth via grow()). The shared per-context state cache
  // dedups ARRAY_BUFFER binds; there is no second allocator for this buffer.
  _bindArrayBuffer(buffer) {
    const gl = this.gl;
    if (typeof gl.bindBuffer !== 'function') return;
    const target = gl.ARRAY_BUFFER !== undefined ? gl.ARRAY_BUFFER : 0x8892;
    if (this._glStateCache && typeof this._glStateCache.bindBuffer === 'function') {
      this._glStateCache.bindBuffer(target, buffer);
    } else {
      gl.bindBuffer(target, buffer);
    }
  }

  _invalidateBufferBindingCache() {
    if (this._glStateCache && typeof this._glStateCache.invalidate === 'function') {
      this._glStateCache.invalidate('buffers');
    }
  }

  // M1447 R1 P1: public hook for external frame-reset helpers (e.g. a future
  // boot.mjs resetRendererFrameCaches hookup) to drop the cached ARRAY_BUFFER
  // binding after foreign GL work. Renderer entry points already invalidate
  // themselves, so this is belt-and-suspenders; wiring boot.mjs is a follow-up
  // outside this mission's scope.
  invalidateBufferBindCache() {
    this._invalidateBufferBindingCache();
  }

  _uploadSourceViews(view, byteLimit) {
    const buffer = view.buffer;
    const byteOffset = view.byteOffset;
    if (this._uploadViewsBuffer === buffer
      && this._uploadViewsBytesOffset === byteOffset
      && this._uploadViewsBytesLength === byteLimit
      && this._uploadByteView) {
      return this._uploadByteView;
    }
    const bytes = new Uint8Array(buffer, byteOffset, byteLimit);
    this._uploadViewsBuffer = buffer;
    this._uploadViewsBytesOffset = byteOffset;
    this._uploadViewsBytesLength = byteLimit;
    this._uploadByteView = bytes;
    this._uploadWordView = ((byteOffset & 3) === 0 && (byteLimit & 3) === 0)
      ? new Uint32Array(buffer, byteOffset, byteLimit >>> 2)
      : null;
    return bytes;
  }

  _syncUploaderCapacity() {
    const uploader = this._instanceUploader;
    const cap = uploader.capacityInstances;
    if (cap !== this._gpuCapacityInstances) this._gpuCapacityInstances = cap;
    const bytes = uploader.byteLength;
    if (bytes !== this.instanceBufferBytes) {
      this.instanceBufferBytes = bytes;
      this._stats.instanceBufferBytes = bytes;
    }
  }

  _stagingWordsFor(bytes) {
    if (this._stagingWordsSource === bytes) return this._stagingWords;
    this._stagingWordsSource = bytes;
    this._stagingWords = ((bytes.byteOffset & 3) === 0 && (bytes.byteLength & 3) === 0)
      ? new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2)
      : null;
    return this._stagingWords;
  }

  // Automatic dirty tracking: compare the incoming used span against the
  // uploader's CPU staging mirror of the GPU-resident bytes. Emits flattened
  // instance-aligned dirty runs into the reused _dirtyRangeScratch buffer (no
  // per-instance range objects on the steady-state path). Contiguous dirty
  // instances coalesce; a clean 176-byte instance is wider than the 64-byte
  // gap merge, so the scan is already merge-equivalent.
  _collectDirtyFlatRanges(byteView, byteLimit) {
    const strideBytes = INSTANCE_STRIDE_BYTES;
    const uploader = this._instanceUploader;
    const staging = uploader.bytes;
    const stagingLen = staging ? staging.byteLength : 0;
    let scratch = this._dirtyRangeScratch;
    if (!staging) {
      scratch[0] = 0;
      scratch[1] = byteLimit;
      return 1;
    }
    const stagingWords = this._stagingWordsFor(staging);
    const words = this._uploadWordView;
    const instanceCount = Math.ceil(byteLimit / strideBytes);
    let rangeCount = 0;
    let runStart = -1;
    let runEnd = -1;
    for (let inst = 0; inst < instanceCount; inst += 1) {
      const byteStart = inst * strideBytes;
      const byteEnd = Math.min(byteStart + strideBytes, byteLimit);
      let dirty = false;
      if (words && stagingWords) {
        const wordStart = byteStart >>> 2;
        const wordEnd = byteEnd >>> 2;
        const stagingWordLen = stagingWords.length;
        for (let w = wordStart; w < wordEnd; w += 1) {
          if (w >= stagingWordLen || words[w] !== stagingWords[w]) {
            dirty = true;
            break;
          }
        }
      } else {
        for (let b = byteStart; b < byteEnd; b += 1) {
          if (b >= stagingLen || byteView[b] !== staging[b]) {
            dirty = true;
            break;
          }
        }
      }
      if (dirty) {
        if (runStart < 0) runStart = byteStart;
        runEnd = byteEnd;
      } else if (runStart >= 0) {
        if ((rangeCount + 1) * 2 > scratch.length) {
          const grown = new Int32Array(Math.max((rangeCount + 1) * 2, scratch.length * 2));
          grown.set(scratch);
          scratch = grown;
          this._dirtyRangeScratch = grown;
        }
        scratch[rangeCount * 2] = runStart;
        scratch[rangeCount * 2 + 1] = runEnd;
        rangeCount += 1;
        runStart = -1;
        runEnd = -1;
      }
    }
    if (runStart >= 0) {
      if ((rangeCount + 1) * 2 > scratch.length) {
        const grown = new Int32Array(Math.max((rangeCount + 1) * 2, scratch.length * 2));
        grown.set(scratch);
        scratch = grown;
        this._dirtyRangeScratch = grown;
      }
      scratch[rangeCount * 2] = runStart;
      scratch[rangeCount * 2 + 1] = runEnd;
      rangeCount += 1;
    }
    return rangeCount;
  }

  _ensureInstanceBufferCapacity(count) {
    if (count <= this._gpuCapacityInstances) return;
    // M10: growth may follow foreign GL work (direct/re-entrant call);
    // invalidate the bind cache first so the uploader's bufferData reallocates
    // this.instanceBuffer (same WebGLBuffer handle) and never a foreign bound
    // buffer.
    this._invalidateBufferBindingCache();
    this._instanceUploader.grow(count);
    this._syncUploaderCapacity();
  }

  _uploadInstances(instances, count, options) {
    // M1447 R1 P1: public/re-entrant entry (also called directly by probes and
    // tools). Foreign code may have rebound ARRAY_BUFFER since the last AIR
    // bind, so never trust the cache for this upload's first bind (before the
    // skip returns). Within one drawPlan operation the first bind still warms
    // the cache for the subsequent post-upload/attrib binds.
    this._invalidateBufferBindingCache();
    if (count <= 0) return 0;
    const uploader = this._instanceUploader;
    const totalFloats = count * INSTANCE_STRIDE_FLOATS;
    let view = instances;
    if (instances.length !== totalFloats) {
      if (this._uploadViewSource === instances
        && this._uploadViewCount === count
        && this._uploadView) {
        view = this._uploadView;
      } else {
        view = instances.subarray(0, totalFloats);
        this._uploadViewSource = instances;
        this._uploadViewCount = count;
        this._uploadView = view;
      }
    }
    if (!ArrayBuffer.isView(view) || typeof view.byteLength !== 'number') {
      throw new TypeError('_uploadInstances: instances must be an ArrayBuffer view');
    }
    // Exact used span (count * stride), never uninitialized capacity, and
    // never past the source view bounds.
    const rawByteLimit = Math.min(view.byteLength, totalFloats * FLOAT_BYTES);
    const byteLimit = rawByteLimit - (rawByteLimit % FLOAT_BYTES);
    if (byteLimit <= 0) return 0;
    const byteView = this._uploadSourceViews(view, byteLimit);

    const explicitRanges = options && typeof options === 'object'
      ? firstDefined(options.dirtyRanges, options.dirtyByteRanges, options.dirtyRange)
      : undefined;
    let explicitMerged = null;
    let rangeCount = 0;
    let autoTracked = false;
    if (explicitRanges !== undefined && explicitRanges !== null) {
      // Explicit dirty byte ranges (tuples [start,end], {byteStart,byteEnd},
      // {byteOffset,byteLength} or {start,end}) use the same gpu-uploader
      // merge contract and are clamped to the used source span.
      explicitMerged = mergeByteRanges(explicitRanges, {
        gapBytes: INSTANCE_UPLOAD_MERGE_GAP_BYTES,
        alignBytes: INSTANCE_UPLOAD_ALIGN_BYTES,
        maxByteLength: byteLimit,
      });
      rangeCount = explicitMerged.length;
    } else {
      autoTracked = true;
      rangeCount = this._collectDirtyFlatRanges(byteView, byteLimit);
    }
    const uploadStats = this._instanceUploadStats;
    // Retry ranges left queued by a previously failed flush: the staging
    // mirror is already ahead of the GPU for those bytes, so a diff-only
    // upload would otherwise skip them.
    let retryCalls = 0;
    let retryBytes = 0;
    if (uploader.pendingDirtyCount > 0) {
      try {
        const retried = uploader.flushUploads();
        retryCalls = retried.calls;
        retryBytes = retried.bytesUploaded;
        this._uploadFlushCalls += retryCalls;
        this._uploadFlushBytes += retryBytes;
      } catch (err) {
        const snap = uploader.snapshot();
        const partialCalls = snap.bufferSubDataCalls - this._uploadFlushCalls;
        const partialBytes = snap.bufferSubDataBytes - this._uploadFlushBytes;
        this._uploadFlushCalls = snap.bufferSubDataCalls;
        this._uploadFlushBytes = snap.bufferSubDataBytes;
        uploadStats.lastRangeCount = partialCalls;
        uploadStats.lastBytesUploaded = partialBytes;
        if (partialCalls > 0) {
          uploadStats.uploads += 1;
          uploadStats.bufferSubDataCalls += partialCalls;
          uploadStats.bytesUploaded += partialBytes;
          this._stats.instanceUploadBytes += partialBytes;
          this._stats.uploadBytes += partialBytes;
          this._stats.instanceUploadCalls += partialCalls;
        }
        throw err;
      }
    }
    if (rangeCount === 0) {
      if (retryCalls === 0) {
        uploadStats.skippedUnchanged += 1;
        uploadStats.lastRangeCount = 0;
        uploadStats.lastBytesUploaded = 0;
        return 0;
      }
      uploadStats.uploads += 1;
      uploadStats.bufferSubDataCalls += retryCalls;
      uploadStats.bytesUploaded += retryBytes;
      this._stats.instanceUploadBytes += retryBytes;
      this._stats.uploadBytes += retryBytes;
      this._stats.instanceUploadCalls += retryCalls;
      uploadStats.lastRangeCount = retryCalls;
      uploadStats.lastBytesUploaded = retryBytes;
      return retryBytes;
    }

    const flat = this._dirtyRangeScratch;
    let calls = retryCalls;
    let uploadedBytes = retryBytes;
    try {
      // Stage each dirty range into the uploader's CPU mirror (copy) and queue
      // it; flushUploads merges (64-byte gap / 4-byte alignment), binds the
      // retained instanceBuffer through the shared state cache and issues the
      // minimal bufferSubData calls (growth reallocates the same handle once).
      for (let i = 0; i < rangeCount; i += 1) {
        const start = explicitMerged ? explicitMerged[i][0] : flat[i * 2];
        const end = explicitMerged ? explicitMerged[i][1] : flat[i * 2 + 1];
        if (end <= start || start < 0 || end > byteLimit) continue;
        uploader.writeBytes(start, byteView.subarray(start, end));
      }
      const result = uploader.flushUploads();
      calls += result.calls;
      uploadedBytes += result.bytesUploaded;
      this._uploadFlushCalls += result.calls;
      this._uploadFlushBytes += result.bytesUploaded;
    } catch (err) {
      const snap = uploader.snapshot();
      const partialCalls = snap.bufferSubDataCalls - this._uploadFlushCalls;
      const partialBytes = snap.bufferSubDataBytes - this._uploadFlushBytes;
      this._uploadFlushCalls = snap.bufferSubDataCalls;
      this._uploadFlushBytes = snap.bufferSubDataBytes;
      calls += partialCalls;
      uploadedBytes += partialBytes;
      uploadStats.lastRangeCount = calls;
      uploadStats.lastBytesUploaded = uploadedBytes;
      if (calls > 0) {
        uploadStats.uploads += 1;
        uploadStats.bufferSubDataCalls += calls;
        uploadStats.bytesUploaded += uploadedBytes;
        this._stats.instanceUploadBytes += uploadedBytes;
        this._stats.uploadBytes += uploadedBytes;
        this._stats.instanceUploadCalls += calls;
      }
      throw err;
    }
    this._syncUploaderCapacity();
    if (calls > 0) {
      uploadStats.uploads += 1;
      uploadStats.bufferSubDataCalls += calls;
      uploadStats.bytesUploaded += uploadedBytes;
      if (autoTracked && uploadedBytes >= byteLimit) uploadStats.fullUploads += 1;
      this._stats.instanceUploadBytes += uploadedBytes;
      this._stats.uploadBytes += uploadedBytes;
      this._stats.instanceUploadCalls += calls;
    }
    uploadStats.lastRangeCount = calls;
    uploadStats.lastBytesUploaded = uploadedBytes;
    return uploadedBytes;
  }

  get instanceUploadStats() {
    const s = this._instanceUploadStats;
    return {
      uploads: s.uploads,
      bufferSubDataCalls: s.bufferSubDataCalls,
      bytesUploaded: s.bytesUploaded,
      fullUploads: s.fullUploads,
      skippedUnchanged: s.skippedUnchanged,
      growthReallocations: this._instanceUploader ? this._instanceUploader.growthEvents : 0,
      lastRangeCount: s.lastRangeCount,
      lastBytesUploaded: s.lastBytesUploaded,
    };
  }

  // M1478: account for one emitted gl.drawArraysInstanced call. Reads only
  // renderer state already in scope (no GL queries, no allocations): compares
  // the effective state at this draw against the previously emitted draw in
  // the same frame and increments exactly one reason bucket plus `total`, so
  // the reason counters always sum to `total` === `drawCalls`.
  _recordDrawCall() {
    const s = this._stats;
    const b = s.drawCallsByReason;
    s.drawCalls += 1;
    if (!this._drawReasonHasPrev) {
      b.other += 1;
    } else if (this._passBoundaryPending) {
      b.pass += 1;
    } else if (this._frameProgram !== this._drawReasonProgram) {
      b.program += 1;
    } else if (this._scissorOn !== this._drawReasonScissorOn
      || (this._scissorOn && (this._scissorX !== this._drawReasonScissorX
        || this._scissorY !== this._drawReasonScissorY
        || this._scissorW !== this._drawReasonScissorW
        || this._scissorH !== this._drawReasonScissorH))) {
      b.scissor += 1;
    } else if (this._frameTexture !== this._drawReasonTexture) {
      b.texture += 1;
    } else if (this._frameGradTexture !== this._drawReasonGradTexture) {
      b.grad += 1;
    } else if (this._frameClipTexture !== this._drawReasonClipTexture) {
      b.clip += 1;
    } else {
      b.other += 1;
    }
    b.total += 1;
    this._passBoundaryPending = false;
    this._drawReasonHasPrev = true;
    this._drawReasonProgram = this._frameProgram;
    this._drawReasonTexture = this._frameTexture;
    this._drawReasonGradTexture = this._frameGradTexture;
    this._drawReasonClipTexture = this._frameClipTexture;
    this._drawReasonScissorOn = this._scissorOn;
    this._drawReasonScissorX = this._scissorX;
    this._drawReasonScissorY = this._scissorY;
    this._drawReasonScissorW = this._scissorW;
    this._drawReasonScissorH = this._scissorH;
  }

  _bindInstanceAttribOffsets(firstInstance) {
    const gl = this.gl;
    // M989: vertexAttribPointer captures the ARRAY_BUFFER bound at call time
    // into the bound VAO. Bind instanceBuffer explicitly instead of relying
    // on whichever buffer ambient code left bound — a foreign ARRAY_BUFFER
    // binding here would silently repoint loc 1..11 at the wrong buffer.
    // M1447: routed through the shared bind cache so upload + draw batches in
    // one frame issue a single GL bind; the cache is invalidated at every
    // external-state handoff boundary (frame start, drawPlan restore, external
    // restore), so the bind is always re-issued when foreign code touched it.
    // M1447 R1 P1: a direct/external call (outside the _drawPlanImpl batch
    // scope) follows unknown foreign GL work, so invalidate before binding;
    // internal batch calls inside one drawPlan operation keep deduping.
    if (this._drawBindScopeDepth === 0) this._invalidateBufferBindingCache();
    this._bindArrayBuffer(this.instanceBuffer);
    const baseBytes = firstInstance * INSTANCE_STRIDE_BYTES;
    for (let ai = 0; ai < INSTANCE_ATTRIBS.length; ai += 1) {
      const attrib = INSTANCE_ATTRIBS[ai];
      gl.vertexAttribPointer(
        attrib.location,
        attrib.size,
        gl.FLOAT,
        false,
        INSTANCE_STRIDE_BYTES,
        baseBytes + attrib.offsetFloats * FLOAT_BYTES,
      );
    }
  }

  // --- M1484 / Phase D: bit-plane stencil clip stack integration -----------------
  // stencil-clip.mjs is the single stencil clip implementation: mask-bit writes,
  // content overlays, empty-clip NEVER state and depth overflow all go through it.
  _clipContractError(field, reason, valueSummary, cause, code) {
    const violation = {
      index: null,
      nodeId: null,
      field,
      reason: cause && cause.message ? `${reason}: ${cause.message}` : reason,
      valueSummary: valueSummary === undefined || valueSummary === null ? null : String(valueSummary),
    };
    if (code !== undefined && code !== null) violation.code = String(code);
    const err = new RenderContractError([violation], 1);
    if (cause !== undefined && cause !== null) err.cause = cause;
    return err;
  }

  _ensureStencilClipStack() {
    if (this._stencilClipStack) return this._stencilClipStack;
    const gl = this.gl;
    for (const method of ['enable', 'disable', 'colorMask', 'stencilMask', 'stencilFunc', 'stencilOp',
      'createProgram', 'createShader', 'shaderSource', 'compileShader', 'linkProgram',
      'createVertexArray', 'bindVertexArray', 'createBuffer', 'bindBuffer', 'bufferData',
      'enableVertexAttribArray', 'vertexAttribPointer', 'useProgram', 'drawArrays']) {
      if (typeof gl[method] !== 'function') {
        throw this._clipContractError('clip-path', `stencil clip stack requires gl.${method}`, null, null);
      }
    }
    const program = compileShaderProgram(gl, STENCIL_CLIP_VERTEX_SHADER, STENCIL_CLIP_FRAGMENT_SHADER);
    const vao = gl.createVertexArray();
    const buffer = gl.createBuffer();
    // M10: retain the mask-geometry VBO store across frames — grow via
    // bufferData only when a larger shape arrives, otherwise bufferSubData
    // into the existing store (no per-clip-draw bufferData reallocation).
    let maskBufferBytes = 0;
    const uniforms = {
      viewport: typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(program, 'uViewport') : null,
      scroll: typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(program, 'uClipScroll') : null,
    };
    const drawGeometry = (vertices, mode) => {
      let prevProgram = null;
      let prevVao = null;
      let prevBuffer = null;
      let queried = false;
      try {
        if (typeof gl.getParameter === 'function') {
          prevProgram = gl.getParameter(gl.CURRENT_PROGRAM);
          prevVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
          prevBuffer = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
          queried = prevProgram !== undefined && prevVao !== undefined && prevBuffer !== undefined;
        }
      } catch {
        prevProgram = null;
        prevVao = null;
        prevBuffer = null;
        queried = false;
      }
      try {
        gl.useProgram(program);
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        const verticesBytes = vertices.byteLength;
        if (verticesBytes > maskBufferBytes || typeof gl.bufferSubData !== 'function') {
          gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.DYNAMIC_DRAW);
          maskBufferBytes = verticesBytes;
        } else {
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, vertices);
        }
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        if (uniforms.viewport != null && typeof gl.uniform2f === 'function') {
          gl.uniform2f(uniforms.viewport, Math.max(1, this.width), Math.max(1, this.height));
        }
        if (uniforms.scroll != null && typeof gl.uniform2f === 'function') {
          gl.uniform2f(uniforms.scroll, this._clipScrollX, this._clipScrollY);
        }
        gl.drawArrays(mode, 0, vertices.length / 2);
      } finally {
        let restored = false;
        try {
          if (typeof gl.useProgram === 'function' && prevProgram !== undefined) gl.useProgram(prevProgram);
          if (typeof gl.bindVertexArray === 'function' && prevVao !== undefined) gl.bindVertexArray(prevVao);
          if (typeof gl.bindBuffer === 'function' && prevBuffer !== undefined) {
            gl.bindBuffer(gl.ARRAY_BUFFER, prevBuffer);
          }
          restored = queried && typeof gl.ARRAY_BUFFER !== 'undefined';
        } catch { /* state restore is best-effort; the renderer re-applies its own state */ }
        // M562: when the ambient program/VAO/buffer were queried and restored
        // exactly, the renderer's frame caches still describe live GL state
        // (the mask pass ran inside one drawPlan where those caches were just
        // applied), so keep them instead of forcing the next batch to
        // re-issue useProgram/bindVertexArray/bindBuffer. Any failed or
        // unreadable restore still invalidates.
        if (!restored) {
          this._frameProgram = UNKNOWN;
          this._vaoBoundThisFrame = false;
          this._invalidateBufferBindingCache();
        }
      }
    };
    const stack = createStencilClipStack(gl, { drawGeometry });
    this._stencilClipStack = stack;
    this._stencilClipOwned = { program, vao, buffer };
    return stack;
  }

  _rememberStencilShape(tableKey, tableVersion, slot, shape) {
    if (!tableKey || tableVersion === undefined) return;
    let perTable = this._clipStencilVersionCache.get(tableKey);
    if (!perTable || perTable.version !== tableVersion) {
      perTable = { version: tableVersion, bySlot: new Map() };
      this._clipStencilVersionCache.set(tableKey, perTable);
    }
    perTable.bySlot.set(slot, shape);
  }

  _stencilShapeForSlot(clipTableRef, slot) {
    // M37: cache the stencil shape per (versioned table, slot) and by shape
    // content across table resets/rebuilds. Cached shapes carry a
    // pre-normalized geometry symbol, so polygon validation + ear-clip
    // triangulation run once per unique clip shape instead of once per
    // clipped run per frame. Cache hits return the same object, which is
    // what makes stencil-clip's flatten/bbox memos hit as well.
    const tableKey = clipTableRef !== null && typeof clipTableRef === 'object' ? clipTableRef : null;
    let tableVersion;
    if (tableKey) {
      const v = tableKey.version;
      if (typeof v === 'number' && Number.isFinite(v)) {
        tableVersion = v;
        const perTable = this._clipStencilVersionCache.get(tableKey);
        if (perTable && perTable.version === v) {
          const cached = perTable.bySlot.get(slot);
          if (cached !== undefined) return cached;
        }
      }
    }
    let shape = null;
    try {
      shape = readClipShapeFromTable(clipTableRef, slot);
    } catch (err) {
      throw this._clipContractError('clip-path', 'invalid clip table geometry', `slot=${slot}`, err);
    }
    if (!shape) {
      throw this._clipContractError('clip-path', 'missing or invalid clip shape for stencil clip slot', `slot=${slot}`, null);
    }
    let stencilShape;
    let contentKey;
    if (shape.type === 'polygon') {
      const points = shape.points;
      if (!points || points.length < 3) {
        throw this._clipContractError('clip-path', 'invalid polygon clip shape', `points=${points ? points.length : 0}`, null);
      }
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (let i = 0; i < points.length; i += 1) {
        const px = points[i][0];
        const py = points[i][1];
        if (!Number.isFinite(px) || !Number.isFinite(py)) {
          throw this._clipContractError('clip-path', 'invalid polygon clip shape', `index=${i}`, null);
        }
        if (px < x0) x0 = px;
        if (px > x1) x1 = px;
        if (py < y0) y0 = py;
        if (py > y1) y1 = py;
      }
      // Degenerate polygons (zero-extent bounds or collinear vertices) are valid
      // empty clip regions: bypass the stack's normalize (which rejects them)
      // and paint the run with stencil func NEVER instead.
      if (!(x1 > x0) || !(y1 > y0)) return null;
      const ax = points[0][0];
      const ay = points[0][1];
      let fanArea = 0;
      for (let i = 1; i < points.length - 1; i += 1) {
        const bx = points[i][0];
        const by = points[i][1];
        const cx = points[i + 1][0];
        const cy = points[i + 1][1];
        fanArea += Math.abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax));
      }
      if (!(fanArea > 0)) return null;
      stencilShape = { kind: 'polygon', points, fillRule: shape.fillRule };
      contentKey = `p|${String(shape.fillRule)}|`;
      for (let i = 0; i < points.length; i += 1) {
        contentKey += `${points[i][0]},${points[i][1]};`;
      }
    } else if (shape.type === 'inset') {
      // Zero-area inset (clamped rect()/xywh()) is a valid empty clip region.
      if (shape.rect[2] === 0 || shape.rect[3] === 0) return null;
      const h = shape.round.horizontal;
      const v = shape.round.vertical;
      stencilShape = {
        kind: 'inset',
        rect: shape.rect,
        radii: [[h[0], v[0]], [h[1], v[1]], [h[2], v[2]], [h[3], v[3]]],
      };
      contentKey = `i|${shape.rect[0]},${shape.rect[1]},${shape.rect[2]},${shape.rect[3]}|${h[0]},${h[1]},${h[2]},${h[3]}|${v[0]},${v[1]},${v[2]},${v[3]}`;
    } else if (shape.type === 'circle') {
      // Zero-radius circle (emptyClipShape) is a valid empty clip region.
      if (shape.radius === 0) return null;
      stencilShape = { kind: 'circle', cx: shape.center[0], cy: shape.center[1], rx: shape.radius };
      contentKey = `c|${shape.center[0]},${shape.center[1]}|${shape.radius}`;
    } else if (shape.type === 'ellipse') {
      if (shape.radiusX === 0 || shape.radiusY === 0) return null;
      stencilShape = {
        kind: 'ellipse',
        cx: shape.center[0],
        cy: shape.center[1],
        rx: shape.radiusX,
        ry: shape.radiusY,
      };
      contentKey = `e|${shape.center[0]},${shape.center[1]}|${shape.radiusX},${shape.radiusY}`;
    } else {
      throw this._clipContractError('clip-path', 'unsupported clip shape type for stencil clip', shape.type, null);
    }
    const cachedContent = this._clipStencilContentCache.get(contentKey);
    if (cachedContent !== undefined) {
      this._rememberStencilShape(tableKey, tableVersion, slot, cachedContent);
      return cachedContent;
    }
    // Pre-normalize once (best effort): shapes the stack rejects keep the
    // exact drawClipped error path by passing through without the symbol.
    let normalized = null;
    try {
      normalized = normalizeClipShape(stencilShape);
    } catch (_e) {
      normalized = null;
    }
    if (normalized) {
      Object.defineProperty(stencilShape, STENCIL_CLIP_PRE_NORMALIZED, {
        value: normalized,
        enumerable: false,
        configurable: true,
      });
    }
    if (this._clipStencilContentCache.size >= 256) this._clipStencilContentCache.clear();
    this._clipStencilContentCache.set(contentKey, stencilShape);
    this._rememberStencilShape(tableKey, tableVersion, slot, stencilShape);
    return stencilShape;
  }

  // Draw a contiguous instance range. With the builtin shader (shaderOnlyClip) the fragment
  // shader resolves both aClipRect and CLIP_PATH coverage per instance, so the whole range
  // draws in one instanced call; other programs split CLIP_PATH ranges into clip-state runs
  // drawn through the bit-plane stencil clip stack (push -> draw -> pop).
  // `hasClipHint` (M37): when the caller already scanned exactly this range, pass
  // `scan.hasClipPath` to skip the pre-scan below; `undefined` keeps the internal scan.
  _drawInstanceRange(first, n, uploadData, clipTableRef, program, hasClipHint) {
    const gl = this.gl;
    const stride = INSTANCE_STRIDE_FLOATS;
    if (this._deferredProgramHandle || this._deferredProgramFailure) {
      if (getDeferredLinkState(this) === 'pending') return;
      materializeDeferredBuiltinProgram(this);
    }
    if (n <= 0) return;
    let hasClip = hasClipHint === true;
    if (hasClipHint === undefined) {
      for (let i = 0; i < n; i += 1) {
        const flags = Math.round(uploadData[(first + i) * stride + PARAMS_OFFSET + 3]);
        if ((flags & INSTANCE_FLAGS.CLIP_PATH) !== 0) {
          hasClip = true;
          break;
        }
      }
    }
    if (!hasClip) {
      this._trackInstanceClips(uploadData, first, n, false);
      this._bindInstanceAttribOffsets(first);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
      this._recordDrawCall();
      this._stats.instanceCount += n;
      return;
    }
    const shaderOnlyClip = Boolean(this._builtinShaderClipActive && program === this.program);
    if (shaderOnlyClip) {
      for (let k = 0; k < n; k += 1) {
        const base = (first + k) * stride;
        if ((Math.round(uploadData[base + PARAMS_OFFSET + 3]) & INSTANCE_FLAGS.CLIP_PATH) !== 0) {
          const slot = Math.round(uploadData[base + PARAMS_OFFSET + 2]);
          if (slot < 0) {
            throw this._clipContractError('clip-path', 'CLIP_PATH instance has no clip table slot', `slot=${slot}`, null);
          }
        }
      }
      this._useProgramTracked(program);
      this._trackInstanceClips(uploadData, first, n, true);
      this._bindInstanceAttribOffsets(first);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
      this._recordDrawCall();
      this._stats.instanceCount += n;
      return;
    }
    const stack = this._ensureStencilClipStack();
    let i = 0;
    while (i < n) {
      const base = (first + i) * stride;
      const flags = Math.round(uploadData[base + PARAMS_OFFSET + 3]);
      const clipped = (flags & INSTANCE_FLAGS.CLIP_PATH) !== 0;
      const slot = Math.round(uploadData[base + PARAMS_OFFSET + 2]);
      let j = i + 1;
      while (j < n) {
        const jBase = (first + j) * stride;
        const jFlags = Math.round(uploadData[jBase + PARAMS_OFFSET + 3]);
        const jClipped = (jFlags & INSTANCE_FLAGS.CLIP_PATH) !== 0;
        const jSlot = Math.round(uploadData[jBase + PARAMS_OFFSET + 2]);
        if (jClipped !== clipped) break;
        if (clipped && jSlot !== slot) break;
        j += 1;
      }
      const runLen = j - i;
      if (!clipped) {
        this._trackInstanceClips(uploadData, first + i, runLen, false);
        this._bindInstanceAttribOffsets(first + i);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, runLen);
        this._recordDrawCall();
        this._stats.instanceCount += runLen;
      } else {
        if (slot < 0) {
          throw this._clipContractError('clip-path', 'CLIP_PATH instance has no clip table slot', `slot=${slot}`, null);
        }
        const shape = this._stencilShapeForSlot(clipTableRef, slot);
        const drawClippedContent = () => {
          this._useProgramTracked(program);
          this._trackInstanceClips(uploadData, first + i, runLen, true);
          this._bindInstanceAttribOffsets(first + i);
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, runLen);
          this._recordDrawCall();
          this._stats.instanceCount += runLen;
        };
        // Empty clip regions and non-empty shapes both go through stencil-clip.mjs:
        // pushEmpty() keeps the run's NEVER semantics and instance accounting inside
        // the single stencil implementation; non-empty shapes use drawClipped(),
        // which captures the ambient GL state once for push + content + pop instead
        // of replaying a full snapshot per phase.
        if (shape === null) {
          const pushed = stack.pushEmpty();
          if (pushed.mode !== 'stencil' && pushed.mode !== 'empty') {
            stack.pop();
            throw this._clipContractError(
              'clip-path',
              'clip nesting depth exceeds the stencil bit budget (>7 levels); an FBO mask overflow layer is required for deeper nesting',
              `depth=${pushed.depth}`,
              null,
              STENCIL_CLIP_ERROR_CODES.DEPTH_EXCEEDED,
            );
          }
          try {
            const descriptor = stack.prepareForContentDraw();
            try {
              drawClippedContent();
            } finally {
              if (descriptor && typeof descriptor.restore === 'function') descriptor.restore();
            }
          } finally {
            stack.pop();
          }
        } else {
          const pushed = stack.drawClipped(shape, drawClippedContent);
          if (pushed.mode !== 'stencil') {
            throw this._clipContractError(
              'clip-path',
              'clip nesting depth exceeds the stencil bit budget (>7 levels); an FBO mask overflow layer is required for deeper nesting',
              `depth=${pushed.depth}`,
              null,
              STENCIL_CLIP_ERROR_CODES.DEPTH_EXCEEDED,
            );
          }
        }
      }
      i = j;
    }
  }

  _scanBatchInstances(instances, first, n) {
    const out = this._scanResult;
    out.needGrad = false;
    out.hasTextured = false;
    out.texturedPage = -1;
    out.mixedPages = false;
    out.backdropCount = 0;
    out.backdropPage = -1;
    out.mixedBackdropPages = false;
    out.hasClipPath = false;
    const stride = INSTANCE_STRIDE_FLOATS;
    let base = first * stride + PARAMS_OFFSET;
    for (let i = 0; i < n; i += 1, base += stride) {
      const kind = Math.round(instances[base]);
      // M37: read the flags word once per instance (clip + glyph-gradient).
      const flags = Math.round(instances[base + 3]);
      if ((flags & INSTANCE_FLAGS.CLIP_PATH) !== 0) out.hasClipPath = true;
      if (kind === RENDER_KIND.BACKDROP_BLUR) {
        out.backdropCount += 1;
        const backdropPage = Math.round(instances[base + 1]);
        if (out.backdropPage < 0) out.backdropPage = backdropPage;
        else if (out.backdropPage !== backdropPage) out.mixedBackdropPages = true;
      }
      if (kind === RENDER_KIND.LINEAR_GRAD || kind === RENDER_KIND.RADIAL_GRAD || kind === CONIC_GRAD_KIND
        || (flags & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL) !== 0) {
        // M900 conic samples uGradTable too; M820 glyph gradient fills share it.
        out.needGrad = true;
      }
      if (isTexturedRenderKind(kind) && kind !== RENDER_KIND.BACKDROP_BLUR) {
        out.hasTextured = true;
        const page = Math.round(instances[base + 1]);
        if (out.texturedPage < 0) out.texturedPage = page;
        else if (out.texturedPage !== page) out.mixedPages = true;
      }
    }
    return out;
  }

  // Contiguous non-backdrop runs inside one batch range. Allocation-free by
  // construction: run boundaries are recomputed inline in the draw loop from
  // uploadData (stride walk), so no per-frame arrays are built here.
  _isBackdropInstance(instances, index) {
    return Math.round(instances[index * INSTANCE_STRIDE_FLOATS + PARAMS_OFFSET]) === RENDER_KIND.BACKDROP_BLUR;
  }

  // resolveBackdrop=true only when backdrop instances in this batch actually
  // draw (foreign-program batches). Then the batch must bind a main texture
  // even when it has no non-backdrop textured kinds; page precedence is
  // batch.texturePage > non-backdrop texturedPage > backdrop page > 0.
  _resolveBatchTexture(batch, scan, textures, resolveBackdrop) {
    const out = this._texResult;
    out.handle = null;
    out.page = batch.texturePage;
    out.missing = false;
    if (!scan.hasTextured && !resolveBackdrop) return out;
    if (batch.texture !== undefined && batch.texture !== null) {
      const handle = sanitizeTextureHandle(batch.texture);
      if (handle) {
        out.handle = handle;
        return out;
      }
    }
    let page = batch.texturePage !== undefined && batch.texturePage >= 0 ? batch.texturePage : scan.texturedPage;
    if (page < 0 && resolveBackdrop) page = scan.backdropPage;
    if (page < 0) page = 0;
    out.page = page;
    const handle = lookupTexture(textures, page);
    if (handle) {
      out.handle = handle;
      return out;
    }
    out.missing = true;
    return out;
  }

  _trackInstanceClips(instances, first, n, hasClip) {
    const clip = this._lastClip;
    const stats = this._stats;
    // M51: keep the running clip in locals and write the 4-slot record once
    // per range instead of per instance (identical clipChanges accounting).
    let cx = clip[0];
    let cy = clip[1];
    let cw = clip[2];
    let ch = clip[3];
    let hasPrev = this._hasLastClip;
    if (hasClip === false) {
      // M37: the caller already proved no CLIP_PATH flag in this range; skip
      // the per-instance flags read (only clip-rect stats remain).
      let base = first * INSTANCE_STRIDE_FLOATS + CLIP_OFFSET;
      for (let i = 0; i < n; i += 1, base += INSTANCE_STRIDE_FLOATS) {
        const x = instances[base];
        const y = instances[base + 1];
        const w = instances[base + 2];
        const h = instances[base + 3];
        const disabled = w < 0 || h < 0;
        const lx = disabled ? 0 : x;
        const ly = disabled ? 0 : y;
        const lw = disabled ? -1 : w;
        const lh = disabled ? 0 : h;
        if (hasPrev) {
          if (cx !== lx || cy !== ly || cw !== lw || ch !== lh) {
            stats.clipChanges += 1;
          }
        }
        cx = lx;
        cy = ly;
        cw = lw;
        ch = lh;
        hasPrev = true;
      }
      clip[0] = cx;
      clip[1] = cy;
      clip[2] = cw;
      clip[3] = ch;
      this._hasLastClip = hasPrev;
      return;
    }
    let clipped = 0;
    for (let i = 0; i < n; i += 1) {
      const base = (first + i) * INSTANCE_STRIDE_FLOATS + CLIP_OFFSET;
      if ((Math.round(instances[base - CLIP_OFFSET + PARAMS_OFFSET + 3]) & INSTANCE_FLAGS.CLIP_PATH) !== 0) clipped += 1;
      const x = instances[base];
      const y = instances[base + 1];
      const w = instances[base + 2];
      const h = instances[base + 3];
      const disabled = w < 0 || h < 0;
      const lx = disabled ? 0 : x;
      const ly = disabled ? 0 : y;
      const lw = disabled ? -1 : w;
      const lh = disabled ? 0 : h;
      if (hasPrev) {
        if (cx !== lx || cy !== ly || cw !== lw || ch !== lh) {
          stats.clipChanges += 1;
        }
      }
      cx = lx;
      cy = ly;
      cw = lw;
      ch = lh;
      hasPrev = true;
    }
    if (clipped > 0) stats.clippedInstances += clipped;
    clip[0] = cx;
    clip[1] = cy;
    clip[2] = cw;
    clip[3] = ch;
    this._hasLastClip = hasPrev;
  }

  _applyBatchScissor(scissor) {
    const gl = this.gl;
    if (scissor && typeof scissor.length === 'number' && scissor.length >= 4 && gl.SCISSOR_TEST !== undefined) {
      const scissorWasOn = this._scissorOn;
      if (!scissorWasOn) {
        gl.enable(gl.SCISSOR_TEST);
        this._scissorOn = true;
      }
      const dpr = this.dpr;
      const x = Math.round(Number(scissor[0]) * dpr);
      const y = Math.round(Number(scissor[1]) * dpr);
      const w = Math.max(0, Math.round(Number(scissor[2]) * dpr));
      const h = Math.max(0, Math.round(Number(scissor[3]) * dpr));
      // aClipRect/aPosSize use top-left CSS coordinates; GL scissor origin is bottom-left.
      // Offscreen group targets use a page-space offset viewport
      // (`ctx.target.viewport = [x, y, w, h]` in device pixels), so the
      // page-space clip rect maps through that viewport's origin and height.
      const target = this._frameTarget;
      let scissorX = x;
      let yGl = this.pixelHeight - (y + h);
      if (target && target.viewport) {
        scissorX = x + Math.round(target.viewport[0]);
        yGl = Math.round(target.viewport[1] + target.viewport[3]) - (y + h);
      }
      // M1478: record the effective scissor rect for draw reason attribution
      // (pure state tracking; no extra GL calls).
      // M562: consecutive batches with an identical rect skip the redundant
      // gl.scissor; `scissorWasOn` proves this renderer enabled SCISSOR_TEST
      // and applied the cached rect inside the current unbroken draw loop.
      const sameScissor = scissorWasOn
        && this._scissorX === scissorX && this._scissorY === yGl
        && this._scissorW === w && this._scissorH === h;
      this._scissorX = scissorX;
      this._scissorY = yGl;
      this._scissorW = w;
      this._scissorH = h;
      if (!sameScissor) gl.scissor(scissorX, yGl, w, h);
    } else if (this._scissorOn && gl.SCISSOR_TEST !== undefined) {
      gl.disable(gl.SCISSOR_TEST);
      this._scissorOn = false;
    }
  }

  _repackLegacyPlanItems(items, planGradTable, planClipTable, clipAncestry) {
    const count = items.length;
    // M700 R2 (rev2 P2-2): GLYPH items with text-shadow expand to copies +
    // fill; size the buffer for the expanded count and write through the
    // expanding writer so plan-level textShadow reaches the screen.
    // M741: BOX items with boxShadow expand the same way (the writer routes
    // through the combined box+text expansion).
    // M37: keep the counting-pass expansions so each item is expanded once.
    const expansions = new Array(count);
    let expandedCount = count;
    for (let i = 0; i < count; i += 1) {
      const expansion = expandShadowSpecs(items[i]);
      expansions[i] = expansion;
      expandedCount += Math.max(0, expansion.length - 1);
    }
    const needed = expandedCount * INSTANCE_STRIDE_FLOATS;
    if (!this._repackBuffer || this._repackBuffer.length < needed) {
      this._repackBuffer = new Float32Array(nextPowerOfTwo(Math.max(needed, 64 * INSTANCE_STRIDE_FLOATS)));
    }
    const builder = this._repackBuilder;
    builder.reset();
    // M970: seed the repack builder with every stop of the plan table at
    // its original index BEFORE writing any item. Pre-interned gradient
    // items (menu-card stopBase=2, buttons stopBase=4/6, ...) keep their
    // stopBase byte-identical and keep sampling the plan stops, while
    // newly-interned stops (glyph textGradient, un-interned conic/linear
    // gradients) append after the seeded prefix and are stamped with the
    // appended base (+N). Returning builder.build() alone previously
    // dropped all plan stops and aliased those indices onto the appended
    // textGradient stops (sheep-sheep solid #a6e15c flood). Seeding is
    // rebuilt from the pristine plan table on every repack, so repeated
    // frames / repacks never double-append or drift indices; with no
    // plan table the builder behaves exactly as before.
    if (builder && typeof builder.seedFromTable === 'function') {
      builder.seedFromTable(planGradTable);
    }
    const clipBuilder = this._repackClipBuilder;
    clipBuilder.reset();
    // M1415: descendant propagation on the repack path. When the plan view
    // publishes tree clip ancestry (nodeParentIds / nodeClipShapes from
    // buildRenderPlan's DOM walk), an item inherits the nearest clipped
    // ancestor's shape through real node ancestry — independent of which
    // slice holds the ancestor item — so overlapping fixed siblings never
    // inherit an unrelated clip. Only synthetic items without a nodeId (or
    // hand-built plans carrying no ancestry maps) use the legacy M788 R2
    // paint-order / bbox containment sweep. Rules in both modes: nearest
    // ancestor shape wins, an item's own shape replaces the inherited one
    // (nested intersection stays the documented multi-clip follow-up),
    // explicit slots (clipSlot/clipHandle >= 0) and items with their own
    // clip signal are never overridden.
    const inheritedByIndex = planItemInheritedClipShapes(items, clipAncestry || null);
    let writeIndex = 0;
    for (let i = 0; i < count; i += 1) {
      const inherited = inheritedByIndex.get(i);
      if (inherited) {
        writeIndex = writeInstanceWithTextShadow(
          this._repackBuffer, writeIndex, withInheritedClip(items[i], inherited),
          builder, undefined, clipBuilder,
        );
        continue;
      }
      const expansion = expansions[i];
      for (let k = 0; k < expansion.length; k += 1) {
        writeRenderInstance(this._repackBuffer, writeIndex, expansion[k], builder, clipBuilder);
        writeIndex += 1;
      }
    }
    return {
      data: this._repackBuffer,
      // M970: builder.build() here is the COMBINED table (seeded plan
      // prefix + appended stops) whenever the builder holds anything;
      // fall back to the plan table itself only when both are empty so
      // the GPU upload still comes from the same buffer the packed
      // stopBase indices reference (see _gradTextureFor /
      // ensureGradientTableGLTexture keying on data+version).
      gradTable: builder.stopCount > 0 ? builder.build() : planGradTable,
      clipTable: clipBuilder.shapeCount > 0 ? clipBuilder.build() : planClipTable,
      instanceCount: writeIndex,
    };
  }

  // M989: restore-before-handoff. A stand-alone drawPlan (no explicit
  // beginFrame frame around it — including successive stand-alone calls
  // that share the implicitly opened frame) restores the exact native GL
  // state captured at its entry, on success and on throw alike, so AIR
  // never leaves its instance VAO (loc 1..11, divisor 1) or render state
  // bound for the next drawer. Inside an explicit beginFrame/endFrame
  // frame the state legitimately stays applied between drawPlans (the
  // frame is one AIR pass); the handoff to foreign game code inside such
  // a frame is boot's split drain, which rewinds to the beginFrame
  // snapshot via restoreRendererContextState() before and after the game
  // callbacks — see boot.mjs drainGameAtSplitPoint. Frame binding
  // trackers are invalidated after a stand-alone restore because the
  // native program/texture-unit state they cache has been rewound.
  _restoreAfterDrawPlan(entryState) {
    // M1447: both restore branches rebind ARRAY_BUFFER outside the cache
    // (or leave the context to foreign code), so the cache starts unknown.
    this._invalidateBufferBindingCache();
    try {
      if (entryState && entryState.valid) {
        this._applyContextState(entryState);
      } else {
        // No usable snapshot (minimal mock GL without getParameter): the
        // foreign VAO identity is unknown, but the AIR VAO must not stay
        // ambient-bound for the next drawer.
        if (typeof this.gl.bindVertexArray === 'function') this.gl.bindVertexArray(null);
        this._vaoBoundThisFrame = false;
        if (typeof this.gl.activeTexture === 'function') {
          this.gl.activeTexture(this.gl.TEXTURE0 !== undefined ? this.gl.TEXTURE0 : GL.TEXTURE0);
        }
        // M1221: also undo AIR's BLEND enable (see _restoreBlendCap).
        this._restoreBlendCap(entryState);
      }
    } catch (_err) {
      // Best-effort isolation: a throwing restore must not mask the
      // drawPlan result (or its error) for the caller.
    }
    this._frameProgram = UNKNOWN;
    this._frameTexture = UNKNOWN;
    this._frameGradTexture = UNKNOWN;
    this._frameClipTexture = UNKNOWN;
    this._samplersProgram = UNKNOWN;
    this._uniformsDirty = true;
    this._foreignDirty = true;
    this._scissorOn = false;
    this._uniformWriteCache.clear();
    this._invalidateBufferBindingCache();
  }

  drawPlan(planArg, packedArg, ctxArg) {
    const target = normalizeOffscreenTarget(ctxArg);
    if (target) return this._drawPlanToTarget(planArg, packedArg, ctxArg, target);
    if (this._inFrame && !this._drawPlanOpenedFrame) {
      // Explicit beginFrame frame: state stays applied across drawPlans;
      // endFrame (and boot's scene-pass bracketing) own the restore.
      return this._drawPlanImpl(planArg, packedArg, ctxArg);
    }
    const enteredInFrame = this._inFrame;
    const entryState = this._snapshotContextState();
    // _drawPlanImpl opens an implicit frame via _startFrame with no GL writes
    // (and no clock callback) in between: reuse entryState instead of sweeping
    // the identical pre-AIR context state a second time. Guard on no pending
    // deferred program materialization (which can compile/link GL programs).
    if (!enteredInFrame && entryState && entryState.valid && !this._deferredProgramHandle && !this._now) {
      this._startFrameSnapshotReuse = entryState;
    }
    try {
      return this._drawPlanImpl(planArg, packedArg, ctxArg);
    } finally {
      this._startFrameSnapshotReuse = null;
      this._restoreAfterDrawPlan(entryState);
      this._stateReadyThisFrame = false;
      // The impl opened the implicit frame via _startFrame; remember that
      // successive stand-alone drawPlans keep restoring per call while
      // stats keep accumulating until an explicit endFrame.
      if (!enteredInFrame && this._inFrame) this._drawPlanOpenedFrame = true;
    }
  }

  // Group-FBO offscreen draw: bind `ctx.target.framebuffer` with its
  // page-space device viewport, render the plan slice with the normal state
  // setup, then restore the caller's entry state. Does not open/close or
  // disturb the renderer's ambient frame flags (`_inFrame`), so the next
  // runtime frame's beginFrame/endFrame lifecycle is untouched.
  _drawPlanToTarget(planArg, packedArg, ctxArg, target) {
    const entryState = this._snapshotContextState();
    const prevInFrame = this._inFrame;
    const prevOpened = this._drawPlanOpenedFrame;
    const prevTarget = this._frameTarget;
    const prevStateReady = this._stateReadyThisFrame;
    this._inFrame = true;
    this._frameTarget = target;
    this._stateReadyThisFrame = false;
    try {
      this._applyRenderState();
      return this._drawPlanImpl(planArg, packedArg, ctxArg);
    } finally {
      this._frameTarget = prevTarget;
      this._inFrame = prevInFrame;
      this._drawPlanOpenedFrame = prevOpened;
      this._stateReadyThisFrame = prevStateReady;
      this._restoreAfterDrawPlan(entryState);
      if (this._scissorOn && this.gl.SCISSOR_TEST !== undefined) {
        this.gl.disable(this.gl.SCISSOR_TEST);
        this._scissorOn = false;
      }
    }
  }

  _drawPlanImpl(planArg, packedArg, ctxArg) {
    // M1447 R1 P1: every drawPlan entry — including the fast path inside an
    // open explicit beginFrame — can follow foreign GL work (Three.js, custom
    // present hooks, boot's resetRendererFrameCaches path). Start with an
    // unknown ARRAY_BUFFER bind cache so the first bind in this drawPlan
    // always issues gl.bindBuffer(ARRAY_BUFFER, instanceBuffer).
    this._invalidateBufferBindingCache();
    this._uniformWriteCache.clear();
    if (this._disposed) throw new Error('air-render: renderer already disposed');
    if (this._deferredProgramHandle || this._deferredProgramFailure) {
      if (getDeferredLinkState(this) === 'pending') return deferredDrawPendingSkipResult(planArg, packedArg);
      materializeDeferredBuiltinProgram(this);
    }
    if (!this._inFrame) {
      this._startFrame();
      this._applyRenderState();
    } else if (!this._stateReadyThisFrame) {
      this._applyRenderState();
    }

    let plan = planArg;
    let packed = packedArg;
    if (plan === undefined || plan === null) {
      plan = this._boundPlan !== null ? this._boundPlan : {};
    } else if (this._boundPlan !== null && typeof plan === 'object' && !ArrayBuffer.isView(plan) && !Array.isArray(plan)) {
      let hasAnyKey = false;
      for (const key in plan) {
        hasAnyKey = true;
        break;
      }
      if (!hasAnyKey) plan = this._boundPlan;
    }
    if (packed === undefined || packed === null) packed = this._boundPacked;

    let ctxObj = EMPTY_RECORD;
    if (ctxArg && typeof ctxArg === 'object' && !ArrayBuffer.isView(ctxArg) && !Array.isArray(ctxArg)) ctxObj = ctxArg;
    else if (typeof ctxArg === 'number') ctxObj = { count: ctxArg };
    else if (Array.isArray(ctxArg)) ctxObj = { meta: ctxArg };
    if (ctxObj.viewport) this._applyViewportOption(ctxObj.viewport);
    else if (ctxObj.width !== undefined && ctxObj.height !== undefined) {
      this._applyViewportOption({ width: ctxObj.width, height: ctxObj.height, dpr: ctxObj.dpr });
    }

    const packedObj = packed && typeof packed === 'object' && !ArrayBuffer.isView(packed) && !Array.isArray(packed) ? packed : null;
    let instances;
    let count;
    let meta;
    let batchesSource;
    let textures;
    let planGradTable;
    let planClipTable;
    let planItems = null;
    let explicitDirtyRanges;

    if (ArrayBuffer.isView(plan) || Array.isArray(plan)) {
      instances = plan;
      meta = ctxObj.meta;
      if (typeof packed === 'number') count = packed;
      else if (ctxObj.count !== undefined) count = ctxObj.count;
      else if (Array.isArray(plan)) count = plan.length;
      else count = Math.floor(plan.length / INSTANCE_STRIDE_FLOATS);
      textures = firstNonNil(
        ctxObj.textures,
        this._frameTextures,
        this._textures,
        ctxObj.textureBindings,
        this._frameTextureBindings,
        this._textureBindings,
      );
      planGradTable = firstNonNil(ctxObj.gradTable, this._frameGradTable);
      planClipTable = firstNonNil(ctxObj.clipTable, this._frameClipTable);
      batchesSource = firstDefined(ctxObj.batchesInfo, ctxObj.batches);
      explicitDirtyRanges = firstDefined(ctxObj.dirtyRanges, ctxObj.dirtyByteRanges, ctxObj.dirtyRange);
    } else {
      const q = plan && typeof plan === 'object' ? plan : EMPTY_RECORD;
      const pk = packedObj || EMPTY_RECORD;
      instances = firstDefined(q.instances, q.buffer, pk.instances, pk.buffer);
      let rawCount = firstDefined(q.count, q.instanceCount, pk.instanceCount, pk.count);
      if (rawCount === undefined) {
        if (ArrayBuffer.isView(instances)) rawCount = Math.floor(instances.length / INSTANCE_STRIDE_FLOATS);
        else if (Array.isArray(instances)) rawCount = instances.length;
        else rawCount = 0;
      }
      count = rawCount;
      planItems = Array.isArray(q.items) ? q.items : null;
      meta = q.meta !== undefined ? q.meta : (planItems !== null ? planItems : (pk.meta !== undefined ? pk.meta : ctxObj.meta));
      batchesSource = firstDefined(q.batchesInfo, q.batches, pk.batchesInfo, pk.batches, ctxObj.batchesInfo, ctxObj.batches);
      explicitDirtyRanges = firstDefined(
        q.dirtyRanges, q.dirtyByteRanges, q.dirtyRange,
        ctxObj.dirtyRanges, ctxObj.dirtyByteRanges, ctxObj.dirtyRange,
        pk.dirtyRanges, pk.dirtyByteRanges, pk.dirtyRange,
      );
      textures = firstNonNil(
        q.textures,
        ctxObj.textures,
        this._frameTextures,
        this._textures,
        q.textureBindings,
        ctxObj.textureBindings,
        this._frameTextureBindings,
        this._textureBindings,
      );
      planGradTable = firstNonNil(q.gradTable, pk.gradTable, ctxObj.gradTable, this._frameGradTable);
      planClipTable = firstNonNil(q.clipTable, pk.clipTable, ctxObj.clipTable, this._frameClipTable);
    }

    this._applyClipScrollOption(ctxObj);
    if (ctxObj.viewport) this._applyClipScrollOption(ctxObj.viewport);
    if (plan && typeof plan === 'object' && !ArrayBuffer.isView(plan)) this._applyClipScrollOption(plan.viewport);
    if (packedObj && packedObj.viewport) this._applyClipScrollOption(packedObj.viewport);

    if (!Number.isInteger(count) || count < 0) {
      throw new RangeError(`drawPlan: invalid instance count ${String(count)}`);
    }
    this._stats.instanceBufferBytes = this.instanceBufferBytes;
    if (count === 0) {
      // M989: an empty drawPlan still applied AIR render state at entry
      // (_applyRenderState / _applyViewportOption may have rebound the
      // viewport); the finally restore in drawPlan rewinds it. Sync the
      // empty-frame stats before returning so lastFrame reflects this call.
      this._syncLastFrame();
      return this.lastFrame;
    }

    if (ArrayBuffer.isView(instances)) {
      if (instances.length < count * INSTANCE_STRIDE_FLOATS) {
        throw new RangeError(`drawPlan: instances buffer shorter than count * ${INSTANCE_STRIDE_FLOATS}`);
      }
    } else if (Array.isArray(instances)) {
      if (instances.length < count) throw new RangeError('drawPlan: instances array shorter than count');
    } else {
      throw new TypeError('drawPlan: instances Float32Array is required when count > 0');
    }

    let effectivePlanGradTable = planGradTable;
    let effectivePlanClipTable = planClipTable;
    let sourceInstances = instances;
    let legacyRepacked = false;
    let drawCount = count;
    // M1415: tree clip ancestry (nodeParentIds / nodeClipShapes) rides every
    // plan view (slice/or segment spread copies these fields), so a sliced
    // draw still resolves the clipped ancestor that lives in another slice.
    const clipAncestry = resolvePlanClipAncestryReused(this._clipAncestryOut, plan, packedObj, ctxObj, this._boundPlan);
    // M414: an already kernel-expanded instance stream is never repacked even
    // when the item/instance counts happen to line up (gradient-only frames).
    const kernelExpandedStream = isKernelExpandedStream(packedObj, plan, ctxObj);
    if (planItems !== null && planItems.length === count && !kernelExpandedStream) {
      let needsRepack = false;
      for (let i = 0; i < planItems.length; i += 1) {
        if (planItemRequiresCanonicalization(planItems[i], clipAncestry)) {
          needsRepack = true;
          break;
        }
      }
      if (needsRepack) {
        const repacked = this._repackLegacyPlanItems(planItems, effectivePlanGradTable, effectivePlanClipTable, clipAncestry);
        sourceInstances = repacked.data;
        if (repacked.gradTable !== undefined) effectivePlanGradTable = repacked.gradTable;
        if (repacked.clipTable !== undefined) effectivePlanClipTable = repacked.clipTable;
        if (repacked.instanceCount !== undefined) drawCount = repacked.instanceCount;
        legacyRepacked = true;
      }
    }

    if (kernelExpandedStream) {
      const rangesSrc = (packedObj && (ArrayBuffer.isView(packedObj.itemInstanceRanges) || Array.isArray(packedObj.itemInstanceRanges)))
        ? packedObj.itemInstanceRanges
        : ((plan && (ArrayBuffer.isView(plan.itemInstanceRanges) || Array.isArray(plan.itemInstanceRanges))) ? plan.itemInstanceRanges : null);
      const itemsSrc = Array.isArray(planItems) ? planItems : (Array.isArray(meta) ? meta : null);
      const borderExpanded = expandKernelStreamPerSideBorders(
        sourceInstances,
        drawCount,
        itemsSrc,
        Array.isArray(meta) ? meta : itemsSrc,
        rangesSrc,
      );
      if (borderExpanded) {
        sourceInstances = borderExpanded.instances;
        drawCount = borderExpanded.instanceCount;
        meta = borderExpanded.meta;
        batchesSource = null;
      }
    }

    let batches = null;
    if (Array.isArray(batchesSource)) batches = batchesSource;
    else if (batchesSource && Array.isArray(batchesSource.batches)) batches = batchesSource.batches;

    let dataForUpload = sourceInstances;
    if (batches === null) {
      let groupResult;
      const groupOptions = this._fallbackOptions;
      groupOptions.textures = textures;
      groupOptions.gradTable = effectivePlanGradTable;
      groupOptions.clipTable = effectivePlanClipTable;
      groupOptions.meta = meta;
      if (ArrayBuffer.isView(sourceInstances)) {
        groupOptions.gradientTableBuilder = undefined;
        groupOptions.clipTableBuilder = undefined;
      } else {
        this._fallbackGradBuilder.reset();
        groupOptions.gradientTableBuilder = this._fallbackGradBuilder;
        this._fallbackClipBuilder.reset();
        groupOptions.clipTableBuilder = this._fallbackClipBuilder;
      }
      groupResult = groupInstances(sourceInstances, drawCount, groupOptions);
      batches = groupResult.batches;
      if (!ArrayBuffer.isView(sourceInstances)) {
        dataForUpload = groupResult.instances;
      }
      if (effectivePlanGradTable === undefined && groupResult.gradTable) {
        effectivePlanGradTable = groupResult.gradTable;
      }
      if (effectivePlanClipTable === undefined && groupResult.clipTable) {
        effectivePlanClipTable = groupResult.clipTable;
      }
    }

    let uploadData;
    if (ArrayBuffer.isView(dataForUpload)) {
      uploadData = dataForUpload instanceof Float32Array
        ? dataForUpload
        : new Float32Array(dataForUpload.buffer, dataForUpload.byteOffset, dataForUpload.length);
    } else {
      throw new TypeError('drawPlan: instances Float32Array is required when count > 0');
    }

    this._ensureInstanceBufferCapacity(drawCount);
    const timingStart = this._now ? this._now() : null;
    this._uploadInstances(
      uploadData,
      drawCount,
      explicitDirtyRanges !== undefined ? { dirtyRanges: explicitDirtyRanges } : undefined,
    );
    if (this._now) this._stats.uploadMs += Math.max(0, this._now() - timingStart);
    const drawStart = this._now ? this._now() : null;

    const gl = this.gl;
    this._ensureVaoBound();
    this._bindArrayBuffer(this.instanceBuffer);

    // M1447 R1 P1: internal batch binds run inside this unbroken drawPlan
    // operation (entry already invalidated the cache), so they dedup through
    // the cache; direct/external _bindInstanceAttribOffsets calls outside
    // this scope re-invalidate and always bind.
    this._drawBindScopeDepth += 1;
    try {
    for (let biIndex = 0; biIndex < batches.length; biIndex += 1) {
      const b = batches[biIndex];
      if (!b) continue;
      const first = b.firstInstance !== undefined ? b.firstInstance
        : (b.instanceOffset !== undefined ? b.instanceOffset
          : (b.start !== undefined ? b.start
            : (b.byteOffset !== undefined ? Math.round(b.byteOffset / INSTANCE_STRIDE_BYTES) : (b.offset || 0))));
      const n = b.count !== undefined ? b.count : (b.instanceCount || 0);
      if (n <= 0) continue;
      if (!Number.isInteger(first) || first < 0 || first + n > drawCount) {
        throw new RangeError(`drawPlan: batch ${biIndex} range [${first}, ${first + n}) out of bounds for count ${drawCount}`);
      }

      const scan = this._scanBatchInstances(uploadData, first, n);
      const program = b.program == null ? this.program : b.program;
      // BACKDROP_BLUR instances are composite-pass inputs (see G1): the runtime strips them
      // via createDrawRenderPlan, but a direct drawPlan caller must not get them drawn as
      // textured quads either. While the resolved program is the renderer's default
      // (including a caller explicitly passing this.program), draw only the contiguous
      // non-backdrop runs of this batch (paint order preserved); a genuinely foreign
      // per-batch program opts into deliberate backdrop handling by the caller, and its
      // backdrop instances draw on the textured-quad path (texture resolved below).
      const skipBackdrop = scan.backdropCount > 0 && program === this.program;
      if (skipBackdrop) {
        this._stats.skippedInstances += scan.backdropCount;
        if (scan.backdropCount === n) {
          this._stats.skippedBatches += 1;
          continue;
        }
      }
      this._useProgramTracked(program);

      // G4: a caller batch spanning multiple texture pages is drawn as
      // contiguous single-page runs (paint order preserved); each run
      // resolves its own page texture below. An explicit batch texture or
      // texturePage declares a unified binding and opts out of splitting.
      // M643 R1: foreign-program batches whose backdrop instances carry a
      // page different from the textured page (or span two backdrop pages)
      // also split, so a trailing backdrop-only run resolves its own page
      // instead of sampling the previous run's texture. The scan's
      // mixedPages ignores backdrop pages because default-program batches
      // skip them entirely; !skipBackdrop keeps those batches unsplit here.
      const backdropPageDiffers = !skipBackdrop && scan.backdropCount > 0 && scan.hasTextured
        && scan.backdropPage >= 0 && scan.texturedPage >= 0 && scan.backdropPage !== scan.texturedPage;
      const splitMixedPages = (scan.mixedPages || backdropPageDiffers || (!skipBackdrop && scan.mixedBackdropPages))
        && !(b.texture !== undefined && b.texture !== null)
        && !(b.texturePage !== undefined && b.texturePage >= 0);
      if (splitMixedPages) {
        // Count pass mirrors the run breaks below. Textured transitions
        // count; the first textured instance adopts its page without
        // counting (a leading backdrop set prevPage but joined this run,
        // M629 B1 pin). Drawn (foreign) backdrop transitions count once a
        // textured instance was seen, or always in pure-backdrop batches.
        // Non-textured kinds never reset prevPage.
        let prevPage = null;
        let runCount = 0;
        let seenTextured = false;
        for (let i = 0; i < n; i += 1) {
          const instBase = (first + i) * INSTANCE_STRIDE_FLOATS;
          const instKind = Math.round(uploadData[instBase + PARAMS_OFFSET]);
          const page = Math.round(uploadData[instBase + PARAMS_OFFSET + 1]);
          if (instKind !== RENDER_KIND.BACKDROP_BLUR && isTexturedRenderKind(instKind)) {
            if (seenTextured && prevPage !== null && page !== prevPage) runCount += 1;
            prevPage = page;
            seenTextured = true;
          } else if (!skipBackdrop && instKind === RENDER_KIND.BACKDROP_BLUR) {
            if ((seenTextured || !scan.hasTextured) && prevPage !== null && page !== prevPage) runCount += 1;
            prevPage = page;
          }
        }
        if (runCount > 0) this._stats.splitBatches += runCount;
      }

      // Backdrop instances drawn via a foreign program sample uTexture like any
      // textured quad, so a pure-backdrop batch must still resolve and bind its
      // page texture — otherwise it samples null or a stale page from a prior batch.
      // In the split path each run re-resolves below; only the first textured run
      // is pre-checked here so a batch whose first page is missing fails closed
      // before any draw (throw) or skips the whole batch (skip), matching the
      // non-split semantics.
      const skipPrecheck = splitMixedPages && scan.hasTextured;
      if (!skipPrecheck) {
        const texInfo = this._resolveBatchTexture(b, scan, textures, !skipBackdrop && scan.backdropCount > 0);
        if (texInfo.missing) {
          this._stats.missingTextures += 1;
          if (this._missingTexturePolicy === 'skip') {
            this._stats.skippedBatches += 1;
            continue;
          }
          throwMissingTexture(texInfo.page);
        }
        if (texInfo.handle) this._bindMainTexture(texInfo.handle);
      }

      const needGrad = b.hasGradient === true || scan.needGrad;
      if (needGrad) {
        const tableRef = b.gradTable !== undefined ? b.gradTable : effectivePlanGradTable;
        const checkKey = tableRef === null || tableRef === undefined ? null : tableRef;
        let forceUploadCheck = true;
        if (checkKey !== null) {
          if (this._gradTableCheckedThisFrame.has(checkKey)) forceUploadCheck = false;
          else this._gradTableCheckedThisFrame.add(checkKey);
        }
        this._bindGradTexture(this._gradTextureFor(tableRef, forceUploadCheck));
      }

      const needClip = b.hasClipPath === true || scan.hasClipPath;
      const activeClipRef = b.clipTable !== undefined ? b.clipTable : effectivePlanClipTable;
      if (needClip) {
        const clipRef = activeClipRef;
        const clipKey = clipRef === null || clipRef === undefined ? null : clipRef;
        let forceClipCheck = true;
        if (clipKey !== null) {
          if (this._clipTableCheckedThisFrame.has(clipKey)) forceClipCheck = false;
          else this._clipTableCheckedThisFrame.add(clipKey);
        }
        this._bindClipTexture(this._clipTextureFor(clipRef, forceClipCheck));
      }

      this._applyBatchScissor(b.scissor);
      let drewBatch = false;
      if (!skipBackdrop && !splitMixedPages) {
        this._drawInstanceRange(first, n, uploadData, activeClipRef, program, scan.hasClipPath);
        drewBatch = true;
      } else if (splitMixedPages) {
        // G4 split path: contiguous runs keyed by textured page; non-textured
        // instances (BOX/gradients) are page-agnostic and join the current run
        // instead of forcing a split. Only a textured instance on a different
        // page than the run's established page breaks the run. When the
        // backdrop-skip path is also active, a backdrop instance ends the
        // current run and is skipped between runs (counted at the top of the
        // batch loop), so every drawn run re-resolves its own page below.
        // Last non-backdrop textured index in this batch: foreign backdrop
        // instances after it form a trailing backdrop-only tail that tracks
        // its own pages (M643 R1). Leading/middle backdrops keep the M629
        // B1 semantics: they never set the run page while a textured instance
        // follows in this run, and break only against an established page.
        let lastTexturedIdx = -1;
        if (!skipBackdrop) {
          for (let t = n - 1; t >= 0; t -= 1) {
            const tKind = Math.round(uploadData[(first + t) * INSTANCE_STRIDE_FLOATS + PARAMS_OFFSET]);
            if (tKind !== RENDER_KIND.BACKDROP_BLUR && isTexturedRenderKind(tKind)) {
              lastTexturedIdx = t;
              break;
            }
          }
        }
        let i = 0;
        while (i < n) {
          let runPage = -1;
          let j = i;
          while (j < n) {
            const jBase = (first + j) * INSTANCE_STRIDE_FLOATS;
            const jKind = Math.round(uploadData[jBase + PARAMS_OFFSET]);
            if (skipBackdrop && jKind === RENDER_KIND.BACKDROP_BLUR) break;
            if (!skipBackdrop && jKind === RENDER_KIND.BACKDROP_BLUR) {
              // Trailing tail only (past the last textured instance): the
              // backdrop page sets/breaks the run so it resolves its own
              // page instead of sampling the previous run's texture.
              if (j > lastTexturedIdx) {
                const jPage = Math.round(uploadData[jBase + PARAMS_OFFSET + 1]);
                if (runPage >= 0 && jPage !== runPage) break;
                runPage = jPage;
              } else if (runPage >= 0) {
                const jPage = Math.round(uploadData[jBase + PARAMS_OFFSET + 1]);
                if (jPage !== runPage) break;
              }
            } else if (isTexturedRenderKind(jKind) && jKind !== RENDER_KIND.BACKDROP_BLUR) {
              const jPage = Math.round(uploadData[jBase + PARAMS_OFFSET + 1]);
              if (runPage >= 0 && jPage !== runPage) break;
              runPage = jPage;
            }
            j += 1;
          }
          if (j === i) {
            // Skipped backdrop instance between runs (or a page-break at the
            // run start, which the next pass handles): advance past it.
            i += 1;
            continue;
          }
          const runLen = j - i;
          // A run whose page was established only by foreign backdrop
          // instances (no textured kind) still needs its page resolved:
          // runScan reports no textured page, so _resolveBatchTexture falls
          // back to the backdrop page. Default-program runs never reach here
          // with a backdrop-only page (skipBackdrop breaks runs instead).
          let runHasClip;
          if (runPage >= 0) {
            const runScan = this._scanBatchInstances(uploadData, first + i, runLen);
            runHasClip = runScan.hasClipPath;
            const runInfo = this._resolveBatchTexture(b, runScan, textures, !skipBackdrop && runScan.backdropCount > 0);
            if (runInfo.missing) {
              this._stats.missingTextures += 1;
              if (this._missingTexturePolicy === 'skip') {
                this._stats.skippedBatches += 1;
                i = j;
                continue;
              }
              throwMissingTexture(runInfo.page);
            }
            if (runInfo.handle) this._bindMainTexture(runInfo.handle);
          }
          this._drawInstanceRange(first + i, runLen, uploadData, activeClipRef, program, runHasClip);
          drewBatch = true;
          i = j;
        }
      } else {
        // One draw per non-backdrop run; clip tracking covers only drawn instances.
        let runStart = -1;
        for (let i = 0; i <= n; i += 1) {
          const isBackdrop = i < n && this._isBackdropInstance(uploadData, first + i);
          if (!isBackdrop && runStart < 0 && i < n) runStart = i;
          if ((isBackdrop || i === n) && runStart >= 0) {
            const runCount = i - runStart;
            this._drawInstanceRange(first + runStart, runCount, uploadData, activeClipRef, program);
            drewBatch = true;
            runStart = -1;
          }
        }
      }
      if (drewBatch) this._stats.drawCallsByReason.batchCount += 1;
    }
    } finally {
      this._drawBindScopeDepth -= 1;
    }

    if (this._scissorOn && gl.SCISSOR_TEST !== undefined) {
      gl.disable(gl.SCISSOR_TEST);
      this._scissorOn = false;
    }

    if (this._now) this._stats.drawMs += Math.max(0, this._now() - drawStart);
    this._syncLastFrame();
    return this.lastFrame;
  }

  _syncLastFrame() {
    const s = this._stats;
    s.instanceBufferBytes = this.instanceBufferBytes;
    const v = this._lastFrameView;
    v.frameMs = s.frameMs;
    v.layoutMs = s.layoutMs;
    v.buildMs = s.buildMs;
    v.uploadMs = s.uploadMs;
    v.drawMs = s.drawMs;
    v.instanceCount = s.instanceCount;
    v.drawCalls = s.drawCalls;
    // M1478: fresh shallow copy per snapshot so a caller mutating the
    // returned breakdown never corrupts the reused internal counters or the
    // other double-buffered lastFrame view.
    const rb = s.drawCallsByReason;
    v.drawCallsByReason = {
      program: rb.program,
      texture: rb.texture,
      grad: rb.grad,
      clip: rb.clip,
      scissor: rb.scissor,
      pass: rb.pass,
      blend: rb.blend,
      other: rb.other,
      total: rb.total,
      batchCount: rb.batchCount,
    };
    v.textureUploads = s.textureUploads;
    v.programSwitches = s.programSwitches;
    v.textureBinds = s.textureBinds;
    v.clipChanges = s.clipChanges;
    v.uploadBytes = s.uploadBytes;
    v.instanceUploadBytes = s.instanceUploadBytes;
    v.instanceUploadCalls = s.instanceUploadCalls || 0;
    v.textureUploadBytes = s.textureUploadBytes;
    v.instanceBufferBytes = s.instanceBufferBytes;
    v.frameIndex = s.frameIndex;
    v.missingTextures = s.missingTextures;
    v.skippedBatches = s.skippedBatches;
    v.skippedInstances = s.skippedInstances;
    v.splitBatches = s.splitBatches || 0;
    v.clippedInstances = s.clippedInstances || 0;
  }

  endFrame() {
    const gl = this.gl;
    if (this._scissorOn && gl.SCISSOR_TEST !== undefined) {
      gl.disable(gl.SCISSOR_TEST);
      this._scissorOn = false;
    }
    if (this._now && this._frameStartMs !== null) {
      this._stats.frameMs = Math.max(0, this._now() - this._frameStartMs);
    }
    if (this._inFrame) {
      this._restoreContextState();
      this._inFrame = false;
    }
    this._drawPlanOpenedFrame = false;
    this._syncLastFrame();
    return this.lastFrame;
  }

  getStats() {
    return this.lastFrame;
  }

  dispose() {
    if (this._disposed) return;
    const pendingHandle = this._deferredProgramHandle;
    this._deferredProgramHandle = null;
    this._deferredProgramStartedAtMs = null;
    try {
      if (pendingHandle) cancelDeferredHandle(pendingHandle);
    } finally {
      disposeRendererResources(this);
    }
  }
}

function disposeRendererResources(self) {
  const gl = self.gl;
  self._invalidateBufferBindingCache();
  if (typeof gl.deleteVertexArray === 'function') gl.deleteVertexArray(self.vao);
  if (typeof gl.deleteBuffer === 'function') {
    gl.deleteBuffer(self.quadBuffer);
    gl.deleteBuffer(self.instanceBuffer);
  }
  if (self._ownsProgram && self.program && (!self._prelinkedOwnership || self._prelinkedOwnership.deleted !== true)) {
    if (self._prelinkedOwnership) {
      self._prelinkedOwnership.deleted = true;
    }
    if (typeof gl.deleteProgram === 'function') gl.deleteProgram(self.program);
  }
  if (typeof gl.deleteTexture === 'function') {
    if (self._defaultGradTexture) gl.deleteTexture(self._defaultGradTexture);
    for (let i = 0; i < self._gradStateList.length; i += 1) {
      const state = self._gradStateList[i];
      if (state.texture) gl.deleteTexture(state.texture);
      state.texture = null;
    }
    if (self._defaultClipTexture) gl.deleteTexture(self._defaultClipTexture);
    for (let i = 0; i < self._clipStateList.length; i += 1) {
      const clipState = self._clipStateList[i];
      if (clipState.texture) gl.deleteTexture(clipState.texture);
      clipState.texture = null;
    }
  }
  self._gradStateList.length = 0;
  self._clipStateList.length = 0;
  self._disposed = true;
}

export function createWebGL2Renderer(options) {
  return new WebGL2InstancedRenderer(options);
}
