/**
 * air-font-bake atlas-plan（离线字形图集预烘焙规划器）。
 *
 * 输入字体字节 + 字符集，借助真实 audit-font-shaper wasm（fs_glyph_bbox 取字形墨迹包围盒、
 * fs_advance_of 取 advance）与 air-font createGlyphAtlas 的确定性 shelf 打包器，产出可序列化、
 * 无时间戳、无绝对路径的图集 manifest；实际像素栅格化由后续烘焙器按 manifest 执行，
 * 运行时不再调用 measureText / fillText。
 *
 * 坐标与单位约定（全部确定性整数/浮点算术）：
 * - sizePx 为 CSS 像素；dpr 为设备像素比；图集与字形几何以设备像素（device px）表达，
 *   rasterSizePx = sizePx * dpr，font-shaper 以该字号打开（advance / ascender / descender 均为设备像素）。
 * - 顶层 ascentPx / descentPx / lineHeightPx 为 CSS 像素（sizePx 口径，descentPx 为正幅值），
 *   ascentDevicePx / descentDevicePx / lineHeightDevicePx 为设备像素。
 * - 墨迹包围盒来自 fs_glyph_bbox（字体单位，y 向上），按 scale = rasterSizePx / unitsPerEm 换算为设备像素：
 *     inkLeft   = floor(xMin * scale + phaseShift)
 *     inkRight  = ceil (xMax * scale + phaseShift)
 *     inkTop    = ceil (yMax * scale)              // 基线上方高度
 *     inkBelow  = ceil (-yMin * scale)             // 基线下方高度（可 ≤0：全部在基线之上）
 *     w = inkRight - inkLeft + 2 * padding
 *     h = inkTop + inkBelow + 2 * padding
 *     bearingX = inkLeft - padding                 // 笔位到 cell 左缘偏移（= offsetX）
 *     baseline = inkTop + padding                  // cell 顶到基线距离（= bearingY；offsetY = -baseline）
 *   phaseShift 为 0（phases=1 / phase 0）或 phase / 4（phases=4 的 0, 0.25, 0.5, 0.75 设备像素）。
 * - 无轮廓但有 cmap 映射的字形（如空格）产出 0x0 空 cell（x=y=u=v=0）并保留 advance；未映射码点进入
 *   missingCodePoints（不崩溃、不占位）。
 * - 4 相位子像素公式（对齐 Skia 1/4 像素量化）：q = round(penX * 4)；phase = ((q % 4) + 4) % 4；
 *   basePenX = (q - phase) / 4（整数）；绘制矩形 x = basePenX + offsetX，y = baselineScreenY + offsetY。
 *   phases=1 时 basePenX = penX（不量化），phase 恒 0。
 * - manifest JSON 键序/数组序稳定（codePoint 升序、phase 升序），不含时间戳与路径，两次运行逐字节一致。
 */

import { createGlyphAtlas } from '../../src/air-font/glyph-atlas.mjs';
import { createFontShaperAsync } from '../../src/air-font/font-shaper.mjs';
import { normalizeCharset } from './charset.mjs';

const GLYPH_BBOX_OK = 0;
const GLYPH_BBOX_NO_GLYPH = 2;
const GLYPH_BBOX_NO_OUTLINE = 3;

function readGlyphBBox(shaper, codePoint) {
  const wasm = shaper.exports;
  const fn = wasm.fs_glyph_bbox;
  if (typeof fn !== 'function') return { missingExport: true };
  const status = fn.call(wasm, codePoint >>> 0) | 0;
  if (status !== GLYPH_BBOX_OK) return { status };
  const outPtr = wasm.fs_output_ptr() >>> 0;
  const view = new Float32Array(wasm.memory.buffer, outPtr, 4);
  return { status, bbox: { xMin: view[0], yMin: view[1], xMax: view[2], yMax: view[3] } };
}

export const ATLAS_PLAN_SCHEMA = 'air-font-bake/atlas-plan/1';
export const PHASE_COUNT = 4;
export const ATLAS_PLAN_ERROR = Object.freeze({
  INVALID_OPTION: 'invalid-option',
  INVALID_PHASES: 'invalid-phases',
  MISSING_FONT: 'missing-font',
  MISSING_WASM: 'missing-wasm',
  INVALID_WASM: 'invalid-wasm',
  WASM_MISSING_GLYPH_BBOX: 'wasm-missing-glyph-bbox',
  FONT_PARSE_FAILED: 'font-parse-failed',
  SHAPER_ERROR: 'shaper-error',
  MAX_PAGES: 'max-pages',
  GLYPH_TOO_LARGE: 'glyph-too-large',
  INVALID_GLYPH: 'invalid-glyph',
  PRESET_PAGE_FAILED: 'preset-page-failed',
});

export class AtlasPlanError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'AtlasPlanError';
    this.code = code;
    this.errorCode = code;
    for (const [key, value] of Object.entries(details)) {
      if (key !== 'name' && key !== 'message') this[key] = value;
    }
  }
}

function n0(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num === 0) return 0;
  return num;
}

function toBytes(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function requirePositiveFinite(value, fallback, label) {
  const raw = value === undefined ? fallback : value;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new AtlasPlanError(`${label} must be a positive finite number, got ${String(raw)}`, ATLAS_PLAN_ERROR.INVALID_OPTION, { option: label });
  }
  return num;
}

function requirePositiveInt(value, fallback, label) {
  const raw = value === undefined ? fallback : value;
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new AtlasPlanError(`${label} must be a positive integer, got ${String(raw)}`, ATLAS_PLAN_ERROR.INVALID_OPTION, { option: label });
  }
  return num;
}

function requireNonNegInt(value, fallback, label) {
  const raw = value === undefined ? fallback : value;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new AtlasPlanError(`${label} must be a non-negative integer, got ${String(raw)}`, ATLAS_PLAN_ERROR.INVALID_OPTION, { option: label });
  }
  return num;
}

function normalizePhases(value) {
  const raw = value === undefined ? 1 : value;
  if (raw !== 1 && raw !== PHASE_COUNT) {
    throw new AtlasPlanError(`phases must be 1 or ${PHASE_COUNT}, got ${String(raw)}`, ATLAS_PLAN_ERROR.INVALID_PHASES, { phases: raw });
  }
  return raw;
}

// Bake-side key normalization must match the runtime canonical form
// (src/air-font glyph-atlas fontFields/normalizeAtlasWeight): 'bold'->700,
// 'normal'->400, style trimmed+lowercased to its first word ('oblique 20deg'
// -> 'oblique'), family trimmed. Canonical inputs are byte-identical, so
// existing manifests' keys do not change; raw inputs ('ITALIC', 'bold')
// previously produced keys the runtime could never hit.
function normalizeWeight(value) {
  const raw = value === undefined ? 400 : value;
  if (typeof raw === 'string') {
    const w = raw.trim().toLowerCase();
    if (w === 'normal') return 400;
    if (w === 'bold') return 700;
    const n = Number(w);
    if (Number.isFinite(n) && n > 0) return n;
    throw new AtlasPlanError(`weight must be a positive finite number, got ${String(raw)}`, ATLAS_PLAN_ERROR.INVALID_OPTION, { option: 'weight' });
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new AtlasPlanError(`weight must be a positive finite number, got ${String(raw)}`, ATLAS_PLAN_ERROR.INVALID_OPTION, { option: 'weight' });
  }
  return num;
}

function normalizeStyle(value) {
  if (value === undefined || value === null) return 'normal';
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AtlasPlanError(`style must be a non-empty string, got ${String(value)}`, ATLAS_PLAN_ERROR.INVALID_OPTION, { option: 'style' });
  }
  return value.trim().toLowerCase().split(/\s+/)[0];
}

function normalizeFamily(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AtlasPlanError('family must be a non-empty string', ATLAS_PLAN_ERROR.INVALID_OPTION, { option: 'family' });
  }
  return value.trim();
}

function normalizeOnOverflow(value) {
  if (value === undefined || value === null) return 'throw';
  if (value !== 'throw' && value !== 'null') {
    throw new AtlasPlanError(`onOverflow must be 'throw' or 'null', got ${String(value)}`, ATLAS_PLAN_ERROR.INVALID_OPTION, { option: 'onOverflow' });
  }
  return value;
}

/**
 * 规划离线字形图集。成功返回确定性 manifest 对象；缺字码点进入 manifest.missingCodePoints。
 * 图集放不下时默认抛 AtlasPlanError（code='max-pages' | 'glyph-too-large'）；onOverflow:'null' 时返回 null。
 */
export async function planGlyphAtlas(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const sizePx = requirePositiveFinite(opts.sizePx, 24, 'sizePx');
  const dpr = requirePositiveFinite(opts.dpr, 1, 'dpr');
  const phases = normalizePhases(opts.phases);
  const pageWidth = requirePositiveInt(opts.pageWidth, 1024, 'pageWidth');
  const pageHeight = requirePositiveInt(opts.pageHeight, 1024, 'pageHeight');
  const padding = requireNonNegInt(opts.padding, 2, 'padding');
  const maxPages = requirePositiveInt(opts.maxPages, 16, 'maxPages');
  const family = normalizeFamily(opts.family);
  const weight = normalizeWeight(opts.weight);
  const style = normalizeStyle(opts.style);
  const onOverflow = normalizeOnOverflow(opts.onOverflow);

  const fontBytes = toBytes(opts.fontBytes);
  if (!fontBytes || fontBytes.byteLength === 0) {
    throw new AtlasPlanError('planGlyphAtlas requires non-empty fontBytes', ATLAS_PLAN_ERROR.MISSING_FONT);
  }
  const wasmBytes = toBytes(opts.shaperWasmBytes);
  if (!wasmBytes || wasmBytes.byteLength === 0) {
    throw new AtlasPlanError('planGlyphAtlas requires non-empty shaperWasmBytes', ATLAS_PLAN_ERROR.MISSING_WASM);
  }
  const requestedCodePoints = normalizeCharset(opts.codePoints === undefined ? [] : opts.codePoints, {
    includeAsciiPrintable: false,
    excludeControlChars: false,
  });

  let shaper;
  try {
    shaper = await createFontShaperAsync({ wasmBytes });
  } catch (err) {
    throw new AtlasPlanError(
      `failed to instantiate font shaper wasm: ${err && err.message ? err.message : String(err)}`,
      ATLAS_PLAN_ERROR.INVALID_WASM,
      { cause: err },
    );
  }
  if (typeof shaper.exports.fs_glyph_bbox !== 'function') {
    throw new AtlasPlanError(
      'font shaper wasm does not export fs_glyph_bbox (glyph ink bounding box)',
      ATLAS_PLAN_ERROR.WASM_MISSING_GLYPH_BBOX,
    );
  }

  const rasterSizePx = sizePx * dpr;
  let face;
  try {
    face = shaper.openFont(fontBytes, { fontSizePx: rasterSizePx });
  } catch (err) {
    throw new AtlasPlanError(
      `failed to parse font bytes: ${err && err.message ? err.message : String(err)}`,
      ATLAS_PLAN_ERROR.FONT_PARSE_FAILED,
      { cause: err, fontErrorCode: err && err.code !== undefined ? err.code : null },
    );
  }
  const unitsPerEm = face.unitsPerEm >>> 0;
  if (unitsPerEm === 0) {
    throw new AtlasPlanError('font unitsPerEm must be positive', ATLAS_PLAN_ERROR.FONT_PARSE_FAILED);
  }
  const scale = rasterSizePx / unitsPerEm;

  const atlas = createGlyphAtlas({
    maxWidth: pageWidth,
    maxHeight: pageHeight,
    padding,
    format: 'r8',
    maxPages,
    overflowPolicy: 'fail',
  });

  const keyPrefix = `${family}|${weight}|${style}|${sizePx}`;
  const glyphs = [];
  const missingCodePoints = [];

  for (const cp of requestedCodePoints) {
    const char = String.fromCodePoint(cp);
    let bbox = null;
    let hasOutline = false;
    let bboxResolved = false;
    const bboxAttempt = readGlyphBBox(shaper, cp);
    if (bboxAttempt.missingExport) {
      throw new AtlasPlanError(
        'font shaper wasm does not export fs_glyph_bbox (glyph ink bounding box)',
        ATLAS_PLAN_ERROR.WASM_MISSING_GLYPH_BBOX,
        { codePoint: cp },
      );
    }
    if (bboxAttempt.status === GLYPH_BBOX_OK) {
      bbox = bboxAttempt.bbox;
      hasOutline = true;
      bboxResolved = true;
    } else if (bboxAttempt.status === GLYPH_BBOX_NO_GLYPH) {
      missingCodePoints.push(cp);
      continue;
    } else if (bboxAttempt.status === GLYPH_BBOX_NO_OUTLINE) {
      bbox = null;
      hasOutline = false;
      bboxResolved = true;
    } else {
      throw new AtlasPlanError(
        `fs_glyph_bbox failed for U+${cp.toString(16).toUpperCase().padStart(4, '0')}: status ${bboxAttempt.status}`,
        ATLAS_PLAN_ERROR.SHAPER_ERROR,
        { codePoint: cp },
      );
    }
    if (!bboxResolved) {
      throw new AtlasPlanError(
        'font shaper wasm does not export fs_glyph_bbox (glyph ink bounding box)',
        ATLAS_PLAN_ERROR.WASM_MISSING_GLYPH_BBOX,
        { codePoint: cp },
      );
    }

    let advanceDevice = 0;
    try {
      advanceDevice = Number(shaper.getAdvance(face, cp));
    } catch (err) {
      throw new AtlasPlanError(
        `fs_advance_of failed for U+${cp.toString(16).toUpperCase().padStart(4, '0')}`,
        ATLAS_PLAN_ERROR.SHAPER_ERROR,
        { codePoint: cp, cause: err },
      );
    }
    if (!Number.isFinite(advanceDevice)) advanceDevice = 0;

    let xMinPx = 0;
    let xMaxPx = 0;
    let yMaxPx = 0;
    let yMinPx = 0;
    if (hasOutline) {
      xMinPx = bbox.xMin * scale;
      xMaxPx = bbox.xMax * scale;
      yMaxPx = bbox.yMax * scale;
      yMinPx = bbox.yMin * scale;
      if (!(xMaxPx > xMinPx) || !(yMaxPx > yMinPx)) {
        // 退化零面积包围盒按无墨迹处理（仍保留 advance）
        hasOutline = false;
      }
    }

    for (let phase = 0; phase < phases; phase += 1) {
      const phaseOffsetPx = phases > 1 ? phase / PHASE_COUNT : 0;
      const key = phases > 1 ? `${keyPrefix}|${cp}|p${phase}` : `${keyPrefix}|${cp}`;
      let w = 0;
      let h = 0;
      let bearingX = 0;
      let baseline = 0;
      if (hasOutline) {
        const inkLeft = Math.floor(xMinPx + phaseOffsetPx);
        const inkRight = Math.ceil(xMaxPx + phaseOffsetPx);
        const inkTop = Math.ceil(yMaxPx);
        const inkBelow = Math.ceil(-yMinPx);
        w = inkRight - inkLeft + 2 * padding;
        h = inkTop + inkBelow + 2 * padding;
        bearingX = inkLeft - padding;
        baseline = inkTop + padding;
        if (w <= 0 || h <= 0) {
          w = 0;
          h = 0;
          bearingX = 0;
          baseline = 0;
        }
      }
      const offsetX = bearingX;
      const offsetY = -baseline;

      let info;
      try {
        info = atlas.addGlyph({
          key,
          width: w,
          height: h,
          bearingX,
          baselineY: baseline,
          advancePx: advanceDevice,
          codePoint: cp,
          char,
        });
      } catch (err) {
        throw new AtlasPlanError(
          `atlas.addGlyph failed for U+${cp.toString(16).toUpperCase().padStart(4, '0')} phase ${phase}: ${err && err.message ? err.message : String(err)}`,
          ATLAS_PLAN_ERROR.INVALID_GLYPH,
          { codePoint: cp, phase, key, cause: err },
        );
      }
      if (!info) {
        const lastError = atlas.lastError || null;
        const code = lastError && lastError.code ? lastError.code : ATLAS_PLAN_ERROR.MAX_PAGES;
        if (onOverflow === 'null') return null;
        throw new AtlasPlanError(
          `glyph atlas overflow (${code}) at U+${cp.toString(16).toUpperCase().padStart(4, '0')} phase ${phase}`,
          code,
          { lastError, codePoint: cp, phase, key, pageWidth, pageHeight, padding, maxPages },
        );
      }

      glyphs.push({
        codePoint: cp,
        char,
        phase,
        key,
        page: info.pageIndex,
        x: n0(info.x),
        y: n0(info.y),
        w: n0(info.width),
        h: n0(info.height),
        u0: n0(info.u0),
        v0: n0(info.v0),
        u1: n0(info.u1),
        v1: n0(info.v1),
        offsetX: n0(offsetX),
        offsetY: n0(offsetY),
        baseline: n0(baseline),
        bearingX: n0(bearingX),
        bearingY: n0(baseline),
        advancePx: n0(advanceDevice),
        advanceCssPx: n0(advanceDevice / dpr),
        phaseOffsetPx: n0(phaseOffsetPx),
      });
    }
  }

  const pages = atlas.getPages().map((page) => ({
    pageIndex: page.pageIndex,
    width: page.width,
    height: page.height,
    format: page.format,
    glyphCount: page.glyphCount,
  }));

  const ascentDevicePx = face.ascenderPx;
  const descentDevicePx = Math.abs(face.descenderPx);
  const lineHeightDevicePx = face.lineHeightPx;

  const manifest = {
    schema: ATLAS_PLAN_SCHEMA,
    kind: 'glyph-atlas-plan',
    fontKey: {
      family,
      weight,
      style,
      sizePx,
      dpr,
      rasterSizePx,
      keyPrefix,
      fontHash: face.fontHash >>> 0,
      unitsPerEm,
    },
    unitsPerEm,
    sizePx,
    dpr,
    rasterSizePx: n0(rasterSizePx),
    ascentPx: n0(ascentDevicePx / dpr),
    descentPx: n0(descentDevicePx / dpr),
    ascentDevicePx: n0(ascentDevicePx),
    descentDevicePx: n0(descentDevicePx),
    lineHeightPx: n0(lineHeightDevicePx / dpr),
    lineHeightDevicePx: n0(lineHeightDevicePx),
    phases,
    pageWidth,
    pageHeight,
    padding,
    maxPages,
    pageCount: pages.length,
    glyphCount: glyphs.length,
    pages,
    glyphs,
    missingCodePoints: missingCodePoints.slice(),
    counts: {
      requestedCodePoints: requestedCodePoints.length,
      presentCodePoints: requestedCodePoints.length - missingCodePoints.length,
      missingCodePoints: missingCodePoints.length,
      glyphEntries: glyphs.length,
      pages: pages.length,
    },
  };
  return manifest;
}

/** 确定性序列化 manifest；同一 manifest 多次序列化逐字节一致（稳定键序与数组序，无时间戳/路径）。 */
export function stringifyAtlasPlan(manifest, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  return JSON.stringify(manifest, null, opts.pretty === false ? undefined : 2);
}

/**
 * 4 相位子像素选择公式（phases=1 时恒 phase=0、basePenX=penX、不量化）。
 * 返回 { phase, basePenX, snappedPenX, residualPx }：
 *   basePenX 为整数设备像素笔位（phases=4），snappedPenX = basePenX + phase/4，residualPx = penX - snappedPenX。
 */
export function selectPhase(penXDevice, phases = PHASE_COUNT) {
  if (phases !== 1 && phases !== PHASE_COUNT) {
    throw new AtlasPlanError(`phases must be 1 or ${PHASE_COUNT}, got ${String(phases)}`, ATLAS_PLAN_ERROR.INVALID_PHASES, { phases });
  }
  const pen = Number(penXDevice);
  if (!Number.isFinite(pen)) {
    throw new TypeError(`penXDevice must be a finite number, got ${String(penXDevice)}`);
  }
  if (phases === 1) {
    return { phase: 0, basePenX: n0(pen), snappedPenX: n0(pen), residualPx: 0 };
  }
  const q = Math.round(pen * PHASE_COUNT);
  const phase = ((q % PHASE_COUNT) + PHASE_COUNT) % PHASE_COUNT;
  const basePenX = (q - phase) / PHASE_COUNT;
  const snappedPenX = q / PHASE_COUNT;
  return {
    phase,
    basePenX: n0(basePenX),
    snappedPenX: n0(snappedPenX),
    residualPx: n0(pen - snappedPenX),
  };
}

/** 把 manifest.glyphs 索引为 `${codePoint}|${phase}` -> entry 的 Map（供 resolveGlyphQuad 复用）。 */
export function indexAtlasManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.glyphs)) {
    throw new TypeError('indexAtlasManifest requires a manifest object with glyphs array');
  }
  const index = new Map();
  for (const entry of manifest.glyphs) {
    index.set(`${entry.codePoint}|${entry.phase}`, entry);
  }
  return index;
}

/**
 * 运行时纯函数：按笔位 penXDevice 选相位并返回图集条目与屏幕四元组。
 * quad.x = basePenX + offsetX，quad.y = baselineDeviceY + offsetY（offsetY = -baseline）。
 * 未命中（缺字）返回 null。
 */
export function resolveGlyphQuad(manifest, codePoint, penXDevice, baselineDeviceY = 0, index = null) {
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.glyphs)) {
    throw new TypeError('resolveGlyphQuad requires a manifest object with glyphs array');
  }
  const phases = manifest.phases === PHASE_COUNT ? PHASE_COUNT : 1;
  const selection = selectPhase(penXDevice, phases);
  let entry = null;
  if (index instanceof Map) {
    entry = index.get(`${codePoint}|${selection.phase}`) || null;
  } else {
    for (const candidate of manifest.glyphs) {
      if (candidate.codePoint === codePoint && candidate.phase === selection.phase) {
        entry = candidate;
        break;
      }
    }
  }
  if (!entry) return null;
  const baseline = Number(baselineDeviceY) || 0;
  return {
    entry,
    selection,
    quad: {
      pageIndex: entry.page,
      x: n0(selection.basePenX + entry.offsetX),
      y: n0(baseline + entry.offsetY),
      w: entry.w,
      h: entry.h,
      u0: entry.u0,
      v0: entry.v0,
      u1: entry.u1,
      v1: entry.v1,
    },
  };
}

/**
 * 纯辅助：为后续栅格化烘焙器生成逐条目请求列表（不读写文件）。
 * penCellX 为 cell 内笔位 x = padding - (bearingX + padding) + phaseOffsetPx；
 * baselineCellY 为 cell 内基线 y（与 air-platform rasterizeGlyph 的 alphabetic 基线一致）。
 */
export function buildRasterRequests(manifest) {
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.glyphs)) {
    throw new TypeError('buildRasterRequests requires a manifest object with glyphs array');
  }
  const padding = Number(manifest.padding) || 0;
  return manifest.glyphs.map((g) => {
    const phaseOffsetPx = g.phaseOffsetPx !== undefined
      ? g.phaseOffsetPx
      : (manifest.phases === PHASE_COUNT ? g.phase / PHASE_COUNT : 0);
    const inkLeft = g.bearingX + padding;
    return {
      key: g.key,
      codePoint: g.codePoint,
      char: g.char,
      phase: g.phase,
      phaseOffsetPx: n0(phaseOffsetPx),
      cellWidth: g.w,
      cellHeight: g.h,
      penCellX: n0(padding - inkLeft + phaseOffsetPx),
      baselineCellY: n0(g.baseline),
      advancePx: g.advancePx,
      fontKey: { ...manifest.fontKey },
    };
  });
}

/**
 * 纯辅助：按 manifest 建一个预置 air-font 图集（loadPresetPage 原样保留页尺寸与字形坐标），
 * 供运行时/测试以 manifest 的 key/UV/度量直接查询。页数为 0 时返回空图集。
 * glyph.page 必须能在 manifest.pages 中找到对应页；孤儿条目（页不存在）抛 AtlasPlanError
 * （code='invalid-option'，附 codePoint/key/page），绝不静默丢弃条目。
 * pages[].pageIndex 必须与数组序位严格一致（pages[i].pageIndex === i，规划自产恒为连续
 * 0..N-1）：非连续/重复/乱序声明会被顺序分配的物理页静默重映射，与 resolveGlyphQuad
 * 返回的声明页号不一致，故在此结构化拒收（附 pageIndex/expectedPageIndex/position）。
 */
export function createAtlasFromManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.glyphs) || !Array.isArray(manifest.pages)) {
    throw new TypeError('createAtlasFromManifest requires a manifest object with pages and glyphs arrays');
  }
  for (let position = 0; position < manifest.pages.length; position += 1) {
    const declared = manifest.pages[position] && manifest.pages[position].pageIndex;
    if (declared !== position) {
      throw new AtlasPlanError(
        `manifest.pages[${position}] declares pageIndex ${String(declared)}, expected sequential ${position}`,
        ATLAS_PLAN_ERROR.INVALID_OPTION,
        { pageIndex: declared === undefined ? null : declared, expectedPageIndex: position, position, option: 'pages' },
      );
    }
  }
  const knownPages = new Set(manifest.pages.map((page) => page && page.pageIndex));
  for (const entry of manifest.glyphs) {
    if (!knownPages.has(entry.page)) {
      throw new AtlasPlanError(
        `glyph ${entry.key} references page ${entry.page} which is missing from manifest.pages`,
        ATLAS_PLAN_ERROR.INVALID_OPTION,
        { codePoint: entry.codePoint, key: entry.key, page: entry.page, option: 'pages' },
      );
    }
  }
  const atlas = createGlyphAtlas({
    maxWidth: manifest.pageWidth,
    maxHeight: manifest.pageHeight,
    padding: manifest.padding,
    format: 'r8',
    maxPages: manifest.maxPages,
    overflowPolicy: 'fail',
  });
  const byPage = new Map();
  for (const page of manifest.pages) byPage.set(page.pageIndex, []);
  for (const g of manifest.glyphs) {
    if (!byPage.has(g.page)) byPage.set(g.page, []);
    byPage.get(g.page).push(g);
  }
  for (const page of manifest.pages) {
    const entries = (byPage.get(page.pageIndex) || []).map((g) => ({
      key: g.key,
      x: g.x,
      y: g.y,
      width: g.w,
      height: g.h,
      bearingX: g.bearingX,
      baselineY: g.baseline,
      advancePx: g.advancePx,
      codePoint: g.codePoint,
      char: g.char,
    }));
    const loaded = atlas.loadPresetPage({
      width: page.width,
      height: page.height,
      format: page.format || 'r8',
      glyphs: entries,
    });
    if (!loaded) {
      const lastError = atlas.lastError || null;
      throw new AtlasPlanError(
        `failed to load preset page ${page.pageIndex}`,
        (lastError && lastError.code) || ATLAS_PLAN_ERROR.PRESET_PAGE_FAILED,
        { lastError, pageIndex: page.pageIndex },
      );
    }
  }
  return atlas;
}

export default planGlyphAtlas;
