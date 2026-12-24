import { parseCssFilterChain } from '__TYPORA_ROOT__/src/gl/renderer.js';
import { styleFor, buildRequest } from '__TYPORA_ROOT__/src/layout/rust-backend.js';
import { styleSignature, createWasmKernel } from '__TYPORA_ROOT__/src/layout/wasm-kernel.js';
import { createGlyphAtlas } from '__TYPORA_ROOT__/src/text/glyphs.js';
import { createTextRegistry, viewportBitsOf } from '__TYPORA_ROOT__/src/layout/text-registry.js';

export async function runEngineProbes(config = {}) {
  const out = {};

  out.filterChain = (() => {
    const probe = (s) => {
      try { return parseCssFilterChain(s); } catch (e) { return { error: String(e && e.message || e) }; }
    };
    return {
      dropShadow: probe('drop-shadow(0 10px 4px rgba(0, 0, 0, 0.9))'),
      blur: probe('blur(6px)'),
      mixed: probe('drop-shadow(0 10px 4px rgba(0,0,0,0.9)) grayscale(50%)'),
      brightness: probe('brightness(1.8)'),
    };
  })();

  out.layoutKeys = (() => {
    const base = { fontSize: '20px', fontFamily: 'sans-serif', wordSpacing: '12px', fontStretch: 'condensed', opacity: 0.5, zIndex: 5 };
    const sA = styleFor({ ...base, opacity: 0.5, zIndex: 1 });
    const sB = styleFor({ ...base, opacity: 0.9, zIndex: 9 });
    return {
      wordSpacingInStyleFor: Object.prototype.hasOwnProperty.call(sA, 'wordSpacing') ? sA.wordSpacing : null,
      fontStretchInStyleFor: Object.prototype.hasOwnProperty.call(sA, 'fontStretch') ? sA.fontStretch : null,
      opacityInStyleFor: Object.prototype.hasOwnProperty.call(sA, 'opacity'),
      zIndexInStyleFor: Object.prototype.hasOwnProperty.call(sA, 'zIndex'),
      styleSigChangesOnOpacityOrZIndexOnly: styleSignature(sA) !== styleSignature(sB),
      styleSigA: styleSignature(sA),
      styleSigB: styleSignature(sB),
    };
  })();

  out.templateStats = { skipped: 'no wasmUrl' };
  if (config.wasmUrl) {
    try {
      const resp = await fetch(config.wasmUrl);
      const bytes = await resp.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes, {});
      const vp = { width: 800, height: 700, dpr: 1 };
      const textRegistry = createTextRegistry({ viewportBits: viewportBitsOf(vp) });
      const kernel = createWasmKernel(instance.exports, { textRegistry, getMetricsRev: () => 0 });
      const treeKey = 'm33-a8-probe-tree';
      const leaf = { tag: 'span', tagName: 'SPAN', nodeType: 1, _idx: 0, text: '0', style: { fontSize: '20px' }, children: [], childNodes: [] };
      const parent = { tag: 'div', tagName: 'DIV', nodeType: 1, _idx: 1, style: { width: '400px', fontSize: '20px' }, children: [leaf], childNodes: [leaf] };
      const measure = () => ({ width: 100, ascent: 15, descent: 4, strutAscent: 15, normalLineHeight: 20 });
      const opts = {
        rootFontSize: 16, measure,
        advances: (style, text) => Array.from(String(text || '')).map(() => 10),
        styleOf: (n) => n.style || {},
        firstLineStyleOf: () => null,
        stableKeys: true,
        nodeKey: (n) => (n === leaf ? 'k_leaf' : 'k_root'),
      };
      const fullReq = buildRequest(parent, vp, opts);
      const initDetail = {};
      kernel.layoutDelta({ tree: treeKey, viewport: vp, reset: true, remove: [], upsert: fullReq.nodes }, initDetail);

      const deltas = [];
      for (let i = 1; i <= 12; i += 1) {
        leaf.text = 'counter-' + i;
        const one = buildRequest(leaf, vp, { ...opts, shallow: true, rootParentKey: 'k_root', rootOrderIndex: 0, rootApplyPath: fullReq.nodes[1] && fullReq.nodes[1].applyPath || undefined });
        const entry = one.nodes[0];
        const detail = {};
        const res = kernel.layoutDelta({ tree: treeKey, viewport: vp, reset: false, remove: [], upsert: [entry] }, detail);
        deltas.push({
          i,
          upsertCount: 1,
          responseDelta: res && res.delta,
          templateEntries: detail.templateEntries,
          templateHits: detail.templateHits,
          templateMisses: detail.templateMisses,
          opsPrepMs: detail.opsPrepMs,
          kernelCalls: detail.kernelCalls,
          hasStyleSigDetail: detail.styleSigCalls,
        });
      }
      out.templateStats = {
        kernelV2Available: kernel.kernelV2Available === true,
        fullInitTemplateEntries: initDetail.templateEntries ?? null,
        getTemplateStats: kernel.getTemplateStats(),
        oneUpsertDeltas: deltas,
        maxTemplateEntriesAcross12OneUpsertDeltas: Math.max(...deltas.map((d) => Number(d.templateEntries) || 0)),
        sumTemplateHitsAcross12OneUpsertDeltas: deltas.reduce((a, d) => a + (Number(d.templateHits) || 0), 0),
        sumTemplateMissesAcross12OneUpsertDeltas: deltas.reduce((a, d) => a + (Number(d.templateMisses) || 0), 0),
        kernelCallsSum: deltas.reduce((a, d) => a + (Number(d.kernelCalls) || 0), 0),
      };
    } catch (e) {
      out.templateStats = { error: String(e && e.stack || e) };
    }
  }

  out.deckOps8Instrumented = { skipped: !config.instrumentedModuleUrl };
  if (config.instrumentedModuleUrl && config.wasmUrl) {
    try {
      const mod = await import(config.instrumentedModuleUrl);
      const resp = await fetch(config.wasmUrl);
      const { instance } = await WebAssembly.instantiate(await resp.arrayBuffer(), {});
      const vp = { width: 800, height: 700, dpr: 1 };
      const textRegistry = createTextRegistry({ viewportBits: viewportBitsOf(vp) });
      const kernel = mod.createWasmKernel(instance.exports, { textRegistry, getMetricsRev: () => 0 });
      const treeKey = 'm33-a8-instr-' + Date.now();
      const leaf = { tag: 'span', tagName: 'SPAN', nodeType: 1, text: '0', style: { fontSize: '20px' }, children: [], childNodes: [] };
      const parent = { tag: 'div', tagName: 'DIV', nodeType: 1, style: { width: '400px', fontSize: '20px' }, children: [leaf], childNodes: [leaf] };
      const opts = {
        rootFontSize: 16,
        measure: () => ({ width: 100, ascent: 15, descent: 4, strutAscent: 15, normalLineHeight: 20 }),
        advances: (style, text) => Array.from(String(text || '')).map(() => 10),
        styleOf: (n) => n.style || {}, firstLineStyleOf: () => null,
        stableKeys: true, nodeKey: (n) => (n === leaf ? 'ik_leaf' : 'ik_root'),
      };
      const br = mod.buildRequest || buildRequest;
      const fullReq = br(parent, vp, opts);
      kernel.layoutDelta({ tree: treeKey, viewport: vp, reset: true, remove: [], upsert: fullReq.nodes }, {});
      globalThis.__m33DeckOps8Counters = { fastPathCalls: 0, templateReadyCalls: 0, fastPathNonNullReturns: 0, templateNotReadyReturns: 0 };
      for (let i = 1; i <= 15; i += 1) {
        leaf.text = 'v' + i;
        const one = br(leaf, vp, { ...opts, shallow: true, rootParentKey: 'ik_root', rootOrderIndex: 0 });
        const detail = {};
        kernel.layoutDelta({ tree: treeKey, viewport: vp, reset: false, remove: [], upsert: [one.nodes[0]] }, detail);
      }
      out.deckOps8Instrumented = { ...(globalThis.__m33DeckOps8Counters || {}), note: '插桩仅在临时目录副本 wasm-kernel.js 计数器上执行，原始 typora-wt-audit 未修改' };
    } catch (e) {
      out.deckOps8Instrumented = { error: String(e && e.stack || e) };
    }
  }

  out.fontAtlas = { skipped: !config.fontUrlA || !config.fontUrlB };
  if (config.fontUrlA && config.fontUrlB && typeof FontFace === 'function' && document.fonts) {
    try {
      const family = 'M33LateFontProbe';
      const fontStr = `32px "${family}"`;
      const sample = 'Hello 12345 World';
      const hostCanvas = document.createElement('canvas');
      hostCanvas.width = 64; hostCanvas.height = 64;
      const hctx = hostCanvas.getContext('2d');
      const measureFreshHost = () => {
        hctx.font = '10px sans-serif';
        hctx.font = fontStr;
        return hctx.measureText(sample).width;
      };

      const faceA = new FontFace(family, `url("${config.fontUrlA}")`);
      await faceA.load();
      document.fonts.add(faceA);
      await document.fonts.load(fontStr, sample);
      const hostWidthA = measureFreshHost();

      const atlas = createGlyphAtlas({ page: 256, rasterScale: 1 });
      const atlasBefore = atlas.measure(fontStr, '0px', sample);
      const metricBefore = atlas.metrics(fontStr, '0px');
      const atlasSizeBeforeReset = atlas.size;

      document.fonts.delete(faceA);
      const faceB = new FontFace(family, `url("${config.fontUrlB}")`);
      await faceB.load();
      document.fonts.add(faceB);
      await document.fonts.load(fontStr, sample);
      const hostWidthB = measureFreshHost();

      const atlasAfterFontSwapBeforeReset = atlas.measure(fontStr, '0px', sample);
      atlas.reset();
      const atlasAfterReset = atlas.measure(fontStr, '0px', sample);
      const metricAfterReset = atlas.metrics(fontStr, '0px');

      document.fonts.delete(faceB);
      out.fontAtlas = {
        fontFamilyStringUnchanged: fontStr,
        hostWidthWithFontA: Math.round(hostWidthA * 100) / 100,
        hostWidthWithFontB: Math.round(hostWidthB * 100) / 100,
        hostFontActuallyChanged: Math.abs(hostWidthA - hostWidthB) > 1,
        atlasWidthBeforeSwap: Math.round(atlasBefore * 100) / 100,
        atlasWidthAfterFontSwapBeforeReset: Math.round(atlasAfterFontSwapBeforeReset * 100) / 100,
        atlasWidthAfterReset: Math.round(atlasAfterReset * 100) / 100,
        widthCacheStaleAfterFontSwap: Math.abs(atlasAfterFontSwapBeforeReset - hostWidthB) > 1,
        widthCacheStaleEvenAfterAtlasReset: Math.abs(atlasAfterReset - hostWidthB) > 1,
        metricCacheSameObjectAfterReset: metricBefore === metricAfterReset,
        atlasCellSizeBeforeReset: atlasSizeBeforeReset,
      };
    } catch (e) {
      out.fontAtlas = { error: String(e && e.message || e) };
    }
  }

  return out;
}

window.__runEngineProbes = runEngineProbes;
export default { runEngineProbes };
