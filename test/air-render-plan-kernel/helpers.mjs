import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
export const WASM_PATH = path.join(
  REPO_ROOT,
  'crates',
  'audit-render-plan-kernel',
  'dist',
  'audit_render_plan_kernel.wasm',
);

export const NODE_STRIDE_U32 = 12;
export const STYLE_STRIDE_U32 = 128;
export const RUN_STRIDE_U32 = 16;
export const GLYPH_STRIDE_U32 = 20;
export const GRADIENT_STRIDE_U32 = 32;
export const GRADIENT_STOP_STRIDE_U32 = 8;
export const ITEM_STRIDE_FLOATS = 72;
export const INSTANCE_STRIDE_FLOATS = 44;
export const BATCH_STRIDE_U32 = 8;

export const ITEM_OFF = Object.freeze({
  KIND: 0,
  ROLE: 1,
  NODE_ID: 2,
  RECT: 3,
  RADIUS: 7,
  COLOR: 11,
  BORDER_COLOR: 15,
  BORDER_WIDTH: 19,
  CLIP_PRESENT: 20,
  CLIP_RECT: 21,
  TEXTURE_REF: 25,
  TEX_PAGE: 26,
  GLYPH_UVS_PRESENT: 27,
  GLYPH_UVS: 28,
  UV_RECT_PRESENT: 32,
  UV_RECT: 33,
  AUX_HANDLE: 37,
  FLAGS: 38,
  OPACITY: 39,
  EXTRA: 40,
  BORDER_WIDTHS_PRESENT: 44,
  BORDER_WIDTHS: 45,
  A_EXTRA_PRESENT: 49,
  A_EXTRA: 50,
  BORDER_STYLE_PRESENT: 54,
  BORDER_STYLE: 55,
  TEXT_STROKE_PRESENT: 56,
  TEXT_STROKE_WIDTH: 57,
  TEXT_STROKE_COLOR: 58,
  RADIUS_Y_PRESENT: 62,
  RADIUS_Y: 63,
  TEXTURE_REF_PRESENT: 67,
});

export const BATCH_OFF = Object.freeze({
  FIRST_INSTANCE: 0,
  INSTANCE_COUNT: 1,
  KIND: 2,
  TEXTURE_PAGE: 3,
  HAS_GRADIENT: 4,
  HAS_CLIP_PATH: 5,
  BYTE_OFFSET: 6,
  BYTE_LENGTH: 7,
});

export function fround(value) {
  return Math.fround(value);
}

const scratchF32 = new Float32Array(1);
const scratchU32 = new Uint32Array(scratchF32.buffer);

export function f32Bits(value) {
  scratchF32[0] = Math.fround(value);
  return scratchU32[0] >>> 0;
}

const BORDER_STYLE_CODE = Object.freeze({ none: 0, solid: 1, dashed: 2, dotted: 3 });
const BORDER_STYLE_NAME = ['none', 'solid', 'dashed', 'dotted'];

export function writeWordF32(row, offset, value) {
  row[offset] = f32Bits(value);
}

function bitsToF32(bits) {
  scratchU32[0] = bits >>> 0;
  return scratchF32[0];
}

/**
 * Build a matched pair: a JS plain style object for `buildRenderPlan`'s
 * `styleOf` and a StyleRecord v2 row (layout words via the canonical encoder,
 * paint words 86..106 written directly) for the Rust kernel. Every numeric
 * value is rounded to f32 so both sides start from identical numbers.
 */
export function stylePair(spec = {}) {
  const borderWidths = (spec.borderWidths ?? [0, 0, 0, 0]).map(fround);
  const borderWidth = Math.max(...borderWidths);
  const borderStyleName = spec.borderStyle
    ?? (borderWidth > 0 ? 'solid' : 'none');
  const bgColor = (spec.bgColor ?? [0, 0, 0, 0]).map(fround);
  const color = (spec.color ?? [0, 0, 0, 1]).map(fround);
  const borderColor = (spec.borderColor ?? [0, 0, 0, 1]).map(fround);
  const radius = (spec.radius ?? [0, 0, 0, 0]).map(fround);
  const display = spec.display ?? 'block';
  const overflow = spec.overflow ?? 'visible';
  const zIndex = spec.zIndex ?? 0;
  const opacity = fround(spec.opacity ?? 1);

  const jsStyle = {
    display,
    overflow,
    borderWidths,
    borderStyle: borderStyleName,
    bgColor,
    color,
    borderColor,
    radius,
    zIndex,
    opacity,
  };
  if (spec.overflowX !== undefined) jsStyle.overflowX = spec.overflowX;
  if (spec.overflowY !== undefined) jsStyle.overflowY = spec.overflowY;
  if (spec.gradRef !== undefined) jsStyle.gradRef = spec.gradRef;

  const fields = {
    display,
    overflow,
    borderTopWidth: borderWidths[0],
    borderRightWidth: borderWidths[1],
    borderBottomWidth: borderWidths[2],
    borderLeftWidth: borderWidths[3],
    zIndex,
    opacity,
  };
  if (spec.overflowX !== undefined) fields.overflowX = spec.overflowX;
  if (spec.overflowY !== undefined) fields.overflowY = spec.overflowY;
  const row = encodeStyleRecordV2(fields);
  row[86] = BORDER_STYLE_CODE[borderStyleName] ?? 0;
  for (let i = 0; i < 4; i += 1) {
    row[89 + i] = f32Bits(bgColor[i]);
    row[93 + i] = f32Bits(color[i]);
    row[97 + i] = f32Bits(borderColor[i]);
    row[101 + i] = f32Bits(radius[i]);
  }
  // StyleRecord v2 side refs are 1-based row ids (0 = none); the JS render-plan
  // side-table handle is the 0-based row index.
  if (spec.gradRef !== undefined) row[108] = (spec.gradRef + 1) >>> 0;
  return { jsStyle, row };
}

export class SceneBuilder {
  constructor(viewport = {}) {
    this.viewport = {
      width: fround(viewport.width ?? 0),
      height: fround(viewport.height ?? 0),
      dpr: fround(viewport.dpr ?? 1),
      scrollX: fround(viewport.scrollX ?? 0),
      scrollY: fround(viewport.scrollY ?? 0),
    };
    this.nodes = [];
    this.styleRows = [];
    this.runRows = [];
    this.glyphRows = [];
    this.gradients = [];
    this.gradientRows = [];
    this.gradientStopRows = [];
  }

  /**
   * Intern a raw JS gradient side-table record (same object the reference
   * `buildRenderPlan` receives in `sideTables.gradient[i]`) and encode the
   * matching kernel gradient + stop rows. Returns the 0-based handle used as
   * `style.gradRef` (the kernel style row stores handle + 1).
   */
  addGradient(gradient) {
    const handle = this.gradients.length;
    this.gradients.push(gradient);
    const row = new Array(GRADIENT_STRIDE_U32).fill(0);
    const kindRaw = gradient && gradient.kind !== undefined ? gradient.kind : gradient?.type;
    row[0] = kindRaw === 'radial' ? 1 : 0;
    row[1] = gradient && gradient.repeating === true ? 1 : 0;
    const angleRaw = gradient && gradient.angle !== null && gradient.angle !== undefined
      ? gradient.angle
      : gradient?.angleDeg;
    row[2] = f32Bits(typeof angleRaw === 'number' && Number.isFinite(angleRaw) ? angleRaw : NaN);
    row[3] = f32Bits(typeof gradient?.radius === 'number' && Number.isFinite(gradient.radius) ? gradient.radius : NaN);
    const optional = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
    row[4] = f32Bits(optional(gradient?.rx));
    row[5] = f32Bits(optional(gradient?.ry));
    row[6] = f32Bits(optional(gradient?.centerX !== undefined ? gradient.centerX : gradient?.cx));
    row[7] = f32Bits(optional(gradient?.centerY !== undefined ? gradient.centerY : gradient?.cy));
    const stopStart = this.gradientStopRows.length;
    const stops = Array.isArray(gradient?.stops) ? gradient.stops : [];
    for (const stop of stops) {
      const srow = new Array(GRADIENT_STOP_STRIDE_U32).fill(0);
      let rawOffset = null;
      let rawColor = null;
      if (Array.isArray(stop) && stop.length >= 2) {
        rawOffset = stop[0] === null || stop[0] === undefined ? null : Number(stop[0]);
        rawColor = stop[1];
      } else if (stop && typeof stop === 'object') {
        const raw = stop.offset !== undefined && stop.offset !== null
          ? stop.offset
          : (stop.position !== undefined && stop.position !== null
            ? stop.position
            : (stop.pos !== undefined && stop.pos !== null ? stop.pos : null));
        rawOffset = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
        rawColor = stop.color;
      }
      srow[0] = f32Bits(rawOffset !== null ? rawOffset : NaN);
      let color = [NaN, NaN, NaN, NaN];
      if (Array.isArray(rawColor) || ArrayBuffer.isView(rawColor)) {
        if (rawColor.length >= 3) {
          color = [Number(rawColor[0]), Number(rawColor[1]), Number(rawColor[2]), rawColor.length >= 4 ? Number(rawColor[3]) : 1];
        }
      } else if (rawColor && typeof rawColor === 'object') {
        const r = rawColor.r !== undefined ? rawColor.r : rawColor.R;
        const g = rawColor.g !== undefined ? rawColor.g : rawColor.G;
        const b = rawColor.b !== undefined ? rawColor.b : rawColor.B;
        const a = rawColor.a !== undefined ? rawColor.a : (rawColor.A !== undefined ? rawColor.A : (rawColor.alpha !== undefined ? rawColor.alpha : 1));
        color = [r, g, b, a];
      }
      for (let k = 0; k < 4; k += 1) {
        const v = color[k];
        srow[1 + k] = f32Bits(typeof v === 'number' && Number.isFinite(v) ? v : NaN);
      }
      this.gradientStopRows.push(srow);
    }
    row[8] = stopStart >>> 0;
    row[9] = stops.length >>> 0;
    const descriptor = typeof gradient?.descriptor === 'string' ? gradient.descriptor : '';
    if (descriptor.length > 0) {
      const bytes = new TextEncoder().encode(descriptor);
      if (bytes.length > 64) throw new Error('gradient descriptor exceeds 64 UTF-8 bytes');
      for (let i = 0; i < bytes.length; i += 1) {
        if (bytes[i] >= 0x80) throw new Error('gradient descriptor must be ASCII for the kernel slice');
        row[12 + (i >> 2)] |= bytes[i] << ((i & 3) * 8);
      }
      row[10] = bytes.length;
    }
    this.gradientRows.push(row);
    return handle;
  }

  addElement({ nodeId, parent = -1, style = {}, rect = null }) {
    const index = this.nodes.length;
    const pair = stylePair(style);
    const styleRow = this.styleRows.length;
    this.styleRows.push(pair.row);
    const record = {
      parent,
      nodeId,
      kind: 0,
      styleRow,
      jsStyle: pair.jsStyle,
      runRow: 0xffffffff,
      rect: rect ? rect.map(fround) : null,
      children: [],
      jsRun: null,
      textContent: '',
    };
    this.nodes.push(record);
    if (parent >= 0) this.nodes[parent].children.push(index);
    return index;
  }

  addText({
    nodeId,
    parent,
    style = null,
    shareParentStyle = false,
    rect = null,
    textContent = 'A',
    runs = [],
  }) {
    const index = this.nodes.length;
    let styleRow;
    let jsStyle;
    if (shareParentStyle) {
      styleRow = this.nodes[parent].styleRow;
      jsStyle = this.nodes[parent].jsStyle;
    } else {
      const pair = stylePair(style ?? {});
      styleRow = this.styleRows.length;
      this.styleRows.push(pair.row);
      jsStyle = pair.jsStyle;
    }
    let runRow = 0xffffffff;
    let jsRun = null;
    if (runs.length > 0) {
      runRow = this.runRows.length;
      const baseRunRow = runRow;
      const jsRuns = runs.map((run, runIndex) => {
        const runRectRaw = run.rect === undefined || run.rect === null
          ? null
          : run.rect.map(fround);
        const hasRect = runRectRaw !== null && runRectRaw.every((v) => Number.isFinite(v));
        const runColor = run.color ? run.color.map(fround) : null;
        const runTexture = run.textureRef !== undefined ? fround(run.textureRef) : null;
        const glyphStart = this.glyphRows.length;
        const jsGlyphs = run.glyphs.map((glyph) => {
          const gRect = glyph.rect.map(fround);
          const gUvs = (glyph.uvs ?? [0, 0, 1, 1]).map(fround);
          const gColor = glyph.color ? glyph.color.map(fround) : null;
          const gTexture = glyph.textureRef !== undefined ? fround(glyph.textureRef) : null;
          const gStroke = glyph.stroke
            ? { width: fround(glyph.stroke.width), color: glyph.stroke.color.map(fround) }
            : null;
          const grow = new Array(GLYPH_STRIDE_U32).fill(0);
          for (let i = 0; i < 4; i += 1) {
            grow[i] = f32Bits(gRect[i]);
            grow[4 + i] = f32Bits(gUvs[i]);
            grow[8 + i] = f32Bits(gColor ? gColor[i] : 0);
            grow[15 + i] = f32Bits(gStroke ? gStroke.color[i] : 0);
          }
          grow[12] = (gColor ? 1 : 0) | (gTexture !== null ? 2 : 0);
          grow[13] = f32Bits(gTexture ?? 0);
          grow[14] = f32Bits(gStroke ? gStroke.width : 0);
          this.glyphRows.push(grow);
          return {
            rect: gRect,
            uvs: gUvs,
            ...(gColor ? { color: gColor } : {}),
            ...(gTexture !== null ? { textureRef: gTexture } : {}),
            ...(gStroke ? { textStroke: { width: gStroke.width, color: gStroke.color } } : {}),
          };
        });
        const glyphCount = this.glyphRows.length - glyphStart;
        const rrow = new Array(RUN_STRIDE_U32).fill(0);
        if (hasRect) {
          for (let i = 0; i < 4; i += 1) rrow[i] = f32Bits(runRectRaw[i]);
        }
        rrow[4] = glyphStart;
        rrow[5] = glyphCount;
        rrow[6] = (runColor ? 1 : 0) | (runTexture !== null ? 2 : 0) | (hasRect ? 4 : 0);
        for (let i = 0; i < 4; i += 1) rrow[7 + i] = f32Bits(runColor ? runColor[i] : 0);
        rrow[11] = f32Bits(runTexture ?? 0);
        rrow[12] = runIndex < runs.length - 1 ? (baseRunRow + runIndex + 1) >>> 0 : 0xffffffff;
        this.runRows.push(rrow);
        return {
          text: run.text ?? 'A',
          ...(hasRect ? { rect: runRectRaw } : {}),
          ...(runColor ? { color: runColor } : {}),
          ...(runTexture !== null ? { textureRef: runTexture } : {}),
          glyphs: jsGlyphs,
        };
      });
      jsRun = { runs: jsRuns };
    }
    const record = {
      parent,
      nodeId,
      kind: 1,
      styleRow,
      jsStyle,
      runRow,
      rect: rect ? rect.map(fround) : null,
      children: [],
      jsRun,
      textContent,
    };
    this.nodes.push(record);
    if (parent >= 0) this.nodes[parent].children.push(index);
    return index;
  }

  encode() {
    const nodeWords = new Uint32Array(this.nodes.length * NODE_STRIDE_U32);
    const children = [];
    for (let i = 0; i < this.nodes.length; i += 1) {
      const rec = this.nodes[i];
      const base = i * NODE_STRIDE_U32;
      const childStart = children.length;
      for (const child of rec.children) children.push(child);
      nodeWords[base + 0] = rec.parent < 0 ? 0xffffffff : rec.parent >>> 0;
      nodeWords[base + 1] = childStart >>> 0;
      nodeWords[base + 2] = rec.children.length >>> 0;
      nodeWords[base + 3] = rec.nodeId === undefined ? 0xffffffff : (rec.nodeId | 0) >>> 0;
      nodeWords[base + 4] = rec.styleRow >>> 0;
      nodeWords[base + 5] = rec.runRow >>> 0;
      nodeWords[base + 6] = rec.kind >>> 0;
      nodeWords[base + 7] = rec.rect ? 1 : 0;
      for (let k = 0; k < 4; k += 1) {
        nodeWords[base + 8 + k] = rec.rect ? f32Bits(rec.rect[k]) : 0;
      }
    }
    const styleWords = new Uint32Array(this.styleRows.length * STYLE_STRIDE_U32);
    for (let i = 0; i < this.styleRows.length; i += 1) {
      styleWords.set(this.styleRows[i], i * STYLE_STRIDE_U32);
    }
    const runWords = new Uint32Array(this.runRows.length * RUN_STRIDE_U32);
    for (let i = 0; i < this.runRows.length; i += 1) {
      runWords.set(this.runRows[i], i * RUN_STRIDE_U32);
    }
    const glyphWords = new Uint32Array(this.glyphRows.length * GLYPH_STRIDE_U32);
    for (let i = 0; i < this.glyphRows.length; i += 1) {
      glyphWords.set(this.glyphRows[i], i * GLYPH_STRIDE_U32);
    }
    const gradientWords = new Uint32Array(this.gradientRows.length * GRADIENT_STRIDE_U32);
    for (let i = 0; i < this.gradientRows.length; i += 1) {
      gradientWords.set(this.gradientRows[i], i * GRADIENT_STRIDE_U32);
    }
    const gradientStopWords = new Uint32Array(this.gradientStopRows.length * GRADIENT_STOP_STRIDE_U32);
    for (let i = 0; i < this.gradientStopRows.length; i += 1) {
      gradientStopWords.set(this.gradientStopRows[i], i * GRADIENT_STOP_STRIDE_U32);
    }
    return {
      nodes: nodeWords,
      children: Uint32Array.from(children),
      styles: styleWords,
      runs: runWords,
      glyphs: glyphWords,
      gradients: gradientWords,
      gradientStops: gradientStopWords,
    };
  }

  buildJsScene() {
    const styleMap = new Map();
    const layoutMap = new Map();
    const runsMap = new Map();
    const makeNode = (index) => {
      const rec = this.nodes[index];
      let object;
      if (rec.kind === 1) {
        object = {
          nodeType: 3,
          nodeId: rec.nodeId,
          tagName: '#TEXT',
          textContent: rec.textContent,
          childNodes: [],
        };
      } else {
        object = {
          nodeId: rec.nodeId,
          tagName: 'DIV',
          childNodes: rec.children.map(makeNode),
        };
      }
      styleMap.set(object, rec.jsStyle);
      layoutMap.set(object, rec.rect ? { x: rec.rect[0], y: rec.rect[1], width: rec.rect[2], height: rec.rect[3] } : null);
      if (rec.kind === 1 && rec.jsRun !== null) runsMap.set(object, rec.jsRun);
      return object;
    };
    const root = makeNode(0);
    const tables = this.encode();
    return {
      root,
      viewport: { ...this.viewport },
      styleOf: (node) => styleMap.get(node),
      layoutOf: (node) => layoutMap.get(node) ?? null,
      textRunsProvider: (node) => runsMap.get(node) ?? null,
      sideTables: { gradients: this.gradients },
      tables,
    };
  }
}

export async function loadKernel() {
  const bytes = readFileSync(WASM_PATH);
  const module = new WebAssembly.Module(bytes);
  const instance = new WebAssembly.Instance(module, {});
  return {
    bytes,
    module,
    imports: WebAssembly.Module.imports(module),
    exports: WebAssembly.Module.exports(module),
    wasm: instance.exports,
  };
}

function stageTables(kernel, tables) {
  const totalWords = tables.reduce((sum, words) => sum + words.length, 0);
  if (totalWords === 0) return tables.map(() => 0);
  const basePtr = kernel.wasm.air_render_input_ensure_capacity(totalWords * 4);
  if (!basePtr) throw new Error('air_render_input_ensure_capacity returned null');
  const view = new Uint32Array(kernel.wasm.memory.buffer, basePtr, totalWords);
  const pointers = [];
  let offsetWords = 0;
  for (const words of tables) {
    if (words.length > 0) {
      view.set(words, offsetWords);
      pointers.push(basePtr + offsetWords * 4);
    } else {
      pointers.push(0);
    }
    offsetWords += words.length;
  }
  return pointers;
}

export function runKernelTables(kernel, viewport, tables) {
  const e = kernel.wasm;
  const handle = e.air_render_session_new();
  if (!handle) throw new Error('session_new failed');
  const statuses = {};
  statuses.viewport = e.air_render_set_viewport(
    handle,
    viewport.width,
    viewport.height,
    viewport.dpr,
    viewport.scrollX,
    viewport.scrollY,
  );
  const [nodesPtr, childrenPtr] = stageTables(kernel, [tables.nodes, tables.children]);
  statuses.tree = e.air_render_set_tree(
    handle,
    nodesPtr,
    tables.nodes.length,
    childrenPtr,
    tables.children.length,
  );
  const [stylesPtr] = stageTables(kernel, [tables.styles]);
  statuses.styles = e.air_render_set_styles(handle, stylesPtr, tables.styles.length);
  const [runsPtr, glyphsPtr] = stageTables(kernel, [tables.runs, tables.glyphs]);
  statuses.text = e.air_render_set_text(
    handle,
    runsPtr,
    tables.runs.length,
    glyphsPtr,
    tables.glyphs.length,
  );
  const gradRows = tables.gradients ?? new Uint32Array(0);
  const gradStops = tables.gradientStops ?? new Uint32Array(0);
  const [gradientsPtr, gradientStopsPtr] = stageTables(kernel, [gradRows, gradStops]);
  statuses.gradients = e.air_render_set_gradients(
    handle,
    gradientsPtr,
    gradRows.length,
    gradientStopsPtr,
    gradStops.length,
  );
  statuses.build = e.air_render_build(handle);
  const itemCount = e.air_render_item_count(handle);
  const instanceCount = e.air_render_instance_count(handle);
  const batchCount = e.air_render_batch_count(handle);
  let items = new Float32Array(0);
  if (itemCount > 0) {
    const ptr = e.air_render_items_ptr(handle);
    items = new Float32Array(e.memory.buffer, ptr, itemCount * ITEM_STRIDE_FLOATS).slice();
  }
  let instances = new Float32Array(0);
  if (instanceCount > 0) {
    const ptr = e.air_render_instances_ptr(handle);
    instances = new Float32Array(e.memory.buffer, ptr, instanceCount * INSTANCE_STRIDE_FLOATS).slice();
  }
  let batches = new Uint32Array(0);
  if (batchCount > 0) {
    const ptr = e.air_render_batches_ptr(handle);
    batches = new Uint32Array(e.memory.buffer, ptr, batchCount * BATCH_STRIDE_U32).slice();
  }
  const gradTableLen = e.air_render_grad_table_len(handle);
  let gradTableData = new Float32Array(0);
  if (gradTableLen > 0) {
    const ptr = e.air_render_grad_table_ptr(handle);
    gradTableData = new Float32Array(e.memory.buffer, ptr, gradTableLen).slice();
  }
  const gradTable = {
    present: e.air_render_grad_table_present(handle) === 1,
    len: gradTableLen,
    width: e.air_render_grad_table_width(handle),
    stopCount: e.air_render_grad_table_stop_count(handle),
    usedTexels: e.air_render_grad_table_used_texels(handle),
    version: e.air_render_grad_table_version(handle),
    data: gradTableData,
  };
  let protocolError = '';
  const peLen = e.air_render_protocol_error_len(handle);
  if (peLen > 0) {
    const pePtr = e.air_render_protocol_error_ptr(handle);
    protocolError = new TextDecoder().decode(new Uint8Array(e.memory.buffer, pePtr, peLen).slice());
  }
  return {
    handle,
    statuses,
    protocolError,
    status: statuses.build,
    itemCount,
    instanceCount,
    batchCount,
    items,
    instances,
    batches,
    gradTable,
    planVersion: e.air_render_plan_version(handle),
    lastStatus: e.air_render_last_status(handle),
    unsupportedFeature: e.air_render_unsupported_feature(handle),
    unsupportedNode: e.air_render_unsupported_node(handle),
  };
}

export function runKernelScene(kernel, scene) {
  return runKernelTables(kernel, scene.viewport, scene.tables);
}

export { stageTables };

function sliceAt(row, offset, length) {
  return Array.from(row.subarray(offset, offset + length));
}

export function decodeItemRows(items) {
  const count = items.length / ITEM_STRIDE_FLOATS;
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const row = items.subarray(i * ITEM_STRIDE_FLOATS, (i + 1) * ITEM_STRIDE_FLOATS);
    out.push({
      kind: row[ITEM_OFF.KIND],
      role: row[ITEM_OFF.ROLE],
      nodeId: row[ITEM_OFF.NODE_ID],
      rect: sliceAt(row, ITEM_OFF.RECT, 4),
      radius: sliceAt(row, ITEM_OFF.RADIUS, 4),
      radiusY: row[ITEM_OFF.RADIUS_Y_PRESENT] ? sliceAt(row, ITEM_OFF.RADIUS_Y, 4) : null,
      color: sliceAt(row, ITEM_OFF.COLOR, 4),
      borderColor: sliceAt(row, ITEM_OFF.BORDER_COLOR, 4),
      borderWidth: row[ITEM_OFF.BORDER_WIDTH],
      clipRect: row[ITEM_OFF.CLIP_PRESENT] ? sliceAt(row, ITEM_OFF.CLIP_RECT, 4) : null,
      textureRef: row[ITEM_OFF.TEXTURE_REF_PRESENT] ? row[ITEM_OFF.TEXTURE_REF] : null,
      texOrAtlasPage: row[ITEM_OFF.TEX_PAGE],
      glyphUvs: row[ITEM_OFF.GLYPH_UVS_PRESENT] ? sliceAt(row, ITEM_OFF.GLYPH_UVS, 4) : null,
      uvRect: row[ITEM_OFF.UV_RECT_PRESENT] ? sliceAt(row, ITEM_OFF.UV_RECT, 4) : null,
      auxHandle: row[ITEM_OFF.AUX_HANDLE],
      flags: row[ITEM_OFF.FLAGS],
      opacity: row[ITEM_OFF.OPACITY],
      extra: sliceAt(row, ITEM_OFF.EXTRA, 4),
      borderWidths: row[ITEM_OFF.BORDER_WIDTHS_PRESENT] ? sliceAt(row, ITEM_OFF.BORDER_WIDTHS, 4) : null,
      aExtra: row[ITEM_OFF.A_EXTRA_PRESENT] ? sliceAt(row, ITEM_OFF.A_EXTRA, 4) : null,
      borderStyle: row[ITEM_OFF.BORDER_STYLE_PRESENT] ? row[ITEM_OFF.BORDER_STYLE] : null,
      textStroke: row[ITEM_OFF.TEXT_STROKE_PRESENT]
        ? { width: row[ITEM_OFF.TEXT_STROKE_WIDTH], color: sliceAt(row, ITEM_OFF.TEXT_STROKE_COLOR, 4) }
        : null,
    });
  }
  return out;
}

export function decodeBatchRows(batches) {
  const count = batches.length / BATCH_STRIDE_U32;
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const base = i * BATCH_STRIDE_U32;
    out.push({
      firstInstance: batches[base + BATCH_OFF.FIRST_INSTANCE],
      instanceCount: batches[base + BATCH_OFF.INSTANCE_COUNT],
      kind: batches[base + BATCH_OFF.KIND] | 0,
      texturePage: batches[base + BATCH_OFF.TEXTURE_PAGE] | 0,
      hasGradient: batches[base + BATCH_OFF.HAS_GRADIENT] === 1,
      hasClipPath: batches[base + BATCH_OFF.HAS_CLIP_PATH] === 1,
      byteOffset: batches[base + BATCH_OFF.BYTE_OFFSET],
      byteLength: batches[base + BATCH_OFF.BYTE_LENGTH],
    });
  }
  return out;
}

const ROLE_BY_NAME = Object.freeze({ background: 1, border: 2, glyph: 3, gradient: 4 });

function roundDeep(value) {
  if (Array.isArray(value)) return value.map(roundDeep);
  if (typeof value === 'number') return Math.fround(value);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = roundDeep(value[key]);
    return out;
  }
  return value;
}

/**
 * Project one JS plan item (from `buildRenderPlan`) onto the fields the Rust
 * item table carries, rounding numbers to f32 (the item row stores f32).
 */
export function projectJsItem(item) {
  return roundDeep({
    kind: item.kind,
    role: ROLE_BY_NAME[item.role] ?? 0,
    nodeId: item.nodeId,
    rect: item.rect,
    radius: item.radius,
    radiusY: item.radiusY ?? null,
    color: item.color,
    borderColor: item.borderColor,
    borderWidth: item.borderWidth,
    clipRect: item.clipRect ?? null,
    textureRef: item.textureRef ?? null,
    texOrAtlasPage: item.texOrAtlasPage,
    glyphUvs: item.glyphUvs ?? null,
    uvRect: item.uvRect ?? null,
    auxHandle: item.auxHandle,
    flags: item.flags,
    opacity: item.opacity,
    extra: item.extra,
    borderWidths: item.borderWidths ?? null,
    aExtra: item.aExtra ?? null,
    borderStyle: item.borderStyle ?? null,
    textStroke: item.textStroke ? { width: item.textStroke.width, color: item.textStroke.color } : null,
  });
}

export function projectJsBatch(batch) {
  return {
    firstInstance: batch.firstInstance,
    instanceCount: batch.count,
    kind: batch.kind | 0,
    texturePage: batch.texturePage | 0,
    hasGradient: batch.hasGradient === true,
    hasClipPath: batch.hasClipPath === true,
    byteOffset: batch.byteOffset,
    byteLength: batch.byteLength,
  };
}

export { bitsToF32 };
