/**
 * air-render 实例合批、CPU 实例缓冲（2 的幂扩容 + 帧间复用）与渐变 stops 1D 表构建。
 * 纯 JS：仅依赖 air-contracts 与本地 shaders 常量，可在浏览器 / 宿主 JSVM / Node 中直接运行。
 *
 * 实例字段构造约定（createInstanceFields / writeRenderInstance）：
 * - 接受扁平的规范 spec（rect/x,y,w,h + color/kind/stops/shadow/...），也接受 M520 air-runtime
 *   `buildRenderPlan` 的 plan item 形状（含 `role`、`rect`、`extra`、`gradient`、`shadow` 等字段）。
 * - `aExtra` 槽位布局与 shaders.mjs 顶部注释一致：
 *     BOX：`[borderWidth, 0, 0, 0]`
 *     OUTER_SHADOW / INSET_SHADOW：`[blur, spread, offsetX, offsetY]`（作用于**未外扩**元素盒）
 *     LINEAR_GRAD：`[angleDeg, stopBase, stopCount, borderWidth]`
 *     RADIAL_GRAD：`[rx, ry, centerX, centerY]`，stopBase/stopCount 写入 `aUVRect[0..1]`
 *     纹理/字形类：`[0, 0, 0, 0]`（未用）
 * - 显式 `aExtra` 是唯一原样写入的四元组；`extra` 只在能识别为 M520 plan item（`role` + `extra` + `rect`）
 *   时按 M520 的两种历史布局（旧 `[aux0, opacity, aux2, aux3]`、新规范槽位）解释，其余情况按上述规范槽位解释。
 *   `gradient` / `shadow` / `stops` 总是映射进规范槽位。
 * - M520 plan item 的 color 已乘过 opacity（`opacity` 另存于 item.opacity），plan item 形状下不再重复乘 opacity。
 * - 渐变 stops 满足 CSS Images §3.4.1：缺失位置在最近已指定邻居间均匀分布，位置单调不减钳制（不排序、不交换颜色）。
 * - 带 stops 且未给 stopBase 时，若有 GradientTableBuilder（RenderBatcher / groupInstances 内部自动提供）
 *   则 intern 进该表并把 stopBase 写入实例槽；`groupInstances` 返回 `gradTable`。
 * - 单个渐变最多 intern/写入 `GRADIENT_TABLE_LAYOUT.MAX_STOPS`（64）个 stops（片元 shader 的
 *   `sampleGradientPremul` 上限）：超长 stops 只保留经 CSS fixup 后的前缀，stopCount 槽位随之钳制，
 *   保证表内容、槽位与 shader 读取一致；`normalizeStops` 本身仍接受任意长度。
 * - 阴影对象 `{ blur, spread, offsetX/offsetY 或 x/y, inset }` 通过 `resolveShadowEncoding` 映射到
 *   INSTANCE_FLAGS 与 aExtra；`aParams.w` 只允许低 7 位 INSTANCE_FLAGS，禁止把 style-contract
 *   `STYLE_U32.FLAGS` 原样拷入（见 shaders.mjs 说明与 sanitizeInstanceFlags）。
 * - 文本描边（M613；M629 收紧）：GLYPH spec 携带 `textStroke: { width, color }`（air-font
 *   emitGlyphQuads 的规范形，或 `{ widthPx, color }`）时置 FLAG_GLYPH_STROKE，
 *   `aExtra = [width, sdfRadiusPx (默认 1.5), 0, 0]`，`aBorderColor` 取描边色。
 *   无描边 / width<=0 / 非有限 / 描边 alpha<=0 spec 保持旧行为（无标志位、aExtra 全零），
 *   与 air-font `normalizeTextStrokeInput` 同口径（alpha 0 描边不绘制）。
 *   spec 级 `strokeWidth`/`strokeColor`（及 `sdfRadiusPx`）别名等价，但只有有限正数
 *   平面 width 才覆盖盒内 width；平面 width 为 0/NaN/Inf/负数时回退盒内 width，
 *   两者皆无效才无描边。width/sdfRadius 钳制到 MAX_TEXT_STROKE_WIDTH_PX，
 *   避免 1e9/Infinity 写入 Float32 实例缓冲。非 GLYPH kind 携带 textStroke 时忽略，不置位。
 *   同 spec 若已置阴影位（M643 R2），描边贡献整体跳过——阴影与描边共用
 *   `aExtra`/`aBorderColor` 槽位且 shader 阴影分支优先，置位会毁掉阴影编码；
 *   真正的阴影+描边组合需两条实例（follow-up F1）。
 * - 描边位打包时对账（M660）：调用方直接置 `GLYPH_STROKE`（flags/aParams）而无
 *   有效描边 spec 时，打包后按「是否真的编码了描边」裁决——合法预打包（GLYPH +
 *   aExtra[0]>0 + aBorderColor.a>0 且无阴影位）原样保留；其余（零 payload、非
 *   GLYPH、与阴影位同置、spec 已被本函数拒绝的 alpha<=0/无效色）清位但不改槽位
 *   内容。未带该位的 spec 行为逐字不变。aParams 已预打包的数组路径（writeRenderInstance
 *   数组入参 / RenderBatcher.batch 的 Float32Array 输入）不经本函数，按原样拷贝。
 * - 渐变重复（M629）：`gradient.repeating === true`（或 spec 级 `repeating`）在显式
 *   `aExtra` 路径同样置 GRADIENT_REPEAT；此前该路径直接透传 aExtra 而丢标志位。
 */

import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_STRIDE_BYTES,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
  writeInstance,
} from '../air-contracts/instance-layout.mjs';
import {
  INSTANCE_FLAGS,
  INSTANCE_FLAGS_KNOWN_MASK,
  GRADIENT_TABLE_LAYOUT,
  TEXTURE_UNIT_GRAD,
} from './shaders.mjs';

function attribOffset(name) {
  const found = INSTANCE_ATTRIBS.find((a) => a.name === name);
  if (!found) throw new Error(`air-render: missing contract attribute ${name}`);
  return found.offsetFloats;
}

export const MAX_TEXT_STROKE_WIDTH_PX = 1024;

const OFF_PARAMS = attribOffset('aParams');
const DEFAULT_GRAD_KEY = Object.freeze({ defaultGradTable: true });
const FLOAT_BYTES = Float32Array.BYTES_PER_ELEMENT;
const hasOwn = (obj, key) => obj !== null && obj !== undefined && Object.prototype.hasOwnProperty.call(obj, key);

export function nextPowerOfTwo(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 1) return 1;
  let p = 1;
  const target = Math.ceil(n);
  while (p < target && p < 0x40000000) p *= 2;
  while (p < target) p *= 2;
  return p;
}

function finiteOr(value, fallback) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'string') {
    const t = value.trim();
    if (t === '') return fallback;
    const n = Number(t);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function clamp01(v) {
  return v < 0 ? 0 : (v > 1 ? 1 : v);
}

export function parseColor(input) {
  if (Array.isArray(input) || ArrayBuffer.isView(input)) {
    if (input.length < 3) throw new RangeError('parseColor: expected at least 3 components');
    return [
      clamp01(finiteOr(input[0], 0)),
      clamp01(finiteOr(input[1], 0)),
      clamp01(finiteOr(input[2], 0)),
      clamp01(input.length > 3 ? finiteOr(input[3], 1) : 1),
    ];
  }
  if (input && typeof input === 'object') {
    return [
      clamp01(finiteOr(input.r, 0)),
      clamp01(finiteOr(input.g, 0)),
      clamp01(finiteOr(input.b, 0)),
      clamp01(input.a !== undefined ? finiteOr(input.a, 1) : 1),
    ];
  }
  if (typeof input === 'string') {
    const s = input.trim().toLowerCase();
    if (s === 'transparent') return [0, 0, 0, 0];
    if (s.startsWith('#')) {
      const hex = s.slice(1);
      if (hex.length === 3 || hex.length === 4) {
        const r = parseInt(hex[0] + hex[0], 16) / 255;
        const g = parseInt(hex[1] + hex[1], 16) / 255;
        const b = parseInt(hex[2] + hex[2], 16) / 255;
        const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
        if ([r, g, b, a].some((v) => Number.isNaN(v))) throw new RangeError(`parseColor: invalid hex ${input}`);
        return [r, g, b, a];
      }
      if (hex.length === 6 || hex.length === 8) {
        const r = parseInt(hex.slice(0, 2), 16) / 255;
        const g = parseInt(hex.slice(2, 4), 16) / 255;
        const b = parseInt(hex.slice(4, 6), 16) / 255;
        const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
        if ([r, g, b, a].some((v) => Number.isNaN(v))) throw new RangeError(`parseColor: invalid hex ${input}`);
        return [r, g, b, a];
      }
      throw new RangeError(`parseColor: invalid hex length ${input}`);
    }
    const m = s.match(/^rgba?\(([^)]+)\)$/);
    if (m) {
      const tokens = m[1].split(/[\s,/]+/).filter(Boolean);
      if (tokens.length < 3) throw new RangeError(`parseColor: invalid functional color ${input}`);
      // CSS Color 4: each channel scales by its own form, so mixed forms like
      // rgb(255, 50%, 0) keep 255 on the 0..255 scale and 50% on the percent scale.
      const channels = tokens.map((token) => {
        const numeric = token.endsWith('%') ? token.slice(0, -1) : token;
        const v = numeric === '' ? NaN : Number(numeric);
        if (!Number.isFinite(v)) throw new RangeError(`parseColor: invalid functional color ${input}`);
        return token.endsWith('%') ? v / 100 : v / 255;
      });
      let alpha = 1;
      if (tokens.length > 3) {
        const numeric = tokens[3].endsWith('%') ? tokens[3].slice(0, -1) : tokens[3];
        const v = numeric === '' ? NaN : Number(numeric);
        alpha = tokens[3].endsWith('%') ? v / 100 : v;
      }
      if (!Number.isFinite(alpha)) throw new RangeError(`parseColor: invalid functional color ${input}`);
      return [
        clamp01(channels[0]),
        clamp01(channels[1]),
        clamp01(channels[2]),
        clamp01(alpha),
      ];
    }
  }
  throw new TypeError('parseColor: unsupported color value');
}

function readStopPosition(raw) {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t === '') return undefined;
    if (t.endsWith('%')) {
      const v = Number(t.slice(0, -1));
      return Number.isFinite(v) ? v / 100 : undefined;
    }
    const v = Number(t);
    return Number.isFinite(v) ? v : undefined;
  }
  return undefined;
}

function parseStopEntry(raw, index) {
  let colorValue;
  let posRaw;
  if (typeof raw === 'string') {
    colorValue = raw;
  } else if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length >= 5 && typeof raw[0] === 'number') {
      colorValue = raw;
      posRaw = raw[4];
    } else if (raw.length === 2 && typeof raw[0] === 'number'
      && (Array.isArray(raw[1]) || ArrayBuffer.isView(raw[1]) || typeof raw[1] === 'string' || (raw[1] && typeof raw[1] === 'object'))) {
      colorValue = raw[1];
      posRaw = raw[0];
    } else if (raw.length === 2 && (Array.isArray(raw[0]) || ArrayBuffer.isView(raw[0]) || typeof raw[0] === 'string' || (raw[0] && typeof raw[0] === 'object'))) {
      colorValue = raw[0];
      posRaw = raw[1];
    } else if (raw.length >= 3) {
      colorValue = raw;
      posRaw = undefined;
    } else {
      throw new TypeError(`gradient stop[${index}]: unsupported stop entry`);
    }
  } else if (raw && typeof raw === 'object') {
    if (hasOwn(raw, 'color')) colorValue = raw.color;
    else colorValue = raw;
    posRaw = raw.pos ?? raw.offset ?? raw.position;
  } else {
    throw new TypeError(`gradient stop[${index}]: unsupported stop entry`);
  }
  return { color: parseColor(colorValue), pos: readStopPosition(posRaw) };
}

/**
 * CSS Images §3.4.1 color stop fixup:
 * - first/last omitted positions default to 0 / 1;
 * - omitted interior positions are evenly distributed between nearest specified neighbors;
 * - positions are clamped non-decreasing into [0, 1] (never sorted/reordered; colors keep their order).
 * Accepts stop entries: string color, `{ color, pos|offset|position }`, `{ r, g, b, a, pos }`,
 * `[r, g, b, a, pos]`, `[color, pos]`, `[r, g, b, a]`.
 */
export function normalizeStops(stops) {
  if (!stops || typeof stops.length !== 'number' || stops.length < 1) {
    throw new RangeError('gradient stops: expected a non-empty array');
  }
  const n = stops.length;
  const out = new Array(n);
  for (let i = 0; i < n; i += 1) out[i] = parseStopEntry(stops[i], i);

  if (out[0].pos === undefined) out[0].pos = 0;
  if (n > 1 && out[n - 1].pos === undefined) out[n - 1].pos = 1;

  let i = 0;
  while (i < n) {
    if (out[i].pos !== undefined) {
      i += 1;
      continue;
    }
    const prev = i - 1;
    let next = i;
    while (next < n && out[next].pos === undefined) next += 1;
    if (prev < 0 || next >= n) break;
    const p0 = out[prev].pos;
    const p1 = out[next].pos;
    const span = next - prev;
    for (let k = i; k < next; k += 1) out[k].pos = p0 + ((p1 - p0) * (k - prev)) / span;
    i = next;
  }

  let prevPos = 0;
  for (let k = 0; k < n; k += 1) {
    let p = clamp01(finiteOr(out[k].pos, 0));
    if (p < prevPos) p = prevPos;
    out[k].pos = p === 0 ? 0 : p;
    prevPos = p;
  }
  return out;
}

function stopsKey(normalized) {
  const parts = new Array(normalized.length);
  for (let i = 0; i < normalized.length; i += 1) {
    const s = normalized[i];
    parts[i] = `${s.pos}:${s.color[0]},${s.color[1]},${s.color[2]},${s.color[3]}`;
  }
  return parts.join('|');
}

export class GradientTableBuilder {
  constructor(options = {}) {
    const initialTexels = options.initialTexels !== undefined ? options.initialTexels : 128;
    const capTexels = nextPowerOfTwo(Math.max(2, initialTexels));
    this._data = new Float32Array(capTexels * 4);
    this._map = new Map();
    this._stopCount = 0;
    this.version = 1;
    this._descriptor = {
      data: this._data,
      width: capTexels,
      height: 1,
      usedTexels: 0,
      texelCount: 0,
      stopCount: 0,
      version: this.version,
      texelsPerStop: GRADIENT_TABLE_LAYOUT.TEXELS_PER_STOP,
      floatsPerStop: GRADIENT_TABLE_LAYOUT.FLOATS_PER_STOP,
    };
  }

  get stopCount() {
    return this._stopCount;
  }

  get capacityTexels() {
    return this._data.length / 4;
  }

  get data() {
    return this._data;
  }

  reset() {
    this._map.clear();
    this._stopCount = 0;
    this.version += 1;
    this._sync();
    return this;
  }

  _sync() {
    const d = this._descriptor;
    const capTexels = this._data.length / 4;
    d.data = this._data;
    d.width = capTexels;
    d.height = 1;
    d.usedTexels = this._stopCount * GRADIENT_TABLE_LAYOUT.TEXELS_PER_STOP;
    d.texelCount = d.usedTexels;
    d.stopCount = this._stopCount;
    d.version = this.version;
  }

  addStops(stops) {
    // The fragment shader samples at most MAX_STOPS stops per gradient
    // (shaders.mjs sampleGradientPremul), so intern only the kept prefix:
    // slot counts, table content and shader reads then agree by construction.
    const normalized = normalizeStops(stops).slice(0, GRADIENT_TABLE_LAYOUT.MAX_STOPS);
    const key = stopsKey(normalized);
    const cached = this._map.get(key);
    if (cached !== undefined) return cached;

    const count = normalized.length;
    const neededTexels = (this._stopCount + count) * GRADIENT_TABLE_LAYOUT.TEXELS_PER_STOP;
    if (neededTexels > this.capacityTexels) {
      const nextCapTexels = nextPowerOfTwo(Math.max(neededTexels, this.capacityTexels * 2));
      const nextData = new Float32Array(nextCapTexels * 4);
      nextData.set(this._data);
      this._data = nextData;
    }

    const stopBase = this._stopCount;
    const data = this._data;
    for (let j = 0; j < count; j += 1) {
      const s = normalized[j];
      const base = (stopBase + j) * GRADIENT_TABLE_LAYOUT.FLOATS_PER_STOP;
      data[base] = s.color[0];
      data[base + 1] = s.color[1];
      data[base + 2] = s.color[2];
      data[base + 3] = s.color[3];
      data[base + 4] = s.pos;
      data[base + 5] = 0;
      data[base + 6] = 0;
      data[base + 7] = 0;
    }
    this._stopCount += count;
    this._map.set(key, stopBase);
    this.version += 1;
    this._sync();
    return stopBase;
  }

  addGradient(specOrStops) {
    let stops = null;
    if (Array.isArray(specOrStops) || ArrayBuffer.isView(specOrStops)) stops = specOrStops;
    else if (specOrStops && Array.isArray(specOrStops.stops)) stops = specOrStops.stops;
    else if (specOrStops && specOrStops.gradient && Array.isArray(specOrStops.gradient.stops)) stops = specOrStops.gradient.stops;
    return this.addStops(stops);
  }

  build() {
    this._sync();
    return this._descriptor;
  }
}

export function buildGradientTable(stopsList, options) {
  const builder = new GradientTableBuilder(options);
  if (Array.isArray(stopsList)) {
    for (const item of stopsList) builder.addGradient(item);
  }
  return builder.build();
}

function readVec4(specValue, fallback) {
  if (specValue && typeof specValue.length === 'number' && specValue.length >= 4) {
    return [
      finiteOr(specValue[0], fallback[0]),
      finiteOr(specValue[1], fallback[1]),
      finiteOr(specValue[2], fallback[2]),
      finiteOr(specValue[3], fallback[3]),
    ];
  }
  return fallback.slice();
}

function normalizeRadii(raw) {
  if (raw === undefined || raw === null) return [0, 0, 0, 0];
  if (typeof raw === 'number') {
    const r = Math.max(0, finiteOr(raw, 0));
    return [r, r, r, r];
  }
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length === 1) return normalizeRadii(raw[0]);
    if (raw.length === 2) {
      const a = Math.max(0, finiteOr(raw[0], 0));
      const b = Math.max(0, finiteOr(raw[1], a));
      return [a, b, a, b];
    }
    return [
      Math.max(0, finiteOr(raw[0], 0)),
      Math.max(0, finiteOr(raw[1], 0)),
      Math.max(0, finiteOr(raw[2], 0)),
      Math.max(0, finiteOr(raw[3], 0)),
    ];
  }
  if (typeof raw === 'object') {
    return [
      Math.max(0, finiteOr(raw.tl, 0)),
      Math.max(0, finiteOr(raw.tr, 0)),
      Math.max(0, finiteOr(raw.br, 0)),
      Math.max(0, finiteOr(raw.bl, 0)),
    ];
  }
  return [0, 0, 0, 0];
}

export function isTexturedRenderKind(kind) {
  return kind === RENDER_KIND.TEXTURE_QUAD
    || kind === RENDER_KIND.GLYPH
    || kind === RENDER_KIND.ART_TEXT_QUAD
    || kind === RENDER_KIND.SVG_QUAD
    || kind === RENDER_KIND.LAYER_QUAD
    || kind === RENDER_KIND.BACKDROP_BLUR;
}

const TEXTURE_WRAPPER_KEYS = ['texture', 'glTexture', 'handle'];

export function unwrapTextureHandle(entry) {
  let current = entry;
  for (let depth = 0; depth < 4; depth += 1) {
    if (current === null || current === undefined || typeof current !== 'object') return current;
    let isWrapper = false;
    let next;
    for (const key of TEXTURE_WRAPPER_KEYS) {
      if (hasOwn(current, key)) {
        isWrapper = true;
        const value = current[key];
        if (value !== undefined && value !== null) {
          next = value;
          break;
        }
      }
    }
    if (!isWrapper) return current;
    if (next === undefined) return null;
    current = next;
  }
  return current;
}

export function isTextureHandleLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

export function sanitizeInstanceFlags(raw) {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'object' || typeof raw === 'function') {
    throw new TypeError('air-render: aParams.w flags must be an INSTANCE_FLAGS number; style-contract STYLE_U32.FLAGS objects/raw style flags must not be copied into aParams.w');
  }
  const n = finiteOr(raw, 0);
  return Math.max(0, Math.round(n)) & INSTANCE_FLAGS_KNOWN_MASK;
}

export function instanceFlagsFromShadow(shadow) {
  return shadow && typeof shadow === 'object' && shadow.inset === true
    ? INSTANCE_FLAGS.INSET_SHADOW
    : INSTANCE_FLAGS.OUTER_SHADOW;
}

/**
 * Canonical mapping `{ blur, spread, offsetX|offsetY|x|y, inset }` -> INSTANCE_FLAGS + aExtra slots.
 * `aExtra = [blur, spread, offsetX, offsetY]` applies to the unexpanded element rect.
 */
export function resolveShadowEncoding(shadow = {}) {
  const s = shadow && typeof shadow === 'object' ? shadow : {};
  const blurRaw = s.blur !== undefined ? s.blur : (s.blurRadius !== undefined ? s.blurRadius : s.shadowBlur);
  const spreadRaw = s.spread !== undefined ? s.spread : s.shadowSpread;
  const blur = Math.max(0, finiteOr(blurRaw, 0));
  const spread = finiteOr(spreadRaw, 0);
  let offsetX;
  let offsetY;
  if (Array.isArray(s.offset) && s.offset.length >= 2) {
    offsetX = finiteOr(s.offset[0], 0);
    offsetY = finiteOr(s.offset[1], 0);
  } else {
    const ox = s.offsetX !== undefined ? s.offsetX : (s.x !== undefined ? s.x : s.shadowOffsetX);
    const oy = s.offsetY !== undefined ? s.offsetY : (s.y !== undefined ? s.y : s.shadowOffsetY);
    offsetX = finiteOr(ox, 0);
    offsetY = finiteOr(oy, 0);
  }
  const inset = s.inset === true;
  return {
    flags: inset ? INSTANCE_FLAGS.INSET_SHADOW : INSTANCE_FLAGS.OUTER_SHADOW,
    aExtra: [blur, spread, offsetX, offsetY],
    inset,
    blur,
    spread,
    offsetX,
    offsetY,
  };
}

function extractStops(pick, gradientSpec, inlineStops) {
  let stops = pick('stops');
  if (stops && typeof stops === 'object' && !Array.isArray(stops) && !ArrayBuffer.isView(stops) && Array.isArray(stops.stops)) {
    stops = stops.stops;
  }
  if (stops === undefined && gradientSpec && Array.isArray(gradientSpec.stops)) stops = gradientSpec.stops;
  if (stops === undefined && inlineStops) stops = inlineStops;
  if (stops !== null && stops !== undefined && !Array.isArray(stops) && !ArrayBuffer.isView(stops)) return undefined;
  return stops || undefined;
}

export function createInstanceFields(specInput = {}, gradientTableBuilder) {
  const spec = specInput && typeof specInput === 'object' ? specInput : {};
  const inner = spec.fields && typeof spec.fields === 'object' ? spec.fields : null;
  const pick = (key) => {
    if (hasOwn(spec, key) && spec[key] !== undefined) return spec[key];
    if (inner && hasOwn(inner, key) && inner[key] !== undefined) return inner[key];
    return undefined;
  };

  const fields = {};
  const rawExtra = pick('extra');
  const planShape = hasOwn(spec, 'role') && hasOwn(spec, 'extra') && Array.isArray(spec.rect);
  const planExtra = planShape && Array.isArray(rawExtra) ? rawExtra : null;
  const shadowRaw = pick('shadow');
  const shadowSpec = shadowRaw && typeof shadowRaw === 'object' && !Array.isArray(shadowRaw) ? shadowRaw : null;
  let gradientRaw = pick('gradient');
  let gradientSpec = null;
  let inlineGradientStops;
  if (Array.isArray(gradientRaw) || ArrayBuffer.isView(gradientRaw)) {
    inlineGradientStops = gradientRaw;
    gradientRaw = undefined;
  } else if (gradientRaw && typeof gradientRaw === 'object') {
    gradientSpec = gradientRaw;
  }

  // aPosSize = [x, y, w, h]
  const rect = pick('rect');
  const posSizeRaw = pick('aPosSize');
  let posSize;
  if (posSizeRaw) {
    posSize = readVec4(posSizeRaw, [0, 0, 0, 0]);
  } else if (rect && typeof rect.length === 'number') {
    posSize = readVec4(rect, [0, 0, 0, 0]);
  } else if (rect && typeof rect === 'object') {
    posSize = [
      finiteOr(rect.x, 0),
      finiteOr(rect.y, 0),
      finiteOr(rect.w !== undefined ? rect.w : rect.width, 0),
      finiteOr(rect.h !== undefined ? rect.h : rect.height, 0),
    ];
  } else {
    posSize = [
      finiteOr(pick('x'), 0),
      finiteOr(pick('y'), 0),
      finiteOr(pick('w') !== undefined ? pick('w') : pick('width'), 0),
      finiteOr(pick('h') !== undefined ? pick('h') : pick('height'), 0),
    ];
  }

  const paramsRaw = pick('aParams');
  const kindFromParams = paramsRaw ? finiteOr(paramsRaw[0], RENDER_KIND.BOX) : undefined;
  const kindExplicit = pick('kind');
  let kind;
  if (kindExplicit !== undefined) kind = Math.round(finiteOr(kindExplicit, RENDER_KIND.BOX));
  else if (kindFromParams !== undefined) kind = Math.round(kindFromParams);
  else if (gradientSpec) kind = (gradientSpec.kind === 'radial' || gradientSpec.type === 'radial') ? RENDER_KIND.RADIAL_GRAD : RENDER_KIND.LINEAR_GRAD;
  else kind = RENDER_KIND.BOX;

  const mat1Raw = pick('aMatLoc1');
  const matrix = pick('matrix');
  const aMatLoc1 = mat1Raw
    ? readVec4(mat1Raw, [1, 0, 0, 1])
    : (matrix && matrix.length >= 4 ? [finiteOr(matrix[0], 1), finiteOr(matrix[1], 0), finiteOr(matrix[2], 0), finiteOr(matrix[3], 1)] : [1, 0, 0, 1]);

  const mat2Raw = pick('aMatLoc2');
  const origin = pick('origin') || pick('transformOrigin');
  const ox = origin && origin.length >= 2 ? finiteOr(origin[0], 0) : finiteOr(pick('originX'), 0);
  const oy = origin && origin.length >= 2 ? finiteOr(origin[1], 0) : finiteOr(pick('originY'), 0);
  const txDefault = matrix && matrix.length >= 6 ? finiteOr(matrix[4], 0) : finiteOr(pick('tx'), 0);
  const tyDefault = matrix && matrix.length >= 6 ? finiteOr(matrix[5], 0) : finiteOr(pick('ty'), 0);
  const aMatLoc2 = mat2Raw
    ? readVec4(mat2Raw, [0, 0, 0, 0])
    : [finiteOr(pick('tx'), txDefault), finiteOr(pick('ty'), tyDefault), ox, oy];

  fields.aRadius = pick('aRadius') ? readVec4(pick('aRadius'), [0, 0, 0, 0]) : normalizeRadii(pick('radius') !== undefined ? pick('radius') : pick('radii'));

  if (pick('fromStyleFlags') === true) {
    throw new TypeError('air-render: raw style-contract FLAGS must not be copied into aParams.w; use resolveShadowEncoding / instanceFlagsFromShadow');
  }
  let flags = sanitizeInstanceFlags(pick('flags') !== undefined ? pick('flags') : (paramsRaw ? finiteOr(paramsRaw[3], 0) : 0));

  const hadShadowFlag = (flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0;
  let shadowEncoding = null;
  let legacyPlanShadow = false;
  if (shadowSpec) {
    shadowEncoding = resolveShadowEncoding(shadowSpec);
    flags |= shadowEncoding.flags;
    // Legacy M520 (f28560b6) shadow items: role='shadow', flags=0, extra=[0, opacity, blur, spread] and the
    // rect was already offset/expanded by (x, y, spread). Reconstruct the unexpanded element rect so the shader
    // applies blur/spread/offset itself (new M520 items carry flags + unexpanded rect already).
    const opacityForLegacy = pick('opacity');
    const looksLegacyExtra = planExtra && planExtra.length >= 4
      && finiteOr(planExtra[0], -1) === 0
      && opacityForLegacy !== undefined
      && planExtra[1] === opacityForLegacy
      && finiteOr(planExtra[2], NaN) === shadowEncoding.blur
      && finiteOr(planExtra[3], NaN) === shadowEncoding.spread;
    if (!hadShadowFlag && planShape && pick('role') === 'shadow' && looksLegacyExtra) {
      legacyPlanShadow = true;
      posSize = [
        posSize[0] - shadowEncoding.offsetX + shadowEncoding.spread,
        posSize[1] - shadowEncoding.offsetY + shadowEncoding.spread,
        Math.max(0, posSize[2] - shadowEncoding.spread * 2),
        Math.max(0, posSize[3] - shadowEncoding.spread * 2),
      ];
    }
  }
  if (pick('outerShadow') === true) flags |= INSTANCE_FLAGS.OUTER_SHADOW;
  if (pick('insetShadow') === true) flags |= INSTANCE_FLAGS.INSET_SHADOW;

  let colorRaw = pick('aColor') !== undefined ? pick('aColor') : pick('color');
  if (colorRaw === undefined && shadowSpec && shadowSpec.color !== undefined) colorRaw = shadowSpec.color;
  if (colorRaw === undefined && shadowEncoding) colorRaw = [0, 0, 0, 0.5];
  let aColor = colorRaw !== undefined ? parseColor(colorRaw) : [1, 1, 1, 1];
  const opacityRaw = pick('opacity');
  if (opacityRaw !== undefined && !planShape) {
    const op = clamp01(finiteOr(opacityRaw, 1));
    aColor = [aColor[0], aColor[1], aColor[2], aColor[3] * op];
  }

  const borderWidthRaw = pick('borderWidth');
  const borderWidth = borderWidthRaw !== undefined
    ? Math.max(0, finiteOr(borderWidthRaw, 0))
    : (Array.isArray(pick('border')) ? Math.max(0, finiteOr(pick('border')[0], 0)) : Math.max(0, finiteOr(pick('border'), 0)));

  const stops = extractStops(pick, gradientSpec, inlineGradientStops);
  const gradAngleRaw = pick('angle') !== undefined
    ? pick('angle')
    : (pick('angleDeg') !== undefined
      ? pick('angleDeg')
      : (gradientSpec ? (gradientSpec.angle !== undefined ? gradientSpec.angle : gradientSpec.angleDeg) : undefined));
  const gradStopBaseExplicit = pick('stopBase') !== undefined
    ? pick('stopBase')
    : (gradientSpec && gradientSpec.stopBase !== undefined ? gradientSpec.stopBase : undefined);
  const gradStopCountExplicit = pick('stopCount') !== undefined
    ? pick('stopCount')
    : (gradientSpec && gradientSpec.stopCount !== undefined ? gradientSpec.stopCount : undefined);

  const isGradientKind = kind === RENDER_KIND.LINEAR_GRAD || kind === RENDER_KIND.RADIAL_GRAD;
  const legacyPlanGradient = Boolean(
    isGradientKind
    && planShape
    && gradientSpec
    && gradStopBaseExplicit === undefined
    && planExtra
    && planExtra.length >= 4
    && pick('opacity') !== undefined
    && planExtra[1] === pick('opacity')
    && stops
    && planExtra[0] === stops.length,
  );

  let internedStopBase;
  let internedStopCount;
  const internStops = () => {
    if (internedStopBase !== undefined) return;
    internedStopBase = gradientTableBuilder.addStops(stops);
    internedStopCount = Math.min(stops.length, GRADIENT_TABLE_LAYOUT.MAX_STOPS);
  };
  const resolveGradientStops = (slotBase, slotCount) => {
    let stopBase;
    let stopCount;
    if (stops && gradientTableBuilder && gradStopBaseExplicit === undefined) {
      internStops();
      stopBase = internedStopBase;
      stopCount = gradStopCountExplicit !== undefined ? gradStopCountExplicit : internedStopCount;
    } else {
      stopBase = gradStopBaseExplicit !== undefined
        ? gradStopBaseExplicit
        : (slotBase !== undefined ? slotBase : 0);
      stopCount = gradStopCountExplicit !== undefined
        ? gradStopCountExplicit
        : (stops && typeof stops.length === 'number' ? stops.length : (slotCount !== undefined ? slotCount : 0));
    }
    return {
      stopBase: Math.max(0, Math.round(finiteOr(stopBase, 0))),
      // Clamp to what the shader can sample; explicit counts above the cap would
      // otherwise read past the interned segment.
      stopCount: Math.min(Math.max(0, Math.round(finiteOr(stopCount, 0))), GRADIENT_TABLE_LAYOUT.MAX_STOPS),
    };
  };

  const explicitAExtra = pick('aExtra');
  const genericExtra = Array.isArray(rawExtra) && !legacyPlanShadow && !legacyPlanGradient ? rawExtra : null;
  let aExtra;
  let radialUV = null;

  if (explicitAExtra) {
    // M629: explicit aExtra bypassed the gradient-kind branches below, so a
    // repeating-gradient spec arriving with pre-packed slots silently lost
    // GRADIENT_REPEAT. Honor the declaration on this path too (slots unchanged).
    if ((kind === RENDER_KIND.LINEAR_GRAD || kind === RENDER_KIND.RADIAL_GRAD)
      && ((gradientSpec && gradientSpec.repeating === true) || pick('repeating') === true)) {
      flags |= INSTANCE_FLAGS.GRADIENT_REPEAT;
    }
    aExtra = readVec4(explicitAExtra, [0, 0, 0, 0]);
  } else if ((flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0) {
    if (shadowEncoding) {
      aExtra = shadowEncoding.aExtra.slice();
    } else if (planShape && planExtra && !legacyPlanShadow) {
      aExtra = readVec4(planExtra, [0, 0, 0, 0]);
    } else {
      const enc = resolveShadowEncoding({
        blur: pick('blur') !== undefined ? pick('blur') : pick('shadowBlur'),
        spread: pick('spread') !== undefined ? pick('spread') : pick('shadowSpread'),
        offset: pick('offset') || pick('shadowOffset'),
        offsetX: pick('offsetX'),
        offsetY: pick('offsetY'),
        inset: (flags & INSTANCE_FLAGS.INSET_SHADOW) !== 0,
      });
      aExtra = enc.aExtra;
    }
  } else if (kind === RENDER_KIND.LINEAR_GRAD) {
    let angleRaw = gradAngleRaw;
    let slotBase;
    let slotCount;
    let slotBorder;
    if (legacyPlanGradient) {
      angleRaw = angleRaw !== undefined ? angleRaw : planExtra[2];
      slotBase = 0;
      slotCount = planExtra[0];
      slotBorder = 0;
    } else if (planShape && planExtra) {
      if (angleRaw === undefined) angleRaw = planExtra[0];
      slotBase = planExtra[1];
      slotCount = planExtra[2];
      slotBorder = planExtra[3];
    } else if (genericExtra) {
      if (angleRaw === undefined) angleRaw = genericExtra[0];
      slotBase = genericExtra[1];
      slotCount = genericExtra[2];
      slotBorder = genericExtra[3];
    }
    const angleDeg = finiteOr(angleRaw, 180);
    const sc = resolveGradientStops(slotBase, slotCount);
    const bw = borderWidthRaw !== undefined ? borderWidth : Math.max(0, finiteOr(slotBorder, borderWidth));
    if ((gradientSpec && gradientSpec.repeating === true) || pick('repeating') === true) {
      flags |= INSTANCE_FLAGS.GRADIENT_REPEAT;
    }
    aExtra = [angleDeg, sc.stopBase, sc.stopCount, bw];
  } else if (kind === RENDER_KIND.RADIAL_GRAD) {
    let slotRx;
    let slotRy;
    let slotCx;
    let slotCy;
    let legacyRadius;
    if (legacyPlanGradient) {
      legacyRadius = planExtra[3];
    } else if (planShape && planExtra) {
      slotRx = planExtra[0];
      slotRy = planExtra[1];
      slotCx = planExtra[2];
      slotCy = planExtra[3];
    } else if (genericExtra) {
      slotRx = genericExtra[0];
      slotRy = genericExtra[1];
      slotCx = genericExtra[2];
      slotCy = genericExtra[3];
    }
    if ((gradientSpec && gradientSpec.repeating === true) || pick('repeating') === true) {
      flags |= INSTANCE_FLAGS.GRADIENT_REPEAT;
    }
    let rxRaw = pick('rx');
    if (rxRaw === undefined && gradientSpec && gradientSpec.rx !== undefined) rxRaw = gradientSpec.rx;
    let ryRaw = pick('ry');
    if (ryRaw === undefined && gradientSpec && gradientSpec.ry !== undefined) ryRaw = gradientSpec.ry;
    const specRadius = pick('radius');
    let radius;
    if (gradientSpec && Number.isFinite(finiteOr(gradientSpec.radius, NaN))) {
      radius = finiteOr(gradientSpec.radius, NaN);
    } else if (typeof specRadius === 'number' && Number.isFinite(specRadius)) {
      radius = specRadius;
    } else if (legacyRadius !== undefined && Number.isFinite(finiteOr(legacyRadius, NaN))) {
      radius = finiteOr(legacyRadius, NaN);
    } else {
      radius = NaN;
    }
    if (Number.isFinite(radius) && radius > 0) {
      if (rxRaw === undefined || rxRaw === null) rxRaw = radius;
      if (ryRaw === undefined || ryRaw === null) ryRaw = radius;
    }
    const rx = Math.max(0.0001, finiteOr(rxRaw, finiteOr(slotRx, posSize[2] * 0.5)));
    const ry = Math.max(0.0001, finiteOr(ryRaw, finiteOr(slotRy, posSize[3] * 0.5)));
    const centerRaw = pick('center');
    let cxRaw;
    let cyRaw;
    if (centerRaw && centerRaw.length >= 2) {
      cxRaw = centerRaw[0];
      cyRaw = centerRaw[1];
    } else {
      cxRaw = pick('centerX') !== undefined ? pick('centerX') : pick('cx');
      if (cxRaw === undefined && gradientSpec) cxRaw = gradientSpec.centerX !== undefined ? gradientSpec.centerX : gradientSpec.cx;
      if (cxRaw === undefined) cxRaw = slotCx;
      cyRaw = pick('centerY') !== undefined ? pick('centerY') : pick('cy');
      if (cyRaw === undefined && gradientSpec) cyRaw = gradientSpec.centerY !== undefined ? gradientSpec.centerY : gradientSpec.cy;
      if (cyRaw === undefined) cyRaw = slotCy;
    }
    const cx = finiteOr(cxRaw, 0);
    const cy = finiteOr(cyRaw, 0);
    aExtra = [rx, ry, cx, cy];

    const uvrRaw = pick('aUVRect') !== undefined ? pick('aUVRect') : (pick('uvRect') !== undefined ? pick('uvRect') : null);
    const slotBase = uvrRaw ? finiteOr(uvrRaw[0], 0) : 0;
    const slotCountRaw = uvrRaw ? finiteOr(uvrRaw[1], 0) : 0;
    const sc = resolveGradientStops(slotBase, slotCountRaw > 0 ? slotCountRaw : undefined);
    radialUV = [sc.stopBase, sc.stopCount, uvrRaw ? finiteOr(uvrRaw[2], 0) : 0, uvrRaw ? finiteOr(uvrRaw[3], 0) : 0];
  } else if (kind === RENDER_KIND.BOX) {
    let bw = borderWidth;
    if (borderWidthRaw === undefined && genericExtra) {
      bw = Math.max(0, finiteOr(genericExtra[0], bw));
    }
    aExtra = [bw, 0, 0, 0];
  } else {
    aExtra = [0, 0, 0, 0];
  }

  const borderColorRaw = pick('aBorderColor') !== undefined ? pick('aBorderColor') : pick('borderColor');
  let aBorderColor = borderColorRaw !== undefined ? parseColor(borderColorRaw) : [0, 0, 0, 0];

  const clipRaw = pick('aClipRect') !== undefined ? pick('aClipRect') : pick('clipRect');
  let aClipRect;
  if (clipRaw && typeof clipRaw.length !== 'number' && typeof clipRaw === 'object') {
    aClipRect = [
      finiteOr(clipRaw.x, 0),
      finiteOr(clipRaw.y, 0),
      finiteOr(clipRaw.w !== undefined ? clipRaw.w : clipRaw.width, -1),
      finiteOr(clipRaw.h !== undefined ? clipRaw.h : clipRaw.height, 0),
    ];
  } else {
    aClipRect = clipRaw ? readVec4(clipRaw, [0, 0, -1, 0]) : [0, 0, -1, 0];
  }

  let aUVRect;
  if (radialUV) {
    aUVRect = radialUV;
  } else {
    let uvRaw = pick('aUVRect') !== undefined ? pick('aUVRect') : pick('uvRect');
    if ((uvRaw === undefined || uvRaw === null) && pick('glyphUvs') !== undefined) uvRaw = pick('glyphUvs');
    aUVRect = uvRaw ? readVec4(uvRaw, [0, 0, 1, 1]) : [0, 0, 1, 1];
  }

  // M613 text-stroke: GLYPH-only. Spec forms: textStroke {width|widthPx, color},
  // or flat strokeWidth/strokeColor (+ optional sdfRadiusPx on either shape).
  // Invalid width/color leaves the instance exactly as before (no flag).
  // M629: alpha<=0 stroke color matches air-font normalizeTextStrokeInput (no
  // flag); a flat width only wins when finite and positive (0/NaN/Infinity fall
  // back to the box width); widths clamp to MAX_TEXT_STROKE_WIDTH_PX so a huge
  // input cannot overflow the Float32 instance slot; hostile getters degrade
  // to "no stroke" instead of throwing out of field construction.
  if (kind === RENDER_KIND.GLYPH) {
    const tsOuter = hasOwn(spec, 'textStroke') && spec.textStroke !== undefined ? spec.textStroke : undefined;
    const tsInner = inner && typeof inner === 'object' && hasOwn(inner, 'textStroke') ? inner.textStroke : undefined;
    const tsBox = tsOuter !== undefined && tsOuter !== null && typeof tsOuter === 'object' && !Array.isArray(tsOuter)
      ? tsOuter
      : (tsInner !== undefined && tsInner !== null && typeof tsInner === 'object' && !Array.isArray(tsInner) ? tsInner : null);
    const readBoxWidth = () => {
      if (!tsBox) return undefined;
      try {
        return tsBox.width !== undefined ? tsBox.width : tsBox.widthPx;
      } catch (_e) { return undefined; }
    };
    const flatWidth = pick('strokeWidth');
    const flatW = flatWidth !== undefined ? finiteOr(flatWidth, 0) : 0;
    const boxWidthRaw = readBoxWidth();
    const boxW = boxWidthRaw !== undefined ? finiteOr(boxWidthRaw, 0) : 0;
    const strokeW = flatW > 0 && Number.isFinite(flatW) ? flatW : boxW;
    if (strokeW > 0 && Number.isFinite(strokeW)) {
      let strokeColorRaw = pick('strokeColor');
      if (strokeColorRaw === undefined && tsBox) {
        try { strokeColorRaw = tsBox.color; } catch (_e) { strokeColorRaw = undefined; }
      }
      if (strokeColorRaw === undefined && tsBox) {
        try { strokeColorRaw = tsBox.strokeColor; } catch (_e) { strokeColorRaw = undefined; }
      }
      let strokeColor = null;
      if (strokeColorRaw !== undefined && strokeColorRaw !== null) {
        try { strokeColor = parseColor(strokeColorRaw); } catch (_e) { strokeColor = null; }
      }
      // M643 R2: a shadow bit already set means aExtra/aBorderColor carry the
      // shadow encoding, and the shader checks shadow before stroke. Setting
      // GLYPH_STROKE here would overwrite the shadow slots with stroke values
      // and render a hybrid garbage instance (stroke width read as blur).
      // Shadow wins: stroke contribution is skipped entirely. True
      // shadow+stroke composition needs two instances (follow-up F1).
      const hasShadowFlag = (flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0;
      if (strokeColor && strokeColor[3] > 0 && !hasShadowFlag) {
        let radiusRaw = pick('sdfRadiusPx');
        if (radiusRaw === undefined && tsBox) {
          try { radiusRaw = tsBox.sdfRadiusPx; } catch (_e) { radiusRaw = undefined; }
        }
        if (radiusRaw === undefined && tsBox) {
          try { radiusRaw = tsBox.sdfRadius; } catch (_e) { radiusRaw = undefined; }
        }
        const sdfRadius = Math.min(MAX_TEXT_STROKE_WIDTH_PX, Math.max(0.0001, finiteOr(radiusRaw, 1.5)));
        flags |= INSTANCE_FLAGS.GLYPH_STROKE;
        aExtra = [Math.min(strokeW, MAX_TEXT_STROKE_WIDTH_PX), sdfRadius, 0, 0];
        aBorderColor = strokeColor;
      }
    }
  }

  // M660 pack-time reconciliation for a caller-supplied GLYPH_STROKE bit
  // (raw flags / aParams). The stroke block above only ever *sets* the bit;
  // a raw bit with no valid stroke payload (zero aExtra, transparent border,
  // non-GLYPH kind, a shadow bit sharing the slots, or a spec this function
  // just rejected) would enter the shader stroke branch with garbage slots.
  // Keep the bit only for a complete, shadow-free GLYPH packing; otherwise
  // clear the bit and leave every slot byte-identical.
  if ((flags & INSTANCE_FLAGS.GLYPH_STROKE) !== 0) {
    const hasShadowBit = (flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0;
    const packedWidth = aExtra ? finiteOr(aExtra[0], 0) : 0;
    const packedAlpha = aBorderColor ? finiteOr(aBorderColor[3], 0) : 0;
    if (kind !== RENDER_KIND.GLYPH || hasShadowBit || !(packedWidth > 0) || !(packedAlpha > 0)) {
      flags &= ~INSTANCE_FLAGS.GLYPH_STROKE;
    }
  }

  const texPage = Math.max(0, Math.round(finiteOr(
    pick('texOrAtlasPage') !== undefined ? pick('texOrAtlasPage')
      : (pick('texturePage') !== undefined ? pick('texturePage') : pick('page')),
    paramsRaw ? finiteOr(paramsRaw[1], 0) : 0,
  )));
  const auxHandle = Math.round(finiteOr(pick('auxHandle'), paramsRaw ? finiteOr(paramsRaw[2], -1) : -1));

  fields.aPosSize = posSize;
  fields.aMatLoc1 = aMatLoc1;
  fields.aMatLoc2 = aMatLoc2;
  fields.aColor = aColor;
  fields.aParams = [kind, texPage, auxHandle, flags];
  fields.aExtra = aExtra;
  fields.aBorderColor = aBorderColor;
  fields.aClipRect = aClipRect;
  fields.aUVRect = aUVRect;
  return fields;
}

export function writeRenderInstance(target, instanceIndex, spec, gradientTableBuilder) {
  const base = instanceIndex * INSTANCE_STRIDE_FLOATS;
  if (Array.isArray(spec) || ArrayBuffer.isView(spec)) {
    for (let i = 0; i < INSTANCE_STRIDE_FLOATS; i += 1) target[base + i] = Number(spec[i]) || 0;
    return target;
  }
  const fields = createInstanceFields(spec || {}, gradientTableBuilder);
  writeInstance(target, instanceIndex, fields);
  return target;
}

function lookupTable(table, key) {
  if (table == null) return undefined;
  if (typeof table === 'function') return table(key);
  if (table instanceof Map) return table.get(key);
  if (Array.isArray(table) || ArrayBuffer.isView(table)) {
    return Number.isInteger(key) && key >= 0 ? table[key] : undefined;
  }
  if (typeof table === 'object') {
    if (typeof table.get === 'function') return table.get(key);
    return hasOwn(table, key) ? table[key] : undefined;
  }
  return undefined;
}

function sameScissor(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a.length !== 'number' || typeof b.length !== 'number') return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function resetBatchObject(target) {
  target.firstInstance = 0;
  target.instanceOffset = 0;
  target.count = 0;
  target.instanceCount = 0;
  target.byteOffset = 0;
  target.byteLength = 0;
  target.kind = -1;
  target.texturePage = 0;
  target.program = null;
  target.programKey = null;
  target.texture = null;
  target.textureKey = null;
  target.gradTable = undefined;
  target.scissor = null;
  target.hasGradient = false;
  target._mixKind = false;
  target._mixTexPage = false;
  return target;
}

function computeBatchesInto(data, count, options, outBatches, pool) {
  outBatches.length = 0;
  if (count <= 0) return outBatches;

  let open = null;
  for (let i = 0; i < count; i += 1) {
    const base = i * INSTANCE_STRIDE_FLOATS;
    const kind = Math.round(data[base + OFF_PARAMS]);
    const texPage = data[base + OFF_PARAMS + 1];
    const auxHandle = data[base + OFF_PARAMS + 2];
    const m = options.meta && options.meta[i] && typeof options.meta[i] === 'object'
      ? options.meta[i]
      : undefined;

    let programRef;
    if (m && hasOwn(m, 'program')) {
      programRef = m.program;
    } else if (typeof options.resolveProgram === 'function') {
      programRef = options.resolveProgram(kind, i, data, base);
    } else if (options.programs != null) {
      const p = lookupTable(options.programs, kind);
      programRef = p !== undefined ? p : options.program;
    } else {
      programRef = options.program;
    }
    if (programRef === undefined) programRef = null;
    const programKey = m && m.programKey !== undefined ? m.programKey : programRef;

    // Texture resolution priority: explicit non-null meta.texture handle > options.textures table by page.
    // Explicit `texture: null` falls through to the page table so instances from different pages never merge.
    let texHandle = null;
    let textureKey;
    let explicitKey;
    if (m && hasOwn(m, 'textureKey') && m.textureKey !== undefined && m.textureKey !== null) {
      explicitKey = unwrapTextureHandle(m.textureKey);
    }
    let directTexture;
    if (m && hasOwn(m, 'texture') && m.texture !== null && m.texture !== undefined) {
      const unwrapped = unwrapTextureHandle(m.texture);
      if (unwrapped !== null && unwrapped !== undefined) directTexture = unwrapped;
    }
    if (directTexture !== undefined) {
      texHandle = directTexture;
      textureKey = explicitKey !== undefined ? explicitKey : directTexture;
    } else if (options.textures != null) {
      const raw = lookupTable(options.textures, texPage);
      const unwrapped = unwrapTextureHandle(raw);
      if (unwrapped !== undefined && unwrapped !== null) {
        texHandle = unwrapped;
        textureKey = explicitKey !== undefined ? explicitKey : unwrapped;
      } else {
        texHandle = null;
        textureKey = explicitKey !== undefined ? explicitKey : texPage;
      }
    } else {
      texHandle = null;
      textureKey = explicitKey !== undefined ? explicitKey : texPage;
    }

    let gradTableRef;
    if (m && hasOwn(m, 'gradTable')) {
      gradTableRef = m.gradTable;
    } else if (typeof options.gradTableFor === 'function') {
      gradTableRef = options.gradTableFor({ index: i, kind, texturePage: texPage, auxHandle, base });
    } else if (options.gradTables != null && (kind === RENDER_KIND.LINEAR_GRAD || kind === RENDER_KIND.RADIAL_GRAD) && auxHandle >= 0) {
      const g = lookupTable(options.gradTables, auxHandle);
      gradTableRef = g !== undefined ? g : options.gradTable;
    } else {
      gradTableRef = options.gradTable;
    }
    const gradKey = gradTableRef === undefined ? DEFAULT_GRAD_KEY : gradTableRef;

    const scissor = m && m.scissor !== undefined ? m.scissor : (options.scissor !== undefined ? options.scissor : null);
    const isGradient = kind === RENDER_KIND.LINEAR_GRAD || kind === RENDER_KIND.RADIAL_GRAD;

    // Merge compatibility: same program, same texture handle/page key, same gradTable, same scissor.
    // textureKey already encodes texPage whenever no shared handle is proven, so pages never cross-merge.
    if (open
      && Object.is(open.programKey, programKey)
      && Object.is(open.textureKey, textureKey)
      && Object.is(open._gradKey, gradKey)
      && sameScissor(open.scissor, scissor)) {
      open.count += 1;
      open.instanceCount = open.count;
      open.byteLength = open.count * INSTANCE_STRIDE_BYTES;
      if (open.kind !== kind) open._mixKind = true;
      if (open.texturePage !== texPage) open._mixTexPage = true;
      open.hasGradient = open.hasGradient || isGradient;
      continue;
    }

    const slot = outBatches.length;
    let batchObj = pool ? pool[slot] : undefined;
    if (!batchObj) {
      batchObj = {};
      if (pool) pool[slot] = batchObj;
    }
    resetBatchObject(batchObj);
    batchObj.firstInstance = i;
    batchObj.instanceOffset = i;
    batchObj.count = 1;
    batchObj.instanceCount = 1;
    batchObj.byteOffset = i * INSTANCE_STRIDE_BYTES;
    batchObj.byteLength = INSTANCE_STRIDE_BYTES;
    batchObj.kind = kind;
    batchObj.texturePage = texPage;
    batchObj.program = programRef;
    batchObj.programKey = programKey;
    batchObj.texture = texHandle == null ? null : texHandle;
    batchObj.textureKey = textureKey;
    batchObj.gradTable = gradTableRef;
    batchObj._gradKey = gradKey;
    batchObj.scissor = scissor;
    batchObj.hasGradient = isGradient;
    outBatches.push(batchObj);
    open = batchObj;
  }

  for (let i = 0; i < outBatches.length; i += 1) {
    const b = outBatches[i];
    if (b._mixKind) b.kind = -1;
    if (b._mixTexPage) b.texturePage = -1;
  }
  return outBatches;
}

export function groupInstances(instances, count, options = {}) {
  if (!instances || typeof instances.length !== 'number') {
    throw new TypeError('groupInstances: instances must be array-like');
  }
  const isTyped = ArrayBuffer.isView(instances);
  const maxCount = isTyped
    ? Math.floor(instances.length / INSTANCE_STRIDE_FLOATS)
    : instances.length;
  const n = count === undefined ? maxCount : count;
  if (!Number.isInteger(n) || n < 0 || n > maxCount) {
    throw new RangeError(`groupInstances: invalid instance count ${String(n)} (max ${maxCount})`);
  }
  let localOptions = options || {};
  let data;
  let meta = localOptions.meta;
  let gradBuilder = localOptions.gradientTableBuilder instanceof GradientTableBuilder
    ? localOptions.gradientTableBuilder
    : (localOptions.gradientTable instanceof GradientTableBuilder ? localOptions.gradientTable : null);
  if (isTyped) {
    data = instances instanceof Float32Array
      ? instances
      : new Float32Array(instances.buffer, instances.byteOffset, instances.length);
  } else {
    data = new Float32Array(n * INSTANCE_STRIDE_FLOATS);
    if (!gradBuilder) gradBuilder = new GradientTableBuilder();
    if (!meta) {
      meta = new Array(n);
      localOptions = { ...localOptions, meta };
    }
    for (let i = 0; i < n; i += 1) {
      writeRenderInstance(data, i, instances[i], gradBuilder);
      if (meta[i] === undefined && instances[i] && typeof instances[i] === 'object') {
        meta[i] = instances[i];
      }
    }
  }
  const batches = Array.isArray(localOptions.batches) ? localOptions.batches : [];
  const pool = Array.isArray(localOptions.batchPool) ? localOptions.batchPool : null;
  computeBatchesInto(data, n, localOptions, batches, pool);
  const gradTable = localOptions.gradTable !== undefined
    ? localOptions.gradTable
    : (gradBuilder ? gradBuilder.build() : null);
  const result = localOptions.result && typeof localOptions.result === 'object' ? localOptions.result : {};
  result.batches = batches;
  result.drawCalls = batches.length;
  result.instanceCount = n;
  result.count = n;
  result.instances = data;
  result.gradTable = gradTable;
  return result;
}

export function normalizeGradientTableInput(table) {
  if (table == null) return null;
  let resolved = table;
  if (typeof resolved.build === 'function' && !ArrayBuffer.isView(resolved) && !resolved.data) {
    resolved = resolved.build();
  }
  if (ArrayBuffer.isView(resolved)) {
    const floats = resolved instanceof Float32Array
      ? resolved
      : new Float32Array(resolved.buffer, resolved.byteOffset, resolved.length);
    if (floats.length === 0 || floats.length % 4 !== 0) {
      throw new RangeError('gradTable Float32Array length must be a positive multiple of 4');
    }
    return {
      data: floats,
      width: floats.length / 4,
      height: 1,
      version: undefined,
      source: table,
      isData: true,
    };
  }
  if (typeof resolved === 'object' && resolved.data && ArrayBuffer.isView(resolved.data)) {
    const data = resolved.data instanceof Float32Array
      ? resolved.data
      : new Float32Array(resolved.data.buffer, resolved.data.byteOffset, resolved.data.length);
    const height = Math.max(1, Math.round(finiteOr(resolved.height, 1)));
    const width = resolved.width !== undefined
      ? Math.round(resolved.width)
      : Math.floor(data.length / (4 * height));
    if (width < 1 || data.length < width * height * 4) {
      throw new RangeError(`gradTable invalid dimensions ${width}x${height} for data length ${data.length}`);
    }
    return {
      data,
      width,
      height,
      version: typeof resolved.version === 'number' ? resolved.version : undefined,
      source: resolved,
      isData: true,
    };
  }
  return { texture: resolved, isData: false, source: resolved };
}

export function ensureGradientTableGLTexture(gl, table, state) {
  const norm = normalizeGradientTableInput(table);
  if (!norm) return { texture: null, uploaded: false, uploadBytes: 0, width: 0, height: 0 };
  if (!norm.isData) {
    return { texture: norm.texture || null, uploaded: false, uploadBytes: 0, width: 0, height: 0 };
  }

  const allocW = nextPowerOfTwo(Math.max(2, norm.width));
  const allocH = nextPowerOfTwo(Math.max(1, norm.height));
  let needNewTexture = !state.texture || state.allocatedWidth !== allocW || state.allocatedHeight !== allocH;

  if (needNewTexture) {
    if (state.texture && typeof gl.deleteTexture === 'function') {
      gl.deleteTexture(state.texture);
    }
    state.texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
    gl.bindTexture(gl.TEXTURE_2D, state.texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, allocW, allocH);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    state.allocatedWidth = allocW;
    state.allocatedHeight = allocH;
  } else {
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
    gl.bindTexture(gl.TEXTURE_2D, state.texture);
  }

  const needUpload = needNewTexture
    || norm.version === undefined
    || state.uploadedVersion !== norm.version
    || state.uploadedData !== norm.data
    || state.uploadedWidth !== norm.width
    || state.uploadedHeight !== norm.height;

  let uploadBytes = 0;
  if (needUpload) {
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, norm.width, norm.height, gl.RGBA, gl.FLOAT, norm.data);
    uploadBytes = norm.width * norm.height * 4 * FLOAT_BYTES;
    state.uploadedVersion = norm.version;
    state.uploadedData = norm.data;
    state.uploadedWidth = norm.width;
    state.uploadedHeight = norm.height;
  }

  return {
    texture: state.texture,
    uploaded: needUpload,
    uploadBytes,
    width: norm.width,
    height: norm.height,
  };
}

function isPlainObjectItem(item) {
  return item !== null && typeof item === 'object' && !ArrayBuffer.isView(item) && !Array.isArray(item);
}

export class RenderBatcher {
  constructor(options = {}) {
    const initialCap = nextPowerOfTwo(Math.max(1, Math.floor(finiteOr(options.initialCapacity, 256))));
    this._capacityInstances = initialCap;
    this._data = new Float32Array(nextPowerOfTwo(initialCap * INSTANCE_STRIDE_FLOATS));
    this._batches = [];
    this._batchPool = [];
    this._meta = [];
    this._instanceCount = 0;
    this.gradientTable = new GradientTableBuilder(options.gradientTable || {});
    this.gradTableBuilder = this.gradientTable;
    this._gradTexStates = new WeakMap();
  }

  get instances() {
    return this._data;
  }

  get data() {
    return this._data;
  }

  get capacityInstances() {
    return this._capacityInstances;
  }

  get capacity() {
    return this._capacityInstances;
  }

  get capacityFloats() {
    return this._data.length;
  }

  get instanceCount() {
    return this._instanceCount;
  }

  get count() {
    return this._instanceCount;
  }

  get batches() {
    return this._batches;
  }

  get drawCalls() {
    return this._batches.length;
  }

  get instanceBufferBytes() {
    return this._data.byteLength;
  }

  _ensureCapacity(neededInstances) {
    if (neededInstances <= this._capacityInstances) return;
    let nextCap = this._capacityInstances;
    while (nextCap < neededInstances) nextCap *= 2;
    const nextData = new Float32Array(nextPowerOfTwo(nextCap * INSTANCE_STRIDE_FLOATS));
    nextData.set(this._data);
    this._data = nextData;
    this._capacityInstances = nextCap;
  }

  reset() {
    this._instanceCount = 0;
    this._meta.length = 0;
    this._batches.length = 0;
    this.gradientTable.reset();
    return this;
  }

  begin() {
    return this.reset();
  }

  beginFrame() {
    return this.reset();
  }

  push(item, meta) {
    const index = this._instanceCount;
    this._ensureCapacity(index + 1);
    writeRenderInstance(this._data, index, item, this.gradientTable);
    this._meta.push(meta !== undefined ? meta : (isPlainObjectItem(item) ? item : undefined));
    this._instanceCount = index + 1;
    return index;
  }

  batch(input, countOrOptions, maybeOptions) {
    let options = {};
    let count;
    if (typeof countOrOptions === 'number') {
      count = countOrOptions;
      options = maybeOptions || {};
    } else {
      options = countOrOptions || {};
      count = options.count;
    }

    this.reset();

    if (ArrayBuffer.isView(input)) {
      const floats = input instanceof Float32Array
        ? input
        : new Float32Array(input.buffer, input.byteOffset, input.length);
      const offsetInstances = Math.max(0, Math.floor(finiteOr(options.offset, 0)));
      const available = Math.max(0, Math.floor(floats.length / INSTANCE_STRIDE_FLOATS) - offsetInstances);
      const n = count === undefined ? available : count;
      if (!Number.isInteger(n) || n < 0 || n > available) {
        throw new RangeError(`RenderBatcher.batch: invalid count ${String(n)} (available ${available})`);
      }
      this._ensureCapacity(n);
      const srcStart = offsetInstances * INSTANCE_STRIDE_FLOATS;
      const totalFloats = n * INSTANCE_STRIDE_FLOATS;
      this._data.set(floats.subarray(srcStart, srcStart + totalFloats), 0);
      this._instanceCount = n;
      return this._finishBatch(options);
    }

    if (input == null) {
      return this._finishBatch(options);
    }

    if (typeof input === 'object' && !Array.isArray(input) && input.instances && !input.aPosSize && !input.fields) {
      const nestedOptions = { ...input, ...options };
      delete nestedOptions.instances;
      const nestedCount = input.count !== undefined ? input.count : count;
      if (nestedCount !== undefined) return this.batch(input.instances, nestedCount, nestedOptions);
      return this.batch(input.instances, nestedOptions);
    }

    if (typeof input.length === 'number' && typeof input !== 'string') {
      const n = count === undefined ? input.length : count;
      if (!Number.isInteger(n) || n < 0 || n > input.length) {
        throw new RangeError(`RenderBatcher.batch: invalid item count ${String(n)}`);
      }
      for (let i = 0; i < n; i += 1) {
        this.push(input[i], options.meta ? options.meta[i] : undefined);
      }
      return this._finishBatch(options);
    }

    this.push(input, options.meta ? options.meta[0] : undefined);
    return this._finishBatch(options);
  }

  build(options = {}) {
    return this._finishBatch(options);
  }

  _finishBatch(options) {
    const meta = options.meta || (this._meta.length >= this._instanceCount && this._instanceCount > 0 ? this._meta : undefined);
    const batchOptions = { ...options, meta };
    computeBatchesInto(this._data, this._instanceCount, batchOptions, this._batches, this._batchPool);
    const gradTable = options.gradTable !== undefined
      ? options.gradTable
      : this.gradientTable.build();
    return {
      instances: this._data,
      count: this._instanceCount,
      instanceCount: this._instanceCount,
      batches: this._batches,
      batchesInfo: this._batches,
      drawCalls: this._batches.length,
      gradTable,
      capacityInstances: this._capacityInstances,
      instanceBufferBytes: this._data.byteLength,
    };
  }

  uploadGradTable(gl, table) {
    if (!gl || typeof gl.createTexture !== 'function') {
      throw new TypeError('RenderBatcher.uploadGradTable: a WebGL2 context or mock gl is required');
    }
    let state = this._gradTexStates.get(gl);
    if (!state) {
      state = {};
      this._gradTexStates.set(gl, state);
    }
    const result = ensureGradientTableGLTexture(gl, table !== undefined ? table : this.gradientTable.build(), state);
    return result.texture;
  }
}
