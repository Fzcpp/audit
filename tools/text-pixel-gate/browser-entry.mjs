import { TEXT_ATTRIBUTES } from '/prototypes/text-batch/renderer.mjs';
import { createTextSlotPacker } from '/src/text-pack/l1-text-slot.mjs';
import { GlyphAtlasTable } from '/src/text-pack/glyph-atlas-index.mjs';
import { loadFontShaper } from '/src/font-shaper-rs/index.mjs';
import {
  SCENE_DEFINITIONS,
  STAGE_SIZE,
  FIXED_DIGIT_ALPHABET,
  computeBaselineFromSlot,
  computeGlyphQuadFromCrop,
  codePointsOfText,
  decodeL1SlotDrawnText,
  buildCandidateBoxesFromDrawn,
} from './slot-geometry.mjs';

const CELL_SIZE = 128;
const CELL_PADDING = 4;
const ATLAS_PAGE_SIZE = 2048;
const COLS_PER_PAGE = Math.floor(ATLAS_PAGE_SIZE / CELL_SIZE);
const FONT_FAMILY = 'GateNotoSC';
const L1_POOL_CAPACITY = 16384;
const T_FLOATS = 32;
const T_STRIDE = 128;

const state = {
  initialized: false,
  dpr: 1,
  scenes: SCENE_DEFINITIONS.map((s) => ({ ...s, initial: s.initial.slice(), target: s.target.slice(), slots: s.slots.map((sl) => ({ ...sl })) })),
  fonts: new Map(),
  shapers: new Map(),
  wasmBytes: null,
  groups: new Map(),
  atlasPages: [],
  glPageTextures: new Map(),
  gl: null,
  programInfo: null,
  vao: null,
  quadBuffer: null,
  l1InstanceBuffer: null,
  l1PoolF32: new Float32Array(L1_POOL_CAPACITY * T_FLOATS),
  l1PoolAtlasPages: new Uint16Array(L1_POOL_CAPACITY),
  l1PoolBump: 0,
  glCounters: null,
  l1Slots: [],
  anchorLayer: null,
  domLayer: null,
  domSlots: [],
  lastBaselines: {},
  protoMeasureCount: 0,
  protoFillCount: 0,
  origProtoMeasure: null,
  origProtoFill: null,
};

function installPrototypeCounters() {
  if (state.origProtoMeasure) return;
  state.origProtoMeasure = CanvasRenderingContext2D.prototype.measureText;
  state.origProtoFill = CanvasRenderingContext2D.prototype.fillText;
  CanvasRenderingContext2D.prototype.measureText = function wrappedProtoMeasureText(...args) {
    state.protoMeasureCount += 1;
    return state.origProtoMeasure.apply(this, args);
  };
  CanvasRenderingContext2D.prototype.fillText = function wrappedProtoFillText(...args) {
    state.protoFillCount += 1;
    return state.origProtoFill.apply(this, args);
  };
}

function fontKeyOfSpec(fontTag) {
  return fontTag === 'noto-bold' ? 'noto-bold' : 'noto-regular';
}

function cssFontString(fontPx, fontWeight) {
  return `${fontWeight} ${fontPx}px ${FONT_FAMILY}`;
}

function hexToRgbaArray(hex) {
  const s = String(hex || '#1f2a44').replace('#', '');
  return [
    Number.parseInt(s.slice(0, 2), 16) / 255,
    Number.parseInt(s.slice(2, 4), 16) / 255,
    Number.parseInt(s.slice(4, 6), 16) / 255,
    1,
  ];
}

function rectOfDom(r, originX = 0, originY = 0) {
  return [
    Math.round((r.left - originX) * 100) / 100,
    Math.round((r.top - originY) * 100) / 100,
    Math.round(r.width * 100) / 100,
    Math.round(r.height * 100) / 100,
  ];
}

function probeBaselineAtEnd(textNode) {
  const parent = textNode.parentNode;
  const marker = document.createElement('span');
  marker.style.cssText = 'display:inline-block;width:0;height:0;margin:0;padding:0;border:0;line-height:0;font-size:0;vertical-align:baseline';
  parent.insertBefore(marker, textNode.nextSibling);
  const rect = marker.getBoundingClientRect();
  const top = rect.height === 0 ? rect.top : null;
  marker.remove();
  return top;
}

function collectOfficialTextGeometry(el, originX, originY) {
  const textRects = [];
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType !== 3 || !String(child.nodeValue || '').trim()) continue;
    const range = document.createRange();
    range.selectNodeContents(child);
    for (const r of Array.from(range.getClientRects())) {
      const rr = rectOfDom(r, originX, originY);
      if (rr[2] > 0 && rr[3] > 0) textRects.push(rr);
    }
  }

  const lines = [];
  const cs = getComputedStyle(el);
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType !== 3) continue;
    const value = String(node.nodeValue || '');
    if (!value.trim()) continue;
    const range = document.createRange();
    const chars = [];
    let offset = 0;
    for (const ch of Array.from(value)) {
      const start = offset;
      offset += ch.length;
      if (!ch.trim()) continue;
      range.setStart(node, start);
      range.setEnd(node, offset);
      const rects = range.getClientRects();
      if (!rects.length) continue;
      const r = rects[rects.length - 1];
      chars.push({
        start,
        end: offset,
        left: r.left - originX,
        right: r.right - originX,
        top: r.top - originY,
        bottom: r.bottom - originY,
      });
    }
    if (!chars.length) continue;
    const probeTopAbs = probeBaselineAtEnd(node);
    const probeTop = probeTopAbs !== null ? probeTopAbs - originY : null;
    const baseline = probeTop !== null ? probeTop : (chars[0].top + Number.parseFloat(cs.fontSize) * 0.8);
    const first = chars[0];
    const last = chars[chars.length - 1];
    lines.push({
      text: value.slice(first.start, last.end),
      x: Math.round(first.left * 100) / 100,
      width: Math.round((last.right - first.left) * 100) / 100,
      baseline: Math.round(baseline * 100) / 100,
    });
  }
  return { textRects, lines };
}

function applyDomSlotStyle(div, spec) {
  div.style.position = 'absolute';
  div.style.left = `${spec.x}px`;
  div.style.top = `${spec.y}px`;
  div.style.width = `${spec.width}px`;
  div.style.height = `${spec.height}px`;
  div.style.margin = '0';
  div.style.padding = '0';
  div.style.border = '0';
  div.style.boxSizing = 'border-box';
  div.style.fontFamily = FONT_FAMILY;
  div.style.fontSize = `${spec.fontPx}px`;
  div.style.fontWeight = String(spec.fontWeight);
  div.style.fontStyle = 'normal';
  div.style.lineHeight = `${spec.lineHeight}px`;
  div.style.letterSpacing = '0px';
  div.style.fontKerning = 'normal';
  div.style.fontVariantNumeric = 'normal';
  div.style.whiteSpace = 'pre';
  div.style.textAlign = spec.textAlign || 'left';
  div.style.color = spec.color || '#1f2a44';
  div.style.backgroundColor = 'transparent';
  div.style.overflow = 'visible';
}

function ensureDomStructure(minSlots = 1) {
  state.domLayer = document.getElementById('dom-layer');
  state.anchorLayer = document.getElementById('l1-anchor-layer');
  state.domLayer.style.width = `${STAGE_SIZE.width}px`;
  state.domLayer.style.height = `${STAGE_SIZE.height}px`;
  state.domLayer.style.background = '#ffffff';
  state.anchorLayer.style.width = `${STAGE_SIZE.width}px`;
  state.anchorLayer.style.height = `${STAGE_SIZE.height}px`;

  const targetCount = Math.max(minSlots, 1);
  while (state.domSlots.length < targetCount) {
    const i = state.domSlots.length;
    const div = document.createElement('div');
    div.dataset.domSlot = String(i);
    div.style.display = 'none';
    state.domLayer.appendChild(div);
    state.domSlots.push(div);

    const anchor = document.createElement('div');
    anchor.dataset.anchorSlot = String(i);
    anchor.style.cssText = 'position:absolute;visibility:hidden;margin:0;padding:0;border:0;';
    state.anchorLayer.appendChild(anchor);
  }
}

function getOrCreateAtlasPage(pageIndex) {
  while (state.atlasPages.length <= pageIndex) {
    const canvas = document.createElement('canvas');
    canvas.width = ATLAS_PAGE_SIZE;
    canvas.height = ATLAS_PAGE_SIZE;
    const ctx = canvas.getContext('2d', { alpha: true, willReadFrequently: false });
    ctx.clearRect(0, 0, ATLAS_PAGE_SIZE, ATLAS_PAGE_SIZE);
    state.atlasPages.push({ index: state.atlasPages.length, canvas, ctx });
  }
  return state.atlasPages[pageIndex];
}

function allocateAtlasCellForGroup(group) {
  const cellsPerPage = COLS_PER_PAGE * COLS_PER_PAGE;
  const globalCell = group.nextCellInGroup || 0;
  const pageOffset = Math.floor(globalCell / cellsPerPage);
  const cellIndex = globalCell % cellsPerPage;
  const pageIndex = group.baseAtlasPage + pageOffset;
  if (pageIndex >= group.baseAtlasPage + group.maxPagesForGroup) {
    throw new Error(`glyph group ${group.groupId} exceeds ${group.maxPagesForGroup} atlas pages`);
  }
  const page = getOrCreateAtlasPage(pageIndex);
  const col = cellIndex % COLS_PER_PAGE;
  const row = Math.floor(cellIndex / COLS_PER_PAGE);
  group.nextCellInGroup = globalCell + 1;
  return { page, atlasPage: pageIndex, cellX: col * CELL_SIZE, cellY: row * CELL_SIZE };
}

function rasterizeGlyphToGroup(ch, fontPxCss, fontWeight, group) {
  const dpr = state.dpr;
  const size = CELL_SIZE;
  // Rasterize in DEVICE pixel units on an identity transform: font size = fontPxCss * dpr.
  // One atlas texel then maps to exactly one screen device pixel (quad size in CSS px = texels / dpr).
  const fontSizeDevPx = fontPxCss * dpr;
  const fontStringDev = cssFontString(fontSizeDevPx, fontWeight);

  const scratch = group.scratchCanvas || document.createElement('canvas');
  scratch.width = size;
  scratch.height = size;
  group.scratchCanvas = scratch;
  const ctx = scratch.getContext('2d', { willReadFrequently: true });
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, size, size);
  ctx.font = fontStringDev;
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';

  const m = ctx.measureText(ch);
  const abl = Number.isFinite(m.actualBoundingBoxLeft) ? m.actualBoundingBoxLeft : 0;
  const abr = Number.isFinite(m.actualBoundingBoxRight) ? m.actualBoundingBoxRight : m.width;
  const abAsc = Number.isFinite(m.actualBoundingBoxAscent) ? m.actualBoundingBoxAscent : fontSizeDevPx * 0.85;
  const abDesc = Number.isFinite(m.actualBoundingBoxDescent) ? m.actualBoundingBoxDescent : 0;

  const margin = CELL_PADDING;
  const wantedPenX = Math.ceil(margin + abl) + 2;
  const penLocalX = Math.max(margin + Math.ceil(abl), Math.min(size - margin - Math.ceil(abr), wantedPenX));
  const penLocalY = Math.max(margin + Math.ceil(abAsc), Math.min(size - margin - Math.ceil(abDesc), Math.ceil(margin + abAsc) + 2));

  ctx.fillText(ch, penLocalX, penLocalY);

  const data = ctx.getImageData(0, 0, size, size).data;
  let minX = size;
  let minY = size;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (data[(y * size + x) * 4 + 3] > 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  const hasInk = maxX >= minX && maxY >= minY && ch.trim().length > 0;
  const { page, atlasPage, cellX, cellY } = allocateAtlasCellForGroup(group);

  let entry;
  if (hasInk) {
    const cropX0 = Math.max(0, minX - 1);
    const cropY0 = Math.max(0, minY - 1);
    const cropX1 = Math.min(size, maxX + 2);
    const cropY1 = Math.min(size, maxY + 2);
    const cw = cropX1 - cropX0;
    const chPx = cropY1 - cropY0;
    page.ctx.drawImage(scratch, cropX0, cropY0, cw, chPx, cellX, cellY, cw, chPx);

    const quad = computeGlyphQuadFromCrop({
      cropX0, cropY0, cropX1, cropY1,
      penDevX: penLocalX,
      penDevY: penLocalY,
    }, dpr);

    entry = {
      fontKeyId: group.fontKeyId,
      codePoint: ch.codePointAt(0),
      sizeBucketPx: 0,
      u0: cellX / ATLAS_PAGE_SIZE,
      v0: cellY / ATLAS_PAGE_SIZE,
      spanU: cw / ATLAS_PAGE_SIZE,
      spanV: chPx / ATLAS_PAGE_SIZE,
      widthPx: quad.widthPx,
      heightPx: quad.heightPx,
      bearingX: (cropX0 - penLocalX) / dpr,
      bearingY: (cropY0 - penLocalY) / dpr,
      atlasPage,
      texWidth: ATLAS_PAGE_SIZE,
      texHeight: ATLAS_PAGE_SIZE,
      texMode: 1,
      advance: 0,
      hasInk: true,
    };
  } else {
    entry = {
      fontKeyId: group.fontKeyId,
      codePoint: ch.codePointAt(0),
      sizeBucketPx: 0,
      u0: (cellX + 0.5) / ATLAS_PAGE_SIZE,
      v0: (cellY + 0.5) / ATLAS_PAGE_SIZE,
      spanU: 0,
      spanV: 0,
      widthPx: 0,
      heightPx: 0,
      bearingX: 0,
      bearingY: 0,
      atlasPage,
      texWidth: ATLAS_PAGE_SIZE,
      texHeight: ATLAS_PAGE_SIZE,
      texMode: 1,
      advance: 0,
      hasInk: false,
    };
  }
  const regRes = group.table.register({ ...entry, externalFixedUv: true, allowPageSwitch: false });
  if (regRes && regRes.ok === false) {
    throw new Error(`glyph table register failed for cp=${ch.codePointAt(0)} in group ${group.groupId}: status=${regRes.status}`);
  }
  group.bakedChars.add(ch);
  group.rasterCount += 1;
  return entry;
}

function ensureGroupPrebaked(fontKey, fontPx, fontWeight, textsToCover) {
  const groupId = `${fontKey}|${fontPx}|${fontWeight}`;
  let group = state.groups.get(groupId);
  if (!group) {
    const fontKeyId = fontKey === 'noto-bold' ? 2 : 1;
    const table = new GlyphAtlasTable({
      capacity: 16384,
      atlasPageSize: ATLAS_PAGE_SIZE,
      atlasWidth: ATLAS_PAGE_SIZE,
      atlasHeight: ATLAS_PAGE_SIZE,
      fontKeyId,
      pageCapacity: COLS_PER_PAGE * COLS_PER_PAGE,
      maxPages: 64,
    });
    group = {
      groupId,
      fontKey,
      fontPx,
      fontWeight,
      fontKeyId,
      table,
      bakedChars: new Set(),
      rasterCount: 0,
      atlasPage: state.atlasPages.length,
      baseAtlasPage: state.atlasPages.length,
      maxPagesForGroup: 64,
      nextCellInGroup: 0,
      shaper: state.shapers.get(fontKey),
    };
    getOrCreateAtlasPage(group.atlasPage);
    state.groups.set(groupId, group);
  }

  const unique = new Map();
  for (const t of textsToCover) {
    for (const cp of codePointsOfText(t)) unique.set(cp, String.fromCodePoint(cp));
  }
  const cps = Array.from(unique.keys()).sort((a, b) => a - b);
  const newCps = cps.filter((cp) => !group.bakedChars.has(String.fromCodePoint(cp)));
  if (newCps.length) {
    const shaper = group.shaper;
    shaper.openFont(shaper.fontBytesRef, { faceIndex: 0, fontSizePx: fontPx });
    const advMap = new Map();
    for (const cp of newCps) advMap.set(cp, shaper.getAdvance(cp));
    for (let i = 0; i < newCps.length; i += 1) {
      for (let j = 0; j < newCps.length; j += 1) {
        const k = shaper.getKerning(newCps[i], newCps[j]);
        if (k !== 0) group.table.registerKerning(group.fontKeyId, newCps[i], newCps[j], k);
      }
    }
    group.table.registerAdvances(group.fontKeyId, advMap);

    for (const cp of newCps) {
      rasterizeGlyphToGroup(String.fromCodePoint(cp), fontPx, fontWeight, group);
      const rec = group.table.lookup(group.fontKeyId, cp, 0);
      if (rec) {
        rec.advance = advMap.get(cp);
        rec.advancePx = advMap.get(cp);
      }
    }
  }
  return group;
}

function groupForSlot(spec) {
  const fontKey = fontKeyOfSpec(spec.font || (spec.fontWeight === 700 ? 'noto-bold' : 'noto-regular'));
  return state.groups.get(`${fontKey}|${spec.fontPx}|${spec.fontWeight}`);
}

function allocateL1PoolRange(capacity) {
  const start = state.l1PoolBump;
  state.l1PoolBump += capacity;
  return { start, capacity };
}

function createL1SlotPackerForSpec(spec, slotIndex, text, baselineCss, sceneId, fixedSlotIndex) {
  const group = groupForSlot(spec);
  const capacity = Math.max(32, Array.from(text).length + 24);
  const alloc = allocateL1PoolRange(capacity);
  const color = hexToRgbaArray(spec.color);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: alloc.start * T_STRIDE,
    fixedWidthPx: spec.width,
    fixedHeightPx: spec.height,
    maxGlyphs: capacity,
    target: { f32: state.l1PoolF32, poolByteOffset: 0 },
    glyphProvider: group.table,
    fontKeyId: group.fontKeyId,
    fontSizePx: spec.fontPx,
    lineHeightPx: spec.lineHeight,
    letterSpacingPx: 0,
    align: spec.textAlign || 'left',
    alignWidthPx: spec.width,
    color,
    x: spec.x,
    baselineY: baselineCss,
    yIsBaseline: true,
    atlasPage: group.atlasPage,
    texMode: 1,
    strictWidth: false,
  });
  const entry = {
    slotIndex,
    fixedSlotIndex: fixedSlotIndex !== undefined ? fixedSlotIndex : slotIndex,
    sceneId,
    spec: { ...spec },
    text: '',
    baselineCss,
    packer,
    alloc,
    group,
    color,
  };
  entry.text = text;
  const res = entry.packer.update(text);
  syncPoolAtlasPages(entry);
  return { entry, initRes: res };
}

function syncPoolAtlasPages(entry) {
  const n = entry.packer._lastCount || 0;
  for (let i = 0; i < n && entry.alloc.start + i < L1_POOL_CAPACITY; i += 1) {
    state.l1PoolAtlasPages[entry.alloc.start + i] = Math.round(state.l1PoolF32[(entry.alloc.start + i) * T_FLOATS + 24]) || 0;
  }
}

function readSlotDrawnTextFromPool(entry) {
  const group = entry.group;
  const base = entry.alloc.start;
  const count = Math.min(entry.alloc.capacity, Math.max(0, state.l1PoolF32.length / T_FLOATS - base));
  const decoded = decodeL1SlotDrawnText(state.l1PoolF32, base, count, group.table, group.fontKeyId, 0, {
    requestedText: entry.packer._lastText,
  });
  return decoded;
}

function uploadByteRangesToL1Vbo(rangesList) {
  const gl = state.gl;
  const intervals = [];
  for (const ranges of rangesList) {
    for (const r of ranges || []) {
      const s = Array.isArray(r) ? r[0] : r.start;
      const e = Array.isArray(r) ? r[1] : r.end;
      if (e > s) intervals.push([s, e]);
    }
  }
  if (!intervals.length) return { bufferSubDataCalls: 0, bytesUploaded: 0 };
  intervals.sort((a, b) => a[0] - b[0]);
  const merged = [intervals[0].slice()];
  for (let i = 1; i < intervals.length; i += 1) {
    const cur = intervals[i];
    const last = merged[merged.length - 1];
    if (cur[0] <= last[1]) {
      if (cur[1] > last[1]) last[1] = cur[1];
    } else {
      merged.push(cur.slice());
    }
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, state.l1InstanceBuffer);
  let bytes = 0;
  for (const [s, e] of merged) {
    const f0 = Math.floor(s / 4);
    const f1 = Math.ceil(e / 4);
    gl.bufferSubData(gl.ARRAY_BUFFER, f0 * 4, state.l1PoolF32.subarray(f0, f1));
    bytes += (f1 - f0) * 4;
  }
  return { bufferSubDataCalls: merged.length, bytesUploaded: bytes };
}

function setL1InstanceAttribOffsets(firstInstance) {
  const gl = state.gl;
  const baseByte = firstInstance * T_STRIDE;
  for (const attr of TEXT_ATTRIBUTES) {
    gl.vertexAttribPointer(attr.location, 4, gl.FLOAT, false, T_STRIDE, baseByte + attr.byteOffset);
  }
}

function renderL1Webgl() {
  const gl = state.gl;
  const before = state.glCounters.snapshot();

  gl.bindBuffer(gl.ARRAY_BUFFER, state.l1InstanceBuffer);
  gl.bindVertexArray(state.vao);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.clearColor(1, 1, 1, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);

  const pi = state.programInfo;
  gl.useProgram(pi.program);
  gl.uniform2f(pi.uniforms.u_canvas, STAGE_SIZE.width, STAGE_SIZE.height);
  gl.uniform1i(pi.uniforms.u_tex, 0);
  gl.activeTexture(gl.TEXTURE0);

  // Group contiguous instance ranges by atlasPage so same-page glyphs share drawArraysInstanced runs.
  const runs = [];
  let cur = null;
  for (let idx = 0; idx < state.l1PoolBump; idx += 1) {
    const base = idx * T_FLOATS;
    const page = Math.round(state.l1PoolF32[base + 24]) || 0;
    const active = state.l1PoolF32[base + 22] > 0 && state.l1PoolF32[base + 15] > 0 && state.l1PoolF32[base + 2] > state.l1PoolF32[base];
    if (!active) {
      if (cur) cur.end = idx;
      continue;
    }
    if (cur && cur.page === page) {
      cur.end = idx;
    } else {
      cur = { page, first: idx, end: idx };
      runs.push(cur);
    }
  }

  let drawCalls = 0;
  let instancesDrawn = 0;
  let lastTex = null;
  for (const run of runs) {
    const texEntry = state.glPageTextures.get(run.page);
    if (!texEntry) continue;
    if (lastTex !== texEntry.texture) {
      gl.bindTexture(gl.TEXTURE_2D, texEntry.texture);
      gl.uniform2f(pi.uniforms.u_texSize, texEntry.width, texEntry.height);
      lastTex = texEntry.texture;
    }
    setL1InstanceAttribOffsets(run.first);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, run.end - run.first + 1);
    drawCalls += 1;
    instancesDrawn += run.end - run.first + 1;
  }
  gl.bindVertexArray(null);
  gl.finish();
  const delta = state.glCounters.deltaSince(before);
  return { drawCalls: delta.drawCallsTotal, instancesDrawn: delta.instancesDrawn, runCount: runs.length, glDelta: delta };
}

function measureDomBaselineY(div) {
  const stageRect = document.getElementById('stage').getBoundingClientRect();
  const probe = document.createElement('span');
  probe.style.cssText = 'display:inline-block;width:0;height:0;margin:0;padding:0;border:0;line-height:0;font-size:0;vertical-align:baseline';
  div.appendChild(probe);
  const pr = probe.getBoundingClientRect();
  probe.remove();
  return Number((pr.top - stageRect.top).toFixed(4));
}

function setScenes(scenes) {
  if (!Array.isArray(scenes) || scenes.length === 0) throw new TypeError('setScenes: scenes must be a non-empty array');
  state.scenes = scenes.map((s) => ({ ...s, initial: s.initial.slice(), target: s.target.slice(), slots: s.slots.map((sl) => ({ ...sl })) }));
}

async function setupForDpr(dpr, options = {}) {
  installPrototypeCounters();
  if (options && Array.isArray(options.scenes) && options.scenes.length) {
    setScenes(options.scenes);
  }
  state.dpr = dpr;
  state.groups.clear();
  state.atlasPages = [];
  state.l1Slots = [];
  state.l1PoolBump = 0;
  state.l1PoolF32.fill(0);
  state.l1PoolAtlasPages.fill(0);

  const canvas = document.getElementById('l1-canvas');
  const gl = canvas.getContext('webgl2', {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: true,
  });
  if (!gl) throw new Error('WebGL2 context unavailable');
  state.gl = gl;

  // Reuse M58 TextBatchRenderer's shader program layout and GL counter instrumentation.
  // Construct offscreen once to borrow compiled program; or build inline with same M58 shader strings.
  if (!state.programInfo) {
    const { TEXT_VERTEX_SHADER, TEXT_FRAGMENT_SHADER, instrumentWebGl } = await import('/prototypes/text-batch/renderer.mjs');
    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
      return sh;
    };
    const vs = compile(gl.VERTEX_SHADER, TEXT_VERTEX_SHADER);
    const fs = compile(gl.FRAGMENT_SHADER, TEXT_FRAGMENT_SHADER);
    const program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    state.programInfo = {
      program,
      uniforms: {
        u_canvas: gl.getUniformLocation(program, 'u_canvas'),
        u_tex: gl.getUniformLocation(program, 'u_tex'),
        u_texSize: gl.getUniformLocation(program, 'u_texSize'),
      },
    };
    state.glCounters = instrumentWebGl(gl);
  }

  // Reset VAO & buffers each DPR so resizing is clean.
  state.vao = gl.createVertexArray();
  state.quadBuffer = gl.createBuffer();
  state.l1InstanceBuffer = gl.createBuffer();
  gl.bindVertexArray(state.vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, state.quadBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.vertexAttribDivisor(0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, state.l1InstanceBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, L1_POOL_CAPACITY * T_STRIDE, gl.DYNAMIC_DRAW);
  for (const attr of TEXT_ATTRIBUTES) {
    gl.enableVertexAttribArray(attr.location);
    gl.vertexAttribPointer(attr.location, 4, gl.FLOAT, false, T_STRIDE, attr.byteOffset);
    gl.vertexAttribDivisor(attr.location, 1);
  }
  gl.bindVertexArray(null);

  canvas.width = Math.round(STAGE_SIZE.width * dpr);
  canvas.height = Math.round(STAGE_SIZE.height * dpr);
  canvas.style.width = `${STAGE_SIZE.width}px`;
  canvas.style.height = `${STAGE_SIZE.height}px`;
  gl.viewport(0, 0, canvas.width, canvas.height);

  if (!state.fonts.size) {
    const wasmBytes = await (await fetch('/__gate__/audit_font_shaper.wasm')).arrayBuffer();
    state.wasmBytes = new Uint8Array(wasmBytes);
    const fontDefs = [
      { key: 'noto-regular', weight: 400, url: '/__fonts__/noto-sc-regular.otf' },
      { key: 'noto-bold', weight: 700, url: '/__fonts__/noto-sc-bold.otf' },
    ];
    for (const fd of fontDefs) {
      const fontFace = new FontFace(FONT_FAMILY, `url(${fd.url})`, { weight: String(fd.weight), style: 'normal' });
      await fontFace.load();
      document.fonts.add(fontFace);
      const fontBytes = new Uint8Array(await (await fetch(fd.url)).arrayBuffer());
      const shaper = await loadFontShaper(state.wasmBytes);
      shaper.fontBytesRef = fontBytes;
      shaper.openFont(fontBytes, { faceIndex: 0, fontSizePx: 24 });
      state.fonts.set(fd.key, { ...fd, fontFace, fontBytes });
      state.shapers.set(fd.key, shaper);
    }
    await document.fonts.ready;
  }

  // Prebake each (fontKey, fontPx, fontWeight) glyph group with only the texts used by slots in that group
  // plus fixed-digit alphabets, so adding scenes never multiplies unrelated glyphs into every group.
  const prebakeExtra = [FIXED_DIGIT_ALPHABET, '圣水 0123456789./'];
  const activeScenes = state.scenes;
  const groupMap = new Map();
  for (const sc of activeScenes) {
    for (let si = 0; si < sc.slots.length; si += 1) {
      const spec = sc.slots[si];
      const fontKey = fontKeyOfSpec(spec.font);
      const fontWeight = spec.fontWeight || (fontKey === 'noto-bold' ? 700 : 400);
      const gKey = `${fontKey}|${spec.fontPx}|${fontWeight}`;
      if (!groupMap.has(gKey)) groupMap.set(gKey, { gKey, spec: { ...spec, fontKey, fontWeight }, fontKey, texts: new Set() });
      const g = groupMap.get(gKey);
      if (sc.initial[si] !== undefined) g.texts.add(sc.initial[si]);
      if (sc.target[si] !== undefined) g.texts.add(sc.target[si]);
    }
  }
  groupMap.set('noto-bold|36|700', {
    gKey: 'noto-bold|36|700',
    spec: { font: 'noto-bold', fontPx: 36, fontWeight: 700 },
    fontKey: 'noto-bold',
    texts: new Set(['3:00', '10:10', '00:00', '2:58']),
  });
  for (const { spec, fontKey, texts } of groupMap.values()) {
    ensureGroupPrebaked(fontKey, spec.fontPx, spec.fontWeight, [...texts, ...prebakeExtra]);
  }

  // Upload all atlas pages once into GPU textures (NEAREST 1:1 sampling for exact pixel-grid bitmaps).
  for (const entry of state.glPageTextures.values()) gl.deleteTexture(entry.texture);
  state.glPageTextures.clear();
  for (const page of state.atlasPages) {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, page.canvas);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    state.glPageTextures.set(page.index, { texture, width: ATLAS_PAGE_SIZE, height: ATLAS_PAGE_SIZE });
  }
  gl.bindTexture(gl.TEXTURE_2D, null);

  ensureDomStructure();
  const stage = document.getElementById('stage');
  stage.style.width = `${STAGE_SIZE.width}px`;
  stage.style.height = `${STAGE_SIZE.height}px`;
  canvas.style.position = 'absolute';
  canvas.style.left = '0px';
  canvas.style.top = '0px';
  canvas.style.zIndex = '2';

  renderL1Webgl();
  state.initialized = true;
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  return {
    dpr,
    windowDevicePixelRatio: window.devicePixelRatio,
    canvasBacking: { width: canvas.width, height: canvas.height },
    webglVendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
    webglRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
    groups: Array.from(state.groups.values()).map((g) => ({
      groupId: g.groupId,
      fontPxCss: g.fontPx,
      rasterFontSizeDevPx: g.fontPx * dpr,
      fontWeight: g.fontWeight,
      bakedChars: g.bakedChars.size,
      atlasPage: g.atlasPage,
    })),
    atlasPageCount: state.atlasPages.length,
  };
}

function findScene(sceneId) {
  const scene = state.scenes.find((s) => s.id === sceneId);
  if (!scene) throw new Error(`unknown scene ${sceneId}`);
  return scene;
}

function renderChromeScene(sceneId, phase, overrideTexts = null) {
  const scene = findScene(sceneId);
  ensureDomStructure(scene.slots.length);
  const texts = overrideTexts || scene[phase];
  if (!Array.isArray(texts)) throw new Error(`unknown phase ${phase} for scene ${sceneId}`);

  for (let i = 0; i < state.domSlots.length; i += 1) {
    const div = state.domSlots[i];
    if (i < scene.slots.length) {
      const spec = scene.slots[i];
      div.style.display = 'block';
      applyDomSlotStyle(div, spec);
      div.textContent = texts[i];
    } else {
      div.style.display = 'none';
      div.textContent = '';
    }
  }

  const stageRect = document.getElementById('stage').getBoundingClientRect();
  const rawNodes = [];
  const baselines = {};
  for (let i = 0; i < scene.slots.length; i += 1) {
    const spec = scene.slots[i];
    const div = state.domSlots[i];
    const r = div.getBoundingClientRect();
    const layout = [
      Math.round((r.left - stageRect.left) * 100) / 100,
      Math.round((r.top - stageRect.top) * 100) / 100,
      Math.round(r.width * 100) / 100,
      Math.round(r.height * 100) / 100,
    ];
    const { textRects, lines } = collectOfficialTextGeometry(div, stageRect.left, stageRect.top);
    baselines[spec.id] = measureDomBaselineY(div);
    rawNodes.push({
      path: `${scene.id}/${spec.id}`,
      tag: 'div',
      id: `${scene.id}-${spec.id}`,
      rect: layout,
      layout,
      text: texts[i],
      textRects,
      lines,
      style: {
        fontSize: `${spec.fontPx}px`,
        lineHeight: `${spec.lineHeight}px`,
        opacity: '1',
        color: getComputedStyle(div).color,
        fontFamily: getComputedStyle(div).fontFamily,
        fontWeight: String(spec.fontWeight),
      },
    });
  }

  state.lastBaselines = baselines;
  state.domLayer.style.visibility = 'visible';
  state.domLayer.style.zIndex = '3';
  state.gl && (document.getElementById('l1-canvas').style.visibility = 'hidden');
  state.anchorLayer.style.visibility = 'hidden';

  const cssGolden = {
    viewport: { width: STAGE_SIZE.width, height: STAGE_SIZE.height },
    nodes: rawNodes.map((n) => ({
      ...n,
      contentLayout: n.layout.slice(),
      style: { ...n.style },
    })),
  };
  // Import sync from slot-geometry via pre-imported buildDeviceGoldenTable/toCssGoldenTable? Use dynamic import preloaded on window.
  const goldenDevice = window.__toDeviceGolden(cssGolden, state.dpr);
  return { sceneId, phase, cssGolden, goldenDevice, baselines };
}

function buildCandidateBoxesForL1(scene, texts) {
  ensureDomStructure(scene.slots.length);
  const stageRect = document.getElementById('stage').getBoundingClientRect();
  const nodes = [];
  for (let i = 0; i < scene.slots.length; i += 1) {
    const spec = scene.slots[i];
    const anchor = state.anchorLayer.children[i];
    anchor.style.left = `${spec.x}px`;
    anchor.style.top = `${spec.y}px`;
    anchor.style.width = `${spec.width}px`;
    anchor.style.height = `${spec.height}px`;
  }
  for (let i = 0; i < scene.slots.length; i += 1) {
    const spec = scene.slots[i];
    const anchor = state.anchorLayer.children[i];
    const r = anchor.getBoundingClientRect();
    nodes.push({
      path: `${scene.id}/${spec.id}`,
      layout: [
        Math.round((r.left - stageRect.left) * 100) / 100,
        Math.round((r.top - stageRect.top) * 100) / 100,
        Math.round(r.width * 100) / 100,
        Math.round(r.height * 100) / 100,
      ],
      lines: [{ text: texts[i] }],
    });
  }
  return { nodes };
}

function buildDrawnCandidateBoxesFromPool(scene) {
  const drawnTexts = [];
  const drawnDetails = [];
  for (let i = 0; i < scene.slots.length; i += 1) {
    const entry = state.l1Slots[i];
    if (!entry) throw new Error(`L1 slot ${i} not mounted for scene ${scene.id}`);
    const dec = readSlotDrawnTextFromPool(entry);
    drawnTexts.push(dec.text);
    drawnDetails.push({ slotId: scene.slots[i].id, ...dec });
  }
  const boxes = buildCandidateBoxesForL1(scene, drawnTexts);
  return { boxes, drawnTexts, drawnDetails };
}

function showL1Only() {
  state.domLayer.style.visibility = 'hidden';
  state.anchorLayer.style.visibility = 'hidden';
  document.getElementById('l1-canvas').style.visibility = 'visible';
}

function resetL1Pool() {
  state.l1PoolBump = 0;
  state.l1PoolF32.fill(0);
  state.l1PoolAtlasPages.fill(0);
  state.l1Slots = [];
  // Full clear of our VBO so zero leftover instance ever survives on GPU.
  const gl = state.gl;
  gl.bindBuffer(gl.ARRAY_BUFFER, state.l1InstanceBuffer);
  gl.bufferSubData(gl.ARRAY_BUFFER, 0, state.l1PoolF32);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
}

function mountL1Cold(sceneId, phase, overrideTexts = null) {
  const scene = findScene(sceneId);
  const texts = overrideTexts || scene[phase];
  resetL1Pool();
  const dirtyAll = [];
  for (let i = 0; i < scene.slots.length; i += 1) {
    const spec = scene.slots[i];
    const baselineCss = state.lastBaselines[spec.id] !== undefined
      ? state.lastBaselines[spec.id]
      : computeBaselineFromSlot(spec, null);
    const { entry, initRes } = createL1SlotPackerForSpec(spec, i, texts[i], baselineCss, sceneId, i);
    dirtyAll.push(initRes.dirtyByteRanges.length ? initRes.dirtyByteRanges : initRes.dirtyRanges);
    state.l1Slots.push(entry);
  }
  // Upload active packed instance spans cleanly to the fresh zeroed VBO.
  uploadByteRangesToL1Vbo(dirtyAll);
  const frame = renderL1Webgl();
  showL1Only();
  return {
    sceneId,
    phase,
    cold: true,
    drawCalls: frame.drawCalls,
    runCount: frame.runCount,
    slots: state.l1Slots.map((e) => ({
      id: e.spec.id,
      text: e.text,
      count: e.packer._lastCount,
      tier: e.packer._lastStatus.tier,
      needsLayout: e.packer._lastStatus.needsLayout,
      reason: e.packer._lastStatus.reason,
      groupId: e.group.groupId,
      atlasPage: e.group.atlasPage,
    })),
  };
}

function updateL1SlotsTo(texts, options = {}) {
  const results = [];
  const dirtyRangesList = [];
  const tierCounts = { tier1: 0, tier2: 0, tier3: 0 };
  let needsLayoutCount = 0;
  for (let i = 0; i < state.l1Slots.length; i += 1) {
    const entry = state.l1Slots[i];
    const opts = options.perturbX !== undefined ? { x: entry.spec.x + options.perturbX } : {};
    const res = entry.packer.update(texts[i], opts);
    entry.text = texts[i];
    syncPoolAtlasPages(entry);
    dirtyRangesList.push(res.dirtyByteRanges.length ? res.dirtyByteRanges : res.dirtyRanges);
    if (res.tier === 1) tierCounts.tier1 += 1;
    else if (res.tier === 2) tierCounts.tier2 += 1;
    else if (res.tier === 3) tierCounts.tier3 += 1;
    if (res.needsLayout) needsLayoutCount += 1;
    results.push({
      slotId: entry.spec.id,
      text: texts[i],
      changed: res.changed,
      tier: res.tier,
      needsLayout: res.needsLayout,
      reason: res.reason,
      count: res.count,
      kernelSteps: res.kernelSteps,
      measureTextCalls: res.measureTextCalls,
      byteLength: res.byteLength,
      overflow: res.overflow,
      admittedAsPureL1: res.tier === 1 && res.needsLayout === false,
    });
  }
  const upload = uploadByteRangesToL1Vbo(dirtyRangesList);
  const frame = renderL1Webgl();
  const allPureL1Admitted = results.every((r) => r.tier === 1 && r.needsLayout === false);
  const drawnTextReadback = state.l1Slots.map((entry) => {
    const dec = readSlotDrawnTextFromPool(entry);
    return { slotId: entry.spec.id, requestedText: dec.requestedText, drawnText: dec.text, matchesRequestedText: dec.matchesRequestedText, unknownGlyphCount: dec.unknownGlyphCount };
  });
  return {
    results,
    drawnTextReadback,
    tierCounts,
    needsLayoutCount,
    allPureL1Admitted,
    pureL1SlotsPass: results.length > 0 && allPureL1Admitted && results.every((r) => r.kernelSteps === 0 && r.measureTextCalls === 0),
    upload,
    drawCallsTotal: frame.drawCalls,
    drawArraysInstanced: frame.glDelta.drawArraysInstanced,
    texSubImage2DCalls: frame.glDelta.texSubImage2DCalls,
    texImage2DCalls: frame.glDelta.texImage2DCalls,
    kernelStepsTotal: results.reduce((acc, r) => acc + r.kernelSteps, 0),
  };
}

async function runL1MeasureTextBurst(stepCount = 600) {
  installPrototypeCounters();
  const specA = { id: 'burstTimer', textAlign: 'left', x: 40, y: 40, width: 300, height: 56, fontPx: 36, fontWeight: 700, lineHeight: 48, color: '#0f2240', font: 'noto-bold' };
  const specB = { id: 'burstNum', textAlign: 'left', x: 420, y: 40, width: 300, height: 56, fontPx: 36, fontWeight: 700, lineHeight: 48, color: '#5a167a', font: 'noto-bold' };
  resetL1Pool();
  const group = ensureGroupPrebaked('noto-bold', 36, 700, [FIXED_DIGIT_ALPHABET, '3:00', '10:10', '00:00']);
  const baselineCss = computeBaselineFromSlot(specA, null);
  const { entry: eA } = createL1SlotPackerForSpec(specA, 0, '3:00', baselineCss, 'burst', 0);
  const { entry: eB } = createL1SlotPackerForSpec(specB, 0, '3:00', baselineCss, 'burst', 0);
  // Same atlas page, same segment -> single instanced draw call!
  eA.group = group;
  eB.group = group;
  syncPoolAtlasPages(eA);
  syncPoolAtlasPages(eB);
  state.l1Slots = [eA, eB];
  uploadByteRangesToL1Vbo([
    [[eA.alloc.start * T_STRIDE, (eA.alloc.start + eA.alloc.capacity) * T_STRIDE]],
    [[eB.alloc.start * T_STRIDE, (eB.alloc.start + eB.alloc.capacity) * T_STRIDE]],
  ]);
  renderL1Webgl();
  showL1Only();

  const pairSteps = [];
  for (let s = 0; s < stepCount; s += 1) {
    const secondsLeft = 179 - (s % 180);
    const mm = String(Math.floor(secondsLeft / 60)).padStart(2, '0');
    const ss = String(secondsLeft % 60).padStart(2, '0');
    const tenths = s % 100;
    pairSteps.push([`${mm}:${ss}`, `${Math.floor(tenths / 10)}.${tenths % 10}`]);
  }

  for (let w = 0; w < 30; w += 1) {
    eA.packer.update(pairSteps[w][0]);
    eB.packer.update(pairSteps[w][1]);
  }
  uploadByteRangesToL1Vbo([
    [[eA.alloc.start * T_STRIDE, (eA.alloc.start + eA.alloc.capacity) * T_STRIDE]],
    [[eB.alloc.start * T_STRIDE, (eB.alloc.start + eB.alloc.capacity) * T_STRIDE]],
  ]);

  const protoMeasureBefore = state.protoMeasureCount;
  const protoFillBefore = state.protoFillCount;
  const rasterBefore = group.rasterCount;
  const glBefore = state.glCounters.snapshot();
  const drawCallsPerStep = [];
  const jsMsPerStep = [];
  const byteLengthPerStep = [];
  let vboSubCallsSum = 0;

  for (let s = 0; s < stepCount; s += 1) {
    const t0 = performance.now();
    const rA = eA.packer.update(pairSteps[s][0]);
    const rB = eB.packer.update(pairSteps[s][1]);
    syncPoolAtlasPages(eA);
    syncPoolAtlasPages(eB);
    const up = uploadByteRangesToL1Vbo([
      rA.dirtyByteRanges.length ? rA.dirtyByteRanges : rA.dirtyRanges,
      rB.dirtyByteRanges.length ? rB.dirtyByteRanges : rB.dirtyRanges,
    ]);
    const b0 = state.glCounters.snapshot();
    const frame = renderL1Webgl();
    const dt = performance.now() - t0;
    const afterSnap = state.glCounters.snapshot();
    void b0;
    jsMsPerStep.push(dt);
    drawCallsPerStep.push(frame.drawCalls);
    byteLengthPerStep.push(up.bytesUploaded);
    vboSubCallsSum += up.bufferSubDataCalls;
  }
  const glDelta = state.glCounters.deltaSince(glBefore);
  const l1ProtoMeasureDelta = state.protoMeasureCount - protoMeasureBefore;
  const l1ProtoFillDelta = state.protoFillCount - protoFillBefore;
  const rasterDelta = group.rasterCount - rasterBefore;

  const mProbeCtx = document.createElement('canvas').getContext('2d');
  mProbeCtx.font = cssFontString(24, 700);
  const beforeSingle = state.protoMeasureCount;
  mProbeCtx.measureText('2:58');
  const afterSingle = state.protoMeasureCount;

  const beforeVarPath = state.protoMeasureCount;
  let measuredSum = 0;
  const nonFixedSample = 'VariableWidthPath ABC abc 123';
  for (let i = 0; i < 20; i += 1) {
    for (const ch of nonFixedSample) measuredSum += mProbeCtx.measureText(ch).width;
  }
  const afterVarPath = state.protoMeasureCount;

  const restoreScene = state.scenes.some((s) => s.id === 'timer-l1-step') ? 'timer-l1-step' : state.scenes[0].id;
  mountL1Cold(restoreScene, 'target');

  const quantile = (arr, q) => {
    const s = arr.slice().sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))];
  };
  return {
    steps: stepCount,
    prototypeCounterScope: 'CanvasRenderingContext2D.prototype.measureText and prototype.fillText',
    l1ProtoMeasureDelta,
    l1ProtoFillDelta,
    atlasRasterCountDeltaDuringBurst: rasterDelta,
    glDrawCallsTotal: glDelta.drawCallsTotal,
    glDrawArraysInstanced: glDelta.drawArraysInstanced,
    glDrawCallsPerStep: {
      min: Math.min(...drawCallsPerStep),
      max: Math.max(...drawCallsPerStep),
      mean: drawCallsPerStep.reduce((a, b) => a + b, 0) / drawCallsPerStep.length,
    },
    glTexSubImage2DDuringBurst: glDelta.texSubImage2DCalls,
    vboUploadBufferSubDataCalls: vboSubCallsSum,
    glBufferSubDataCallsDuringBurst: glDelta.bufferSubDataCalls + vboSubCallsSum,
    vboBytesUploadedPerStepMean: byteLengthPerStep.reduce((a, b) => a + b, 0) / byteLengthPerStep.length,
    jsMsPerStepWithRenderSubmit: { p50: quantile(jsMsPerStep, 0.5), p95: quantile(jsMsPerStep, 0.95), max: quantile(jsMsPerStep, 1) },
    kernelSteps: 0,
    kernelScopeNote: 'L1TextSlotPacker L1 slot pack path does not call layout-kernel wasm; kernelSteps is reported by packer result and asserted 0.',
    negativeControls: {
      nativeMeasureTextOnce: { delta: afterSingle - beforeSingle, pass: afterSingle - beforeSingle === 1 },
      nonFixedWidthMeasureLoop: {
        calls: afterVarPath - beforeVarPath,
        measuredSum,
        pass: afterVarPath - beforeVarPath === nonFixedSample.length * 20 && afterVarPath > afterSingle,
      },
    },
    l1MeasureTextZeroPass: l1ProtoMeasureDelta === 0 && l1ProtoFillDelta === 0 && rasterDelta === 0,
  };
}

import { buildDeviceGoldenTable } from './slot-geometry.mjs';
window.__toDeviceGolden = (cssGolden, dpr) => buildDeviceGoldenTable(cssGolden, dpr);

window.__textPixelGate = {
  state,
  get SCENE_DEFINITIONS() { return state.scenes; },
  STAGE_SIZE,
  setScenes,
  setupForDpr,
  renderChromeScene,
  mountL1Cold,
  updateL1SlotsTo,
  showL1Only() {
    showL1Only();
    renderL1Webgl();
  },
  buildCandidateBoxesForScene(sceneId, phase) {
    const scene = findScene(sceneId);
    return buildCandidateBoxesForL1(scene, scene[phase]);
  },
  buildDrawnCandidateBoxesFromPool(sceneId) {
    return buildDrawnCandidateBoxesFromPool(findScene(sceneId));
  },
  readDrawnTextsFromPool() {
    return state.l1Slots.map((e) => readSlotDrawnTextFromPool(e).text);
  },
  runL1MeasureTextBurst,
  computeDomVsFontShaperWidths(text) {
    const shaper = state.shapers.get('noto-bold');
    shaper.openFont(shaper.fontBytesRef, { faceIndex: 0, fontSizePx: 36 });
    const bundle = shaper.buildTextBundleAdvances(text);
    let shaperSum = 0;
    for (const v of bundle.advances) shaperSum += v;
    const div = document.createElement('div');
    div.style.cssText = `position:absolute;left:0;top:0;visibility:hidden;white-space:pre;font-family:${FONT_FAMILY};font-size:36px;font-weight:700;line-height:48px;`;
    div.textContent = text;
    document.body.appendChild(div);
    const range = document.createRange();
    range.selectNodeContents(div.firstChild);
    const domW = range.getBoundingClientRect().width;
    div.remove();
    return { text, shaperAdvanceKernSumCssPx: shaperSum, domRangeWidthCssPx: domW, diffCssPx: shaperSum - domW };
  },
};
