// Interactive harness page for M58 (index.html). Exposes window.__textBatch for the Linux runner.
import { GlyphAtlas } from './atlas.mjs';
import { TextBatchRenderer } from './renderer.mjs';
import { PREBAKED_CHARS, normalizeColor } from './text-packer.mjs';

export const STAGE_WIDTH = 960;
export const STAGE_HEIGHT = 640;
export const FONT_FAMILY = '"Noto Sans CJK SC", "Noto Sans", "DejaVu Sans", sans-serif';
export const BG_CLEAR = [0.055, 0.067, 0.11, 1];

export const PANEL_SLOTS = Object.freeze([
  { id: 'title', text: '圣水消耗 3', x: 32, y: 26, width: 420, height: 44, fontPx: 28, fontWeight: 700, lineHeight: 40, color: '#ffd34d', align: 'left', instanceCapacity: 32 },
  { id: 'subtitle', text: '皇室战争 · 卡牌竞技场 HUD', x: 32, y: 74, width: 520, height: 32, fontPx: 18, fontWeight: 400, lineHeight: 28, color: '#b9c8f5', align: 'left', instanceCapacity: 48 },
  { id: 'knight', text: '骑士 Knight', x: 44, y: 140, width: 220, height: 34, fontPx: 22, fontWeight: 700, lineHeight: 32, color: '#ffffff', align: 'left', instanceCapacity: 32 },
  { id: 'knightCost', text: '3', x: 224, y: 138, width: 32, height: 34, fontPx: 24, fontWeight: 700, lineHeight: 32, color: '#72d6ff', align: 'center', instanceCapacity: 8 },
  { id: 'witch', text: '暗夜女巫', x: 344, y: 140, width: 200, height: 34, fontPx: 22, fontWeight: 700, lineHeight: 32, color: '#e6c8ff', align: 'left', instanceCapacity: 32 },
  { id: 'witchCost', text: '4', x: 520, y: 138, width: 32, height: 34, fontPx: 24, fontWeight: 700, lineHeight: 32, color: '#72d6ff', align: 'center', instanceCapacity: 8 },
  { id: 'giant', text: '巨人 Giant', x: 44, y: 224, width: 220, height: 34, fontPx: 22, fontWeight: 700, lineHeight: 32, color: '#ffffff', align: 'left', instanceCapacity: 32 },
  { id: 'giantStats', text: '生命 3275 · 伤害 211', x: 44, y: 264, width: 240, height: 28, fontPx: 15, fontWeight: 400, lineHeight: 24, color: '#c7d3f2', align: 'left', instanceCapacity: 48 },
  { id: 'pekka', text: '皮卡超人 P.E.K.K.A', x: 344, y: 224, width: 250, height: 34, fontPx: 22, fontWeight: 700, lineHeight: 32, color: '#ffffff', align: 'left', instanceCapacity: 48 },
  { id: 'pekkaStats', text: '生命 3760 · 伤害 810', x: 344, y: 264, width: 240, height: 28, fontPx: 15, fontWeight: 400, lineHeight: 24, color: '#c7d3f2', align: 'left', instanceCapacity: 48 },
  { id: 'hudTimerLabel', text: '剩余时间', x: 636, y: 28, width: 120, height: 26, fontPx: 16, fontWeight: 400, lineHeight: 24, color: '#b9c8f5', align: 'left', instanceCapacity: 16 },
  { id: 'hudTimer', text: '02:59', x: 636, y: 56, width: 140, height: 52, fontPx: 36, fontWeight: 700, lineHeight: 48, color: '#ffffff', align: 'left', instanceCapacity: 16 },
  { id: 'hudElixirLabel', text: '圣水', x: 812, y: 28, width: 100, height: 26, fontPx: 16, fontWeight: 400, lineHeight: 24, color: '#b9c8f5', align: 'left', instanceCapacity: 16 },
  { id: 'hudElixir', text: '8.4/10', x: 812, y: 56, width: 120, height: 52, fontPx: 34, fontWeight: 700, lineHeight: 48, color: '#e07aff', align: 'left', instanceCapacity: 16 },
  { id: 'hudCrowns', text: '3 : 1', x: 636, y: 124, width: 150, height: 40, fontPx: 28, fontWeight: 700, lineHeight: 38, color: '#ffd34d', align: 'left', instanceCapacity: 16 },
  { id: 'hudRate', text: '胜率 56.8% (+2.4)', x: 636, y: 172, width: 280, height: 30, fontPx: 20, fontWeight: 700, lineHeight: 28, color: '#8fe3b0', align: 'left', instanceCapacity: 32 },
  { id: 'descTitle', text: '玩法说明', x: 32, y: 336, width: 240, height: 30, fontPx: 20, fontWeight: 700, lineHeight: 28, color: '#ffd34d', align: 'left', instanceCapacity: 24 },
  { id: 'descLine1', text: '圣水每 2.8 秒恢复 1 点，双倍圣水期间加速。', x: 32, y: 374, width: 560, height: 30, fontPx: 18, fontWeight: 400, lineHeight: 26, color: '#e8ecf8', align: 'left', whiteSpace: 'normal', instanceCapacity: 64 },
  { id: 'descLine2', text: '合理搭配地面与空中单位，保护皇家塔。', x: 32, y: 408, width: 560, height: 30, fontPx: 18, fontWeight: 400, lineHeight: 26, color: '#e8ecf8', align: 'left', whiteSpace: 'normal', instanceCapacity: 64 },
  { id: 'footerA', text: '消耗 -3   奖励 +10   命中 100%', x: 32, y: 476, width: 480, height: 30, fontPx: 20, fontWeight: 700, lineHeight: 28, color: '#5ce1e6', align: 'left', instanceCapacity: 48 },
  { id: 'footerB', text: 'Level 12 · XP 840/1000 · 连击 x3', x: 32, y: 516, width: 480, height: 30, fontPx: 20, fontWeight: 700, lineHeight: 28, color: '#ffffff', align: 'left', instanceCapacity: 48 },
]);

export const HUD_L1_SLOT_SPECS = Object.freeze([
  { id: 'l1Timer0', x: 60, y: 100, width: 180, height: 48, fontPx: 32, fontWeight: 700, lineHeight: 44, color: '#ffffff', instanceCapacity: 16 },
  { id: 'l1Timer1', x: 280, y: 100, width: 180, height: 48, fontPx: 32, fontWeight: 700, lineHeight: 44, color: '#ffd34d', instanceCapacity: 16 },
  { id: 'l1Elixir0', x: 500, y: 100, width: 180, height: 48, fontPx: 32, fontWeight: 700, lineHeight: 44, color: '#e07aff', instanceCapacity: 16 },
  { id: 'l1Elixir1', x: 720, y: 100, width: 180, height: 48, fontPx: 32, fontWeight: 700, lineHeight: 44, color: '#72d6ff', instanceCapacity: 16 },
]);

function cssColor(c) {
  if (typeof c === 'string') return c;
  const [r, g, b] = normalizeColor(c);
  return `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
}

function boot() {
  const canvas = document.getElementById('ir-canvas');
  const domLayer = document.getElementById('dom-layer');
  const statusEl = document.getElementById('status');

  const dpr = window.devicePixelRatio || 1;
  const atlas = new GlyphAtlas({
    cellSize: 64,
    padding: 2,
    pageSize: 2048,
    fontFamily: FONT_FAMILY,
    fontPx: 22,
    fontWeight: 700,
    rasterScale: dpr,
    prebake: [
      { fontPx: 16, fontWeight: 400 },
      { fontPx: 18, fontWeight: 400 },
      { fontPx: 20, fontWeight: 700 },
      { fontPx: 22, fontWeight: 700 },
      { fontPx: 24, fontWeight: 700 },
      { fontPx: 28, fontWeight: 700 },
      { fontPx: 32, fontWeight: 700 },
      { fontPx: 34, fontWeight: 700 },
      { fontPx: 36, fontWeight: 700 },
    ],
  });

  const renderer = new TextBatchRenderer({
    canvas,
    atlas,
    cssWidth: STAGE_WIDTH,
    cssHeight: STAGE_HEIGHT,
    dpr,
    clearColor: [0, 0, 0, 0],
  });

  const domNodes = new Map();
  const handleById = new Map();
  const allHandles = new Set();
  let activeSlotSpecs = [];
  let mode = 'panel';

  const backgroundDivs = [];

  function clearBackgrounds() {
    for (const node of backgroundDivs) node.remove();
    backgroundDivs.length = 0;
  }

  function addCardBackground(x, y, w, h) {
    if (w <= 0 || h <= 0) return;
    const div = document.createElement('div');
    div.className = 'dom-card';
    div.style.left = `${x}px`;
    div.style.top = `${y}px`;
    div.style.width = `${w}px`;
    div.style.height = `${h}px`;
    div.style.zIndex = '0';
    document.getElementById('stage').appendChild(div);
    backgroundDivs.push(div);
  }

  function clearTextSlots() {
    for (const handle of allHandles) renderer.pool.releaseSlotRange(handle);
    allHandles.clear();
    handleById.clear();
    if (renderer.pool.slotRecords.size === 0) {
      renderer.pool._bumpCursor = 0;
      renderer.pool.freeSlots.length = 0;
      renderer.pool.visibleU8.fill(0);
      renderer.pool.slotF32.fill(0);
      renderer.pool.markAllDirty();
    }
    for (const node of domNodes.values()) node.remove();
    domNodes.clear();
    renderer.render();
  }

  function slotCssDefaults(spec) {
    return {
      fontFamily: FONT_FAMILY,
      fontSize: `${spec.fontPx}px`,
      fontWeight: String(spec.fontWeight),
      fontStyle: 'normal',
      lineHeight: `${spec.lineHeight}px`,
      letterSpacing: '0px',
      color: cssColor(spec.color),
      textAlign: spec.align || 'left',
    };
  }

  function mountSlotDesc(desc) {
    if (desc.text) atlas.ensureGlyphs(desc.text, desc);
    const handle = renderer.createTextSlot({
      ...desc,
      fontFamily: desc.fontFamily || FONT_FAMILY,
      textAlign: desc.align || 'left',
    });
    handleById.set(desc.id, handle);
    allHandles.add(handle);

    const div = document.createElement('div');
    div.className = 'dom-text';
    div.dataset.slotId = desc.id;
    div.style.left = `${desc.x}px`;
    div.style.top = `${desc.y}px`;
    div.style.width = `${desc.width}px`;
    div.style.height = `${desc.height}px`;
    const css = slotCssDefaults(desc);
    div.style.fontFamily = css.fontFamily;
    div.style.fontSize = css.fontSize;
    div.style.fontWeight = css.fontWeight;
    div.style.fontStyle = css.fontStyle;
    div.style.lineHeight = css.lineHeight;
    div.style.letterSpacing = css.letterSpacing;
    div.style.color = css.color;
    div.style.textAlign = css.textAlign;
    div.style.whiteSpace = desc.whiteSpace || "nowrap";
    div.textContent = desc.text;
    domLayer.appendChild(div);
    domNodes.set(desc.id, div);
    return handle;
  }

  function loadPanel(preserveDomHidden) {
    clearTextSlots();
    clearBackgrounds();
    mode = 'panel';
    activeSlotSpecs = PANEL_SLOTS.map((s) => ({ ...s }));
    addCardBackground(24, 20, 576, 100);
    addCardBackground(32, 128, 256, 170);
    addCardBackground(332, 128, 280, 170);
    addCardBackground(32, 212, 0, 0);
    addCardBackground(624, 20, 312, 192);
    addCardBackground(24, 328, 600, 232);
    for (const spec of PANEL_SLOTS) mountSlotDesc(spec);
    // Put card backgrounds behind IR canvas? Cards belong on DOM layer for DOM shots;
    // for IR canvas shots we draw equivalent rectangles into a background canvas only when requested.
    renderer.render();
    if (!preserveDomHidden) setLayerVisibility('ir');
    statusEl.textContent = `面板就绪 · 字形 ${atlas.cache.size} · 页 ${atlas.pages.length}`;
  }

  function setLayerVisibility(which) {
    if (which === 'ir') {
      canvas.style.visibility = 'visible';
      domLayer.style.visibility = 'hidden';
    } else if (which === 'dom') {
      canvas.style.visibility = 'hidden';
      domLayer.style.visibility = 'visible';
    } else {
      canvas.style.visibility = 'visible';
      domLayer.style.visibility = 'visible';
    }
  }

  function mountHudL1() {
    clearTextSlots();
    clearBackgrounds();
    mode = 'hud';
    activeSlotSpecs = HUD_L1_SLOT_SPECS.map((s) => ({ ...s }));
    // Static non-L1 label outside dynamic slots to keep segment runs realistic.
    const label = { id: 'hudStaticLabel', text: '计时 / 圣水 L1 基准面板', x: 60, y: 40, width: 360, height: 32, fontPx: 20, fontWeight: 700, lineHeight: 28, color: '#b9c8f5' };
    atlas.ensureGlyphs(label.text, label);
    const labelHandle = renderer.createTextSlot({ ...label, textAlign: 'left' });
    allHandles.add(labelHandle);
    for (const spec of HUD_L1_SLOT_SPECS) {
      const initText = spec.id.includes('Timer') ? '02:59' : '08.4';
      mountSlotDesc({ ...spec, text: initText });
    }
    renderer.render();
    setLayerVisibility('ir');
    statusEl.textContent = 'HUD L1 就绪';
  }

  function l1TextsForStep(step) {
    const secondsLeft = Math.max(0, 179 - (step % 180));
    const mm = String(Math.floor(secondsLeft / 60)).padStart(2, '0');
    const ss = String(secondsLeft % 60).padStart(2, '0');
    const timerA = `${mm}:${ss}`;
    const timerB = `${mm}:${String((step * 7) % 60).padStart(2, '0')}`;
    const elixirA = `${(step * 3 % 100) / 10}`.slice(0, 4);
    const elixirFixed = `${String(Math.floor((step * 3 % 100) / 10))}.${(step * 3) % 10}`;
    const elixirB = `${String(Math.floor(((step * 5 + 11) % 100) / 10))}.${(step * 5) % 10}`;
    void elixirA;
    return [timerA, timerB, elixirFixed, elixirB];
  }

  function updateL1Texts(texts) {
    const handles = activeSlotSpecs.slice(0, 4).map((s) => handleById.get(s.id));
    for (let i = 0; i < 4; i += 1) {
      const handle = handles[i];
      const partial = { text: texts[i] };
      renderer.updateTextSlot(handle, partial);
      const node = domNodes.get(activeSlotSpecs[i].id);
      if (node) node.textContent = texts[i];
    }
  }

  function measureDomAlphabeticBaseline(node) {
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = Array.from(range.getClientRects());
    // DOM line box: alphabetic baseline derived from text metrics probe span with baseline alignment.
    const probe = document.createElement("span");
    probe.style.cssText = "display:inline-block;width:0;height:0;padding:0;margin:0;border:0;vertical-align:baseline;";
    const textNode = node.firstChild;
    if (textNode && textNode.nodeType === Node.TEXT_NODE) {
      node.insertBefore(probe, textNode.nextSibling);
    } else {
      node.appendChild(probe);
    }
    const probeRect = probe.getBoundingClientRect();
    probe.remove();
    if (probeRect.height === 0 && probeRect.width === 0) {
      // inline-block 0x0 has its baseline at its bottom margin edge in CSS2.1
      return probeRect.bottom;
    }
    return probeRect.bottom;
  }

  function syncBaselineOffsetsToDom() {
    setLayerVisibility("dom");
    const stageRect = document.getElementById("stage").getBoundingClientRect();
    const offsets = {};
    for (const spec of activeSlotSpecs) {
      const node = domNodes.get(spec.id);
      const handle = handleById.get(spec.id);
      if (!node || handle === undefined) continue;
      const domBaseY = measureDomAlphabeticBaseline(node) - stageRect.top;
      const offset = domBaseY - spec.y;
      offsets[spec.id] = { domBaselineY: domBaseY, baselineOffset: offset };
      renderer.updateTextSlot(handle, { baselineOffset: offset });
    }
    renderer.render();
    setLayerVisibility("both");
    return offsets;
  }

  function getSlotRects() {
    const out = [];
    const stageRect = document.getElementById('stage').getBoundingClientRect();
    for (const spec of activeSlotSpecs) {
      const node = domNodes.get(spec.id);
      const handle = handleById.get(spec.id);
      const domRect = node ? node.getBoundingClientRect() : null;
      const rec = renderer.pool.getSlotRecord(handle);
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < rec.count; i += 1) {
        const b = (rec.start + i) * 32;
        if (renderer.pool.visibleU8[rec.start + i] !== 1) continue;
        const x0 = renderer.pool.slotF32[b];
        const y0 = renderer.pool.slotF32[b + 1];
        const x1 = renderer.pool.slotF32[b + 2];
        const y1 = renderer.pool.slotF32[b + 3];
        if (x0 < minX) minX = x0;
        if (y0 < minY) minY = y0;
        if (x1 > maxX) maxX = x1;
        if (y1 > maxY) maxY = y1;
      }
      let domTextWidth = null;
      if (node && node.firstChild) {
        const range = document.createRange();
        range.selectNodeContents(node);
        const r0 = range.getBoundingClientRect();
        if (r0 && r0.width > 0) domTextWidth = r0.width;
      }
      const recLayout = rec.lastLayout;
      out.push({
        id: spec.id,
        domTextWidth: domTextWidth !== null ? Math.round(domTextWidth * 1000) / 1000 : null,
        irPenAdvanceSum: recLayout ? Math.round((recLayout.width || 0) * 1000) / 1000 : null,
        irSlotRect: { x: spec.x, y: spec.y, width: spec.width, height: spec.height },
        irInkRect: rec.count > 0 && Number.isFinite(minX) ? { x: minX, y: minY, width: maxX - minX, height: maxY - minY } : null,
        domRect: domRect ? {
          x: domRect.left - stageRect.left,
          y: domRect.top - stageRect.top,
          width: domRect.width,
          height: domRect.height,
        } : null,
        computed: node ? (() => {
          const cs = getComputedStyle(node);
          return {
            fontFamily: cs.fontFamily,
            fontSize: cs.fontSize,
            fontWeight: cs.fontWeight,
            lineHeight: cs.lineHeight,
            letterSpacing: cs.letterSpacing,
            color: cs.color,
          };
        })() : null,
      });
    }
    return out;
  }

  // Build a long multi-style string on a dedicated test area to force atlas page overflow and verify page-splitting.
  function demonstrateMultiPage() {
    clearTextSlots();
    clearBackgrounds();
    mode = 'multipage';
    const smallAtlasSpec = { fontPx: 14, fontWeight: 400, fontFamily: FONT_FAMILY };
    const newChars = [];
    const codePoints = [];
    for (let cp = 0x4e00; cp <= 0x9fa5 && newChars.length < 700; cp += 1) {
      const ch = String.fromCodePoint(cp);
      if (!atlas.getGlyph(ch, 14, 400)) newChars.push(ch);
      codePoints.push(ch);
    }
    const ensureInfo = atlas.ensureGlyphs(newChars.join(''), smallAtlasSpec);
    // Put overflow glyphs first (page >= 1), interleaved with prebaked digits on page 0.
    const interleaved = [];
    for (let i = 0; i < newChars.length && i < 180; i += 1) {
      interleaved.push(newChars[i]);
      interleaved.push('0123456789'[i % 10]);
    }
    const text = interleaved.join('');
    const handle = renderer.createTextSlot({
      id: 'multipage-demo',
      text,
      x: 20,
      y: 20,
      width: 920,
      height: 600,
      fontPx: 14,
      fontWeight: 400,
      lineHeight: 20,
      color: '#ffffff',
      whiteSpace: 'normal',
    }, { instanceCapacity: 128 });
    void handle;
    // Distribute into 3 explicit segment bands so page transitions are also drawn in segment 0/1/2.
    renderer.render();
    const pagesBefore = atlas.pages.length;
    setLayerVisibility('ir');
    return {
      ensureInfo,
      pagesBefore,
      pageCount: atlas.pages.length,
      pages: renderer.snapshotCounters().runs,
      runs: renderer.runs.map((r) => ({ atlasPage: r.atlasPage, segment: r.segment, count: r.count })),
    };
  }

  function drawMultipageDemoOnPageSplitTest() {
    // Dedicated multi-page + segment verification: clear pool and place two text bands where
    // band A uses page 0 digits, band B uses overflow glyphs on page >= 1, band C mixes both pages
    // on consecutive slots so buildFixedRuns must split them into separate runs.
    clearTextSlots();
    clearBackgrounds();
    mode = 'multipage-verify';
    const small = { fontPx: 14, fontWeight: 400, fontFamily: FONT_FAMILY };
    const cjk = [];
    for (let cp = 0x4e00; cp <= 0x9fa5 && cjk.length < 900; cp += 1) cjk.push(String.fromCodePoint(cp));
    atlas.ensureGlyphs(cjk.join(''), small);

    const band0 = '0123456789012345';
    const band1 = cjk.slice(0, 8).join('');
    const mixedBand = `${band1.slice(0, 2)}${band0.slice(0, 2)}${band1.slice(2, 4)}${band0.slice(4, 6)}${band1.slice(4, 6)}`;
    atlas.ensureGlyphs(band0 + band1 + mixedBand, small);

    const s0 = { id: 'mp-band0', text: band0, x: 40, y: 40, width: 500, height: 32, fontPx: 22, fontWeight: 400, lineHeight: 32, color: '#ffffff' };
    const s1 = { id: 'mp-band1', text: band1, x: 40, y: 100, width: 500, height: 32, fontPx: 14, fontWeight: 400, lineHeight: 28, color: '#ffd34d' };
    const s2 = { id: 'mp-mixed', text: mixedBand, x: 40, y: 160, width: 500, height: 32, fontPx: 14, fontWeight: 400, lineHeight: 28, color: '#5ce1e6' };
    atlas.ensureGlyphs(s0.text, s0);
    atlas.ensureGlyphs(s1.text, s1);
    atlas.ensureGlyphs(s2.text, s2);

    mountSlotDesc(s0);
    mountSlotDesc(s1);
    mountSlotDesc(s2);
    activeSlotSpecs = [s0, s1, s2];
    renderer.render();
    setLayerVisibility('ir');
    return {
      pageCount: atlas.pages.length,
      page0DigitsPage: atlas.getGlyph('0', 22, 400).atlasPage,
      cjkPage: atlas.getGlyph(band1[0], 14, 400).atlasPage,
      drawCalls: renderer.stats.lastDraws,
      runs: renderer.runs.map((r) => ({ atlasPage: r.atlasPage, segment: r.segment, firstInstance: r.firstInstance, count: r.count })),
      slotRect: s2 ? { x: s2.x, y: s2.y, width: s2.width, height: s2.height } : null,
    };
  }

  // Premultiplied alpha black-fringe probe: draw white text at 50% alpha over dark blue bg and
  // over pure black/white swatches via a 1x1 readPixels check (test-only readback, outside render loop).
  function verifyPremultiplyNoBlackFringe() {
    const gl = renderer.gl;
    clearTextSlots();
    clearBackgrounds();
    mode = 'fringe-probe';
    setLayerVisibility('ir');

    const bg = [0.2, 0.4, 0.6, 1.0];
    const prevClear = renderer.clearColor.slice();
    renderer.clearColor = bg.slice();
    const handle = renderer.createTextSlot({
      id: 'fringe',
      text: '圣水A8',
      x: 40,
      y: 40,
      width: 300,
      height: 90,
      fontPx: 56,
      fontWeight: 700,
      lineHeight: 68,
      color: [1, 1, 1, 1],
      opacity: 0.5,
    });
    allHandles.add(handle);
    renderer.render({ transparentClear: false });
    // Read directly from WebGL framebuffer via readPixels (test-only, never in render path).
    const pxW = canvas.width;
    const pxH = canvas.height;
    const irPixels = new Uint8Array(pxW * pxH * 4);
    gl.readPixels(0, 0, pxW, pxH, gl.RGBA, gl.UNSIGNED_BYTE, irPixels);

    // Analytical black-fringe check on IR pixels:
    // Expected channel relation with bg=(0.2,0.4,0.6)*255=(51,102,153) and white src:
    // out.r = 255*a + 51*(1-a), out.g = 255*a + 102*(1-a) => out.g - out.r = 51*(1-a), out.b - out.g = 51*(1-a).
    // Therefore (out.g - out.r) must be >= -1 everywhere and monotonic with (255 - out.r).
    let minDiffGR = 255;
    let maxDiffGR = 0;
    let monotonicViolations = 0;
    let darkDipPixels = 0; // pixels darker than background in ANY channel where no ink should darken
    for (let i = 0; i < irPixels.length; i += 4) {
      const r = irPixels[i], g = irPixels[i + 1], b = irPixels[i + 2];
      const dgr = g - r;
      if (dgr < minDiffGR) minDiffGR = dgr;
      if (dgr > maxDiffGR) maxDiffGR = dgr;
      if (dgr < -1) monotonicViolations += 1;
      if (r < 50 || g < 101 || b < 152) darkDipPixels += 1;
    }
    renderer.clearColor = prevClear;
    return {
      bgRgb: [Math.round(bg[0] * 255), Math.round(bg[1] * 255), Math.round(bg[2] * 255)],
      minGminusR: minDiffGR,
      maxGminusR: maxDiffGR,
      expectedGminusRRange: [0, 51],
      monotonicViolations,
      darkDipPixelsBelowBackground: darkDipPixels,
      pass: monotonicViolations === 0 && darkDipPixels === 0,
      principle: "Premultiplied white tint over bg (51,102,153) gives out.g-out.r = 51*(1-a) in [0,51] and never darkens below bg; black-fringe from double-alpha blend dips below bg.",
    };
  }

  loadPanel(true);
  setLayerVisibility('both');

  document.getElementById('btn-l1').addEventListener('click', () => {
    const step = (performance.now() | 0) % 1000;
    const texts = l1TextsForStep(step);
    updateL1Texts(texts);
    renderer.render();
  });
  document.getElementById('btn-multipage').addEventListener('click', () => {
    drawMultipageDemoOnPageSplitTest();
  });
  document.getElementById('btn-reset').addEventListener('click', () => {
    loadPanel(true);
    setLayerVisibility('both');
  });

  const api = {
    ready: true,
    atlas,
    renderer,
    STAGE_WIDTH,
    STAGE_HEIGHT,
    FONT_FAMILY,
    PREBAKED_CHARS,
    loadPanel: () => { loadPanel(true); return getSlotRects(); },
    setLayerVisibility,
    getSlotRects,
    syncBaselineOffsetsToDom,
    prepareDomComparison() {
      syncBaselineOffsetsToDom();
      return getSlotRects();
    },
    mountHudL1: () => { mountHudL1(); return getSlotRects(); },
    mountPureL1Slots() {
      clearTextSlots();
      clearBackgrounds();
      mode = "pure-l1";
      activeSlotSpecs = HUD_L1_SLOT_SPECS.map((s) => ({ ...s }));
      for (const spec of HUD_L1_SLOT_SPECS) {
        const initText = spec.id.includes("Timer") ? "02:59" : "08.4";
        mountSlotDesc({ ...spec, text: initText });
      }
      renderer.render();
      setLayerVisibility("ir");
      return {
        pageCount: atlas.pages.length,
        drawCalls: renderer.stats.lastDraws,
        runs: renderer.runs.map((r) => ({ atlasPage: r.atlasPage, segment: r.segment, count: r.count })),
        slotPages: HUD_L1_SLOT_SPECS.map((s) => atlas.getGlyph("0", s.fontPx, s.fontWeight).atlasPage),
      };
    },
    l1TextsForStep,
    updateL1Step(step) {
      const texts = l1TextsForStep(step);
      updateL1Texts(texts);
      return renderer.render();
    },
    // Pure JS + bufferSubData (no draw submission) timed block of K updates across 4 slots.
    runL1BatchBlock(stepStart, K, options = {}) {
      const includeDraw = options.includeDraw === true;
      const handleList = activeSlotSpecs.slice(0, 4).map((s) => handleById.get(s.id));
      let startStep = stepStart;
      const measureStart = atlas.stats.measureTextCalls;
      const fillStart = atlas.stats.fillTextCalls;
      const glBefore = renderer.counters.snapshot();
      const atlasVersionBefore = atlas.version;
      const atlasCacheSizeBefore = atlas.cache.size;
      const t0 = performance.now();
      for (let k = 0; k < K; k += 1) {
        const texts = l1TextsForStep(startStep);
        for (let i = 0; i < 4; i += 1) {
          const handle = handleList[i];
          renderer.slots.get(handle).desc.text = texts[i];
          renderer.packTextSlot(handle);
        }
        renderer._flushDirtyInstances();
        startStep += 1;
      }
      const tPackFlush = performance.now() - t0;
      const glAfter = renderer.counters.snapshot();
      let drawMs = 0;
      if (includeDraw) {
        const td0 = performance.now();
        for (let k = 0; k < K; k += 1) renderer.render();
        drawMs = performance.now() - td0;
      }
      return {
        stepStart,
        K,
        slotCount: 4,
        packFlushTotalMs: tPackFlush,
        perUpdateMs: tPackFlush / K,
        perSlotJsMs: tPackFlush / (K * 4),
        drawMsForKFrames: drawMs,
        perFrameDrawMs: drawMs / K,
        measureTextDelta: atlas.stats.measureTextCalls - measureStart,
        fillTextDelta: atlas.stats.fillTextCalls - fillStart,
        bufferSubDataCallsDelta: glAfter.bufferSubDataCalls - glBefore.bufferSubDataCalls,
        bufferSubDataBytesDelta: glAfter.bufferSubDataBytes - glBefore.bufferSubDataBytes,
        texSubImage2DDelta: glAfter.texSubImage2DCalls - glBefore.texSubImage2DCalls,
        texImage2DDelta: glAfter.texImage2DCalls - glBefore.texImage2DCalls,
        drawCallsDelta: glAfter.drawCallsTotal - glBefore.drawCallsTotal,
        kernelCalls: 0,
        atlasVersionDelta: atlas.version - atlasVersionBefore,
        atlasCacheSizeDelta: atlas.cache.size - atlasCacheSizeBefore,
      };
    },
    // Per-rAF 600-step burst: 1 rAF = 1 timer/elixir step + render. Counts are exact per step.
    async runL1RafBurst(steps = 600, options = {}) {
      if (mode !== 'hud') mountHudL1();
      renderer.render();
      await new Promise((r) => requestAnimationFrame(r));
      const perStep = [];
      let measureTotal = 0;
      let fillTotal = 0;
      let texSubTotal = 0;
      let texImageTotal = 0;
      let kernelCalls = 0;
      const samplePerStep = options.samplePerStep !== false;
      for (let s = 0; s < steps; s += 1) {
        await new Promise((resolve) => {
          requestAnimationFrame(() => {
            const m0 = atlas.stats.measureTextCalls;
            const f0 = atlas.stats.fillTextCalls;
            const t0 = performance.now();
            const res = api.updateL1Step(s);
            const dt = performance.now() - t0;
            const dm = atlas.stats.measureTextCalls - m0;
            const df = atlas.stats.fillTextCalls - f0;
            measureTotal += dm;
            fillTotal += df;
            texSubTotal += res.glDelta.texSubImage2DCalls;
            texImageTotal += res.glDelta.texImage2DCalls;
            kernelCalls += 0;
            if (samplePerStep) {
              perStep.push({
                step: s,
                jsAndDrawSubmitMs: dt,
                measureTextDelta: dm,
                fillTextDelta: df,
                texSubImage2DDelta: res.glDelta.texSubImage2DCalls,
                bufferSubDataCalls: res.glDelta.bufferSubDataCalls,
                bufferSubDataBytes: res.glDelta.bufferSubDataBytes,
                drawCalls: res.drawCalls,
              });
            }
            resolve();
          });
        });
      }
      return {
        steps,
        rafCompletedSteps: steps,
        measureTextTotal: measureTotal,
        fillTextTotal: fillTotal,
        texSubImage2DTotal: texSubTotal,
        texImage2DTotal: texImageTotal,
        kernelCalls,
        scopeNote: 'Pure renderer-side L1 prototype: no layout kernel is linked, kernelCalls is asserted 0 by construction.',
        perStep: samplePerStep ? perStep : null,
      };
    },
    measureL1BatchK({ K = 100, rounds = 60, warmupRounds = 10, stepBase = 0 } = {}) {
      if (mode !== 'hud') mountHudL1();
      // Pre-warm JIT with non-timed blocks.
      let cursor = stepBase;
      for (let r = 0; r < warmupRounds; r += 1) {
        api.runL1BatchBlock(cursor, K, { includeDraw: false });
        cursor += K;
      }
      renderer.render();
      const samples = [];
      for (let r = 0; r < rounds; r += 1) {
        const res = api.runL1BatchBlock(cursor, K, { includeDraw: false });
        cursor += K;
        samples.push(res);
      }
      // Verify restore & draw a clean frame afterwards.
      renderer.render();
      const perSlot = samples.map((s) => s.perSlotJsMs).sort((a, b) => a - b);
      const quantile = (q) => perSlot[Math.min(perSlot.length - 1, Math.floor(q * perSlot.length))];
      const totalPackFlushMs = samples.reduce((a, s) => a + s.packFlushTotalMs, 0);
      const totalCalls = samples.reduce((a, s) => a + s.bufferSubDataCallsDelta, 0);
      const totalBytes = samples.reduce((a, s) => a + s.bufferSubDataBytesDelta, 0);
      const totalUpdates = rounds * K;
      return {
        K,
        rounds,
        warmupRounds,
        slotCount: 4,
        methodology: 'Same synchronous task packs K=100 L1 updates across 4 HUD slots, calling bufferSubData on dirty slot byte ranges only (no per-update timer reads, no draw submission inside timed region); per-slot JS ms = total / (K * slotCount).',
        perSlotJsMs: {
          mean: totalPackFlushMs / totalUpdates / 4,
          p50: quantile(0.5),
          p95: quantile(0.95),
          max: perSlot[perSlot.length - 1],
          min: perSlot[0],
        },
        perUpdateBatchMs: {
          p50: quantile(0.5) * 4,
          p95: quantile(0.95) * 4,
          mean: totalPackFlushMs / totalUpdates,
        },
        gatePerSlotJsMsMax: 0.05,
        gatePass: quantile(0.5) <= 0.05 && (totalPackFlushMs / totalUpdates / 4) <= 0.05,
        gatePassP95Also: quantile(0.95) <= 0.05,
        measureTextDeltaTotal: samples.reduce((a, s) => a + s.measureTextDelta, 0),
        texSubImage2DDeltaTotal: samples.reduce((a, s) => a + s.texSubImage2DDelta, 0),
        atlasVersionDeltaTotal: samples.reduce((a, s) => a + s.atlasVersionDelta, 0),
        atlasCacheSizeDeltaTotal: samples.reduce((a, s) => a + s.atlasCacheSizeDelta, 0),
        bufferSubData: {
          callsTotal: totalCalls,
          callsPerUpdate: totalCalls / totalUpdates,
          bytesTotal: totalBytes,
          avgBytesPerCall: totalCalls > 0 ? totalBytes / totalCalls : 0,
          avgBytesPerUpdate: totalBytes / totalUpdates,
        },
      };
    },
    applyNegativeShift(shiftPx = 3, slotIndex = 0) {
      const spec = activeSlotSpecs[slotIndex];
      const handle = handleById.get(spec.id);
      const entry = renderer.slots.get(handle);
      if (entry.origX === undefined) entry.origX = spec.x;
      renderer.updateTextSlot(handle, { x: entry.origX + shiftPx });
      return renderer.render();
    },
    restoreSlotX(slotIndex = 0) {
      const spec = activeSlotSpecs[slotIndex];
      const handle = handleById.get(spec.id);
      const entry = renderer.slots.get(handle);
      const baseX = entry.origX !== undefined ? entry.origX : spec.x;
      renderer.updateTextSlot(handle, { x: baseX });
      return renderer.render();
    },
    demonstrateMultiPage: drawMultipageDemoOnPageSplitTest,
    verifyPremultiplyNoBlackFringe,
  };
  window.__textBatch = api;
  document.documentElement.dataset.prototypeReady = '1';
}

try {
  boot();
} catch (error) {
  window.__textBatchError = String(error && error.stack ? error.stack : error);
  document.documentElement.dataset.prototypeError = String(error && error.message ? error.message : error);
  throw error;
}
