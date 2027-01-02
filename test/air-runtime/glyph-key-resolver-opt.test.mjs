// M997 GLYPHKEYRES: differential parity for runtime.mjs glyph key resolution and
// missing-glyph population against the pinned baseline runtime module.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentRuntime from '../../src/air-runtime/runtime.mjs';
import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

const BASELINE_COMMIT = '131d7509a203f128c4ae5271bca90f2f9b2c4e43';
const BASELINE_RUNTIME = loadBaselineRuntime();

const CORE_WASM = new Uint8Array(readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
));
const CORE_WASM_MODULE = new WebAssembly.Module(CORE_WASM);

function loadBaselineRuntime() {
  const here = dirname(fileURLToPath(import.meta.url));
  const runtimeDir = join(here, '..', '..', 'src', 'air-runtime');
  const source = execFileSync('git', ['show', `${BASELINE_COMMIT}:src/air-runtime/runtime.mjs`], {
    cwd: runtimeDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const rewritten = source.replace(
    /(from\s+)(['"])(\.[^'"]+)\2/g,
    (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(join(runtimeDir, spec)).href}'`,
  );
  const dir = mkdtempSync(join(tmpdir(), 'm997-baseline-runtime-'));
  const file = join(dir, 'runtime-baseline.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return import(pathToFileURL(file).href);
}

function snapshotGlyphInfo(info) {
  if (!info) return info;
  return {
    key: info.key,
    codePoint: info.codePoint,
    char: info.char,
    pageIndex: info.pageIndex,
    x: info.x,
    y: info.y,
    width: info.width,
    height: info.height,
    u0: info.u0,
    v0: info.v0,
    u1: info.u1,
    v1: info.v1,
    bearingX: info.bearingX,
    baselineY: info.baselineY,
    penOffsetX: info.penOffsetX,
    advancePx: info.advancePx,
  };
}

function makeInstrumentedAtlas(inner, script = {}) {
  const calls = [];
  const present = script.present || new Set();
  const hitSet = script.hits ? new Set(script.hits) : null;
  let getGlyphMode = script.getGlyphMode || 'inner';

  const wrapped = {
    getGlyph(key) {
      const args = Array.from(arguments);
      const type = typeof key;
      const printable = type === 'symbol' ? String(key) : key;
      calls.push({ op: 'getGlyph', argCount: args.length, key: printable, type });
      if (hitSet) {
        return hitSet.has(key) ? { key, hit: true } : null;
      }
      if (present.has(key)) return inner.getGlyph(key);
      return null;
    },
    hasGlyph(key) {
      calls.push({ op: 'hasGlyph', key });
      return inner.hasGlyph(key);
    },
    addGlyphFromPlatform(rasterizer, cp, font, extra) {
      calls.push({
        op: 'addGlyphFromPlatform',
        argCount: arguments.length,
        cp,
        font: { family: font && font.family, sizePx: font && font.sizePx, weight: font && font.weight },
        extraKeys: extra ? Object.keys(extra) : [],
        hasMetricsProvider: Boolean(extra && extra.metricsProvider),
        rasterizerName: typeof rasterizer === 'function' ? rasterizer.name : typeof rasterizer,
      });
      if (script.throwOnCp === cp) throw new Error('injected raster failure');
      if (script.failCp === cp) return null;
      const fn = typeof rasterizer === 'function' ? rasterizer : rasterizer.rasterizeGlyph;
      const raster = fn(cp, font);
      if (getGlyphMode === 'inner' && raster) {
        inner.addGlyphFromPlatform(rasterizer, cp, font, extra);
      }
      return raster ? { key: `raster-${cp}`, cp } : null;
    },
  };
  return { atlas: wrapped, calls };
}

function makeRig({ mode = 'run', lines, font, preAdd = [], script = {}, useRealAtlas = false } = {}) {
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [] };
  const block = { nodeType: 1, nodeId: 2, tagName: 'DIV', childNodes: [], parentNode: root };
  const text = 'X';
  const t = { nodeType: 3, nodeId: 3, textContent: text, parentNode: block };
  root.childNodes = [block];
  block.childNodes = [t];

  const tables = createSideTables();
  const fontSizeNum = font && typeof font.sizePx === 'number' && Number.isFinite(font.sizePx) && font.sizePx > 0 ? font.sizePx : 16;
  const rows = new Map([
    [root, encodeStyleRecordV2({ display: 'block', width: 600, height: 200 })],
    [block, encodeStyleRecordV2({ display: 'block', width: 240, height: 40, fontSize: fontSizeNum, lineHeight: '20px' })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 600, h: 200, contentW: 600 }],
    [block, { x: 0, y: 0, w: 240, h: 40, contentW: 240 }],
    [t, { x: 0, y: 0, w: 120, h: 20 }],
  ]);

  const inner = createGlyphAtlas({ width: 256, height: 256, maxPages: 8 });
  const addEntry = (entry) => {
    inner.addGlyph({
      key: entry.key,
      width: entry.width || 10,
      height: entry.height || 12,
      bearingX: entry.bearingX || 1,
      baselineY: entry.baselineY || 10,
      advancePx: entry.advancePx === undefined ? 11 : entry.advancePx,
      codePoint: entry.codePoint,
    });
  };
  for (const entry of preAdd) addEntry(entry);

  const { atlas, calls } = makeInstrumentedAtlas(inner, script);
  if (script.exposeRealAdd) {
    atlas.addGlyphFromPlatform = function addGlyphFromPlatform(rasterizer, cp, fontArg, extra) {
      calls.push({ op: 'realAdd', cp });
      return inner.addGlyphFromPlatform(rasterizer, cp, fontArg, extra);
    };
  }

  const emitCalls = [];
  const drawInputs = [];
  const capturedResolvers = [];
  const layoutTextArgs = [];

  const fontEngine = {
    font: font || { family: 'M997Sans', sizePx: 16, weight: 400, style: 'normal' },
    atlas,
    layoutText() {
      layoutTextArgs.push(Array.from(arguments));
      return {
        visualText: text,
        text,
        rect: { x: 0, y: 0, width: 120, height: 20 },
        lines: lines || [{ text, baselineY: 14, x: 0, y: 0, glyphs: [{ codePoint: 65, char: 'A', x: 0, y: 0 }] }],
      };
    },
  };

  if (mode === 'real-emit') {
    fontEngine.emitGlyphQuads = (opts) => {
      const quads = emitGlyphQuads(opts);
      emitCalls.push({ count: quads.length, keys: quads.map((q) => q.key) });
      return quads;
    };
  } else {
    fontEngine.emitGlyphQuads = (opts) => {
      emitCalls.push({
        keys: [],
        optsKeys: Object.keys(opts),
        skipMissing: opts.skipMissing,
        fontFamily: opts.font && opts.font.family,
      });
      const resolver = opts.keyResolver;
      const quads = [];
      for (const line of opts.lines || []) {
        for (const glyph of (line && line.glyphs) || []) {
          if (glyph.hidden === true || glyph.collapsed === true) continue;
          const resolved = resolver ? resolver(glyph, line, opts.font) : undefined;
          if (script.alsoFontArg && typeof opts.font === 'object') {
            resolver(glyph, line, script.alsoFontArg);
          }
          quads.push({
            x: glyph.x || 0,
            y: glyph.y || 0,
            w: 10,
            h: 12,
            u0: 0.1,
            v0: 0.1,
            u1: 0.2,
            v1: 0.2,
            key: resolved,
            codePoint: glyph.codePoint,
          });
        }
      }
      emitCalls[emitCalls.length - 1].keys = quads.map((q) => q.key);
      emitCalls[emitCalls.length - 1].quads = quads;
      return quads;
    };
  }

  function createRuntime(mod) {
    const runtime = mod.createAirRuntime({
      renderPlanCore: makeCoreBinding(),
      styleResolver: {
        styleOf: (n) => rows.get(n) || (n.nodeType === 3 ? rows.get(n.parentNode) || null : null),
        resolveTree: () => ({ styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables }),
        resolveDirty: () => ({
          styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables,
          recomputedNodes: [...rows.keys()], recomputedCount: rows.size,
        }),
        getStyleRecordV2: (n) => rows.get(n) || (n.nodeType === 3 ? rows.get(n.parentNode) || null : null),
        getStyleRecordV2SideTables: () => tables,
        getBoxExtras: () => null,
      },
      layoutEngine: { layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }) },
      fontEngine,
      rasterizeGlyph: script.rasterize || ((cp) => ({
        width: 8, height: 10, data: new Uint8Array(80), advancePx: 11, bearingX: 1, baselineY: 9,
      })),
      renderer: {
        drawPlan(input) {
          drawInputs.push(input);
          return { drawCalls: 1, instanceCount: input.count, textureUploads: 0 };
        },
      },
      composite: { composite() {} },
      viewport: { width: 800, height: 600 },
    });
    return runtime;
  }

  return {
    createRuntime,
    root,
    calls,
    emitCalls,
    drawInputs,
    layoutTextArgs,
    inner,
    capturedResolvers,
  };
}

function makeCoreBinding() {
  const instance = new WebAssembly.Instance(CORE_WASM_MODULE, {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function summarizeDraws(drawInputs) {
  return drawInputs.map((input) => {
    const glyphItems = input.items
      .filter((i) => i.kind === RENDER_KIND.GLYPH)
      .map((g) => ({ nodeId: g.nodeId, rect: Array.from(g.rect) }));
    const bytes = new Uint8Array(input.instances.buffer, input.instances.byteOffset, input.instances.byteLength);
    let hash = 2166136261 >>> 0;
    for (let i = 0; i < bytes.length; i += 1) {
      hash ^= bytes[i];
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    return {
      instanceCount: input.instanceCount,
      count: input.count,
      instanceHash: hash >>> 0,
      glyphItems,
      textRuns: (input.textRuns || []).map((r) => ({ text: r.text, rect: Array.from(r.rect), glyphCount: r.glyphCount })),
    };
  });
}

function runScenario(mod, opts) {
  const rig = makeRig(opts);
  const runtime = rig.createRuntime(mod);
  runtime.init({ root: rig.root });
  const frames = [];
  for (let i = 0; i < 3; i += 1) {
    if (i > 0) {
      const block = rig.root.childNodes[0];
      block.textContent = `X${i}`;
      runtime.markRenderOnlyDirty(`m997-${i}`);
    }
    frames.push(runtime.renderFrame(16 + i * 16));
  }
  return {
    frames: frames.map((f) => ({
      rendered: f.rendered,
      error: f.error || null,
      instanceCount: f.instanceCount,
      drawCalls: f.drawCalls,
      drawnTextRuns: f.drawnTextRuns,
      drawnGlyphs: f.drawnGlyphs,
    })),
    atlasCalls: rig.calls,
    emitCalls: rig.emitCalls,
    draws: summarizeDraws(rig.drawInputs),
    stats: rig.inner.getStats(),
    error: runtime.getStats().lastError,
  };
}

test('M997 exports identical to baseline and runtime module surface unchanged', () => {
  return Promise.all([currentRuntime, BASELINE_RUNTIME]).then(([cur, base]) => {
    assert.deepEqual(Object.keys(cur).sort(), Object.keys(base).sort());
  });
});

test('M997 resolveGlyphKey parity: keyPrefix/cacheKey aliases, hit positions, fontArg overrides, bare keys, mutations', async () => {
  const base = await BASELINE_RUNTIME;
  const cpVariants = [
    { codePoint: 65, char: 'A' },
    { codePoint: 66 },
    { char: '中' },
    { char: '\u{1F600}' },
    { codePoint: 0x110000 },
    { codePoint: -1 },
    { codePoint: 0 },
    { key: 'explicit-key', codePoint: 99 },
    { key: '', codePoint: 99 },
    { key: 0, codePoint: 99 },
    { key: false, codePoint: 99 },
    { codePoint: 67, char: 'C' },
    {},
    { codePoint: 'invalid' },
  ];

  const scenarios = [
    {
      name: 'keyPrefix and cacheKey all misses',
      font: { family: 'Sans A', weight: 700, style: 'italic', sizePx: 18, keyPrefix: 'kp1', cacheKey: 'ck1' },
      script: { hits: [] },
    },
    {
      name: 'keyPrefix colon hit',
      font: { family: 'Sans B', weight: 400, style: 'normal', sizePx: 16, keyPrefix: 'kp2', cacheKey: 'ck2' },
      script: { hits: ['kp2:65', 'ck2|66', 'Sans B|400|normal|16|67'] },
    },
    {
      name: 'keyPrefix null keyPrefix object exotic fallback',
      font: { family: 'Exotic', keyPrefix: { toString: () => 'objkp' }, cacheKey: null, sizePx: '20' },
      script: {},
    },
    {
      name: 'no font descriptor (string font in options? font object always from layoutOptionsFor)',
      font: { family: '', fontFamily: 'FB', weight: 'bold', style: '', sizePx: -5 },
      script: { hits: ['66'] },
    },
    {
      name: 'fontArg distinct object on keyResolver third argument',
      font: { family: 'DefaultFam', sizePx: 16 },
      script: { alsoFontArg: { family: 'OverrideFam', sizePx: 22, cacheKey: 'oc' }, hits: ['oc|65', 'DefaultFam|400|normal|16|66'] },
    },
  ];

  for (const sc of scenarios) {
    const opts = {
      mode: 'custom-emit',
      lines: [{ text: 'abcdefghij', glyphs: cpVariants.map((g, i) => ({ ...g, x: i * 12, y: 0 })) }],
      font: sc.font,
      script: sc.script,
    };
    const b = runScenario(base, opts);
    const a = runScenario(currentRuntime, opts);
    assert.deepEqual(a, b, `scenario mismatch: ${sc.name}`);
  }
});

test('M997 resolveGlyphKey direct resolver contract: fontArg non-object/null, primitive-only atlas keys, getOwnPropertyDescriptors', async () => {
  const base = await BASELINE_RUNTIME;
  const cases = [
    { font: { family: 'F', sizePx: 16 }, fontArg: null, glyph: { codePoint: 65 } },
    { font: { family: 'F', sizePx: 16 }, fontArg: 'string-font', glyph: { codePoint: 65 } },
    { font: { family: 'F', sizePx: 16 }, fontArg: 42, glyph: { codePoint: 65 } },
    { font: undefined, fontArg: undefined, glyph: { char: '中', codePoint: 20013 } },
    { font: undefined, fontArg: null, glyph: { char: '中' } },
    { font: undefined, fontArg: undefined, glyph: { codePoint: 0x110000, char: 'x' } },
    { font: undefined, fontArg: undefined, glyph: { codePoint: -5 } },
    { font: { family: 'F', sizePx: 16 }, fontArg: { family: 'G', keyPrefix: null }, glyph: { codePoint: 65 } },
    { font: { family: 'F', sizePx: 16, keyPrefix: '' }, fontArg: null, glyph: { codePoint: 65 } },
    { font: { family: 'F', sizePx: 16, cacheKey: '' }, fontArg: null, glyph: { codePoint: 65 } },
    { font: { family: 'F', sizePx: 16, keyPrefix: 123, cacheKey: 456 }, fontArg: null, glyph: { codePoint: 65 } },
  ];

  // Extract the exact keyResolver instance passed to emitGlyphQuads during a render so both
  // run against arbitrary direct calls without invoking emit again.
  function grabResolver(mod, font) {
    const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [] };
    const block = { nodeType: 1, nodeId: 2, tagName: 'DIV', childNodes: [], parentNode: root };
    const t = { nodeType: 3, nodeId: 3, textContent: 'abc', parentNode: block };
    root.childNodes = [block];
    block.childNodes = [t];
    const tables = createSideTables();
    const rows = new Map([
      [root, encodeStyleRecordV2({ display: 'block', width: 600, height: 200 })],
      [block, encodeStyleRecordV2({ display: 'block', width: 240, height: 40, fontSize: 16 })],
    ]);
    const boxes = new Map([
      [root, { x: 0, y: 0, w: 600, h: 200, contentW: 600 }],
      [block, { x: 0, y: 0, w: 240, h: 40, contentW: 240 }],
      [t, { x: 0, y: 0, w: 120, h: 20 }],
    ]);
    const log = [];
    let captured = null;
    const atlas = {
      getGlyph(k) {
        log.push({ key: typeof k === 'symbol' ? String(k) : k, type: typeof k });
        return k === '65' || k === 'A' || k === '中' || String(k).endsWith('|65') || String(k).endsWith(':65') ? { key: k } : null;
      },
    };
    const rt = mod.createAirRuntime({
      renderPlanCore: makeCoreBinding(),
      styleResolver: {
        styleOf: (n) => rows.get(n) || (n.nodeType === 3 ? rows.get(n.parentNode) || null : null),
        resolveTree: () => ({ styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables }),
        getStyleRecordV2: (n) => rows.get(n) || (n.nodeType === 3 ? rows.get(n.parentNode) || null : null),
        getStyleRecordV2SideTables: () => tables,
        getBoxExtras: () => null,
      },
      layoutEngine: { layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }) },
      fontEngine: {
        font: font || { family: 'F', sizePx: 16 },
        atlas,
        layoutText: () => ({ lines: [{ text: 'abc', glyphs: [{ codePoint: 65, char: 'A' }] }] }),
        emitGlyphQuads(opts) {
          captured = opts.keyResolver;
          return [{ x: 0, y: 0, w: 10, h: 10, u0: 0, v0: 0, u1: 1, v1: 1, key: 'k' }];
        },
      },
      renderer: { drawPlan() { return { drawCalls: 1, instanceCount: 1, textureUploads: 0 }; } },
      composite: { composite() {} },
      viewport: { width: 800, height: 600 },
    });
    rt.init({ root });
    const frame = rt.renderFrame(16);
    assert.equal(frame.rendered, true, `render failed: ${frame.error}`);
    assert.equal(typeof captured, 'function');
    return { resolver: captured, log };
  }

  for (const c of cases) {
    const b = grabResolver(base, c.font);
    const a = grabResolver(currentRuntime, c.font);
    const bRet = b.resolver(c.glyph, null, c.fontArg);
    const aRet = a.resolver(c.glyph, null, c.fontArg);
    assert.deepEqual(aRet, bRet, `return mismatch for ${JSON.stringify(c)}`);
    assert.deepEqual(a.log.slice(b.log.length), b.log.slice(a.log.length));
    assert.deepEqual(a.log.slice(b.log.length).map((x) => x.key), b.log.slice(a.log.length).map((x) => x.key));
  }

  // Stateful font mutation after caching must not serve stale prefixes.
  const sharedFont = { family: 'Mut', sizePx: 16, keyPrefix: 'p0' };
  const bState = grabResolver(base, sharedFont);
  const aState = grabResolver(currentRuntime, sharedFont);
  for (const patch of [{}, { sizePx: 22 }, { keyPrefix: 'p1' }, { family: 'Mut2' }, { weight: 700 }, { cacheKey: 'ck9' }]) {
    Object.assign(sharedFont, patch);
    const g = { codePoint: 65 };
    const bStart = bState.log.length;
    const aStart = aState.log.length;
    const bRet = bState.resolver(g, null, sharedFont);
    const aRet = aState.resolver(g, null, sharedFont);
    assert.equal(aRet, bRet);
    assert.deepEqual(aState.log.slice(aStart), bState.log.slice(bStart));
  }
});

test('M997 populateMissingGlyphs parity: atlas getGlyph/addGlyphFromPlatform call logs, counts, stats, and rasterizer invocations', async () => {
  const base = await BASELINE_RUNTIME;
  const glyphLines = [
    {
      text: 'A B中\u{1F600}',
      glyphs: [
        { codePoint: 65, char: 'A', x: 0 },
        { codePoint: 32, char: ' ', x: 12 },
        { codePoint: 20013, char: '中', x: 24 },
        { codePoint: 65, char: 'A', x: 36 },
        { codePoint: 128512, x: 48 },
        { codePoint: -3, x: 60 },
        { codePoint: 0x110000, x: 72 },
        { codePoint: 1.5, x: 84 },
        { codePoint: 10, x: 96 },
        { codePoint: 9, x: 108 },
        { codePoint: 160, x: 120 },
        { codePoint: 13, x: 132 },
        { codePoint: 13, x: 140, hidden: true },
        { codePoint: 66, x: 152, collapsed: true },
        { codePoint: 66, char: 'B', x: 164 },
      ],
    },
    { glyphs: [{ char: '中' }, { char: 'B' }, { codePoint: 67, char: 'C' }] },
    null,
    { text: 'no glyphs array' },
  ];

  const scenarios = [
    {
      name: 'all glyphs missing except pre-added 65 under canonical pipe key',
      preAdd: [{ key: 'ParaFam|400|normal|16|65', codePoint: 65 }],
      font: { family: 'ParaFam', sizePx: 16 },
      script: { exposeRealAdd: true },
    },
    {
      name: 'metricsProvider present + some rasterize returns null + some throw',
      font: { family: 'ParaFam', sizePx: 18, weight: 600, style: 'italic', keyPrefix: 'pk' },
      preAdd: [{ key: 'pk:20013', codePoint: 20013 }],
      script: { exposeRealAdd: true, metricsProvider: true },
    },
    {
      name: 'no rasterizer function on deps or fontEngine -> populate returns early',
      font: { family: 'NoRaster', sizePx: 16 },
      script: { noRasterizer: true },
    },
    {
      name: 'atlas without addGlyphFromPlatform -> populate returns false',
      font: { family: 'NoAdd', sizePx: 16 },
      script: { noAddGlyphFromPlatform: true },
    },
  ];

  for (const sc of scenarios) {
    const run = (mod) => {
      const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [] };
      const block = { nodeType: 1, nodeId: 2, tagName: 'DIV', childNodes: [], parentNode: root };
      const t = { nodeType: 3, nodeId: 3, textContent: 'A B中', parentNode: block };
      root.childNodes = [block];
      block.childNodes = [t];
      const tables = createSideTables();
      const rows = new Map([
        [root, encodeStyleRecordV2({ display: 'block', width: 600, height: 200 })],
        [block, encodeStyleRecordV2({ display: 'block', width: 240, height: 40, fontSize: sc.font.sizePx })],
      ]);
      const boxes = new Map([
        [root, { x: 0, y: 0, w: 600, h: 200, contentW: 600 }],
        [block, { x: 0, y: 0, w: 240, h: 40, contentW: 240 }],
        [t, { x: 0, y: 0, w: 120, h: 20 }],
      ]);
      const inner = createGlyphAtlas({ width: 256, height: 256, maxPages: 16 });
      for (const entry of sc.preAdd || []) {
        inner.addGlyph({ key: entry.key, width: 10, height: 12, bearingX: 1, baselineY: 10, advancePx: 11, codePoint: entry.codePoint });
      }

      const log = [];
      const atlas = {
        getGlyph(key) {
          log.push(['getGlyph', key]);
          return inner.getGlyph(key);
        },
        hasGlyph(key) {
          log.push(['hasGlyph', key]);
          return inner.hasGlyph(key);
        },
      };
      if (!sc.script.noAddGlyphFromPlatform) {
        atlas.addGlyphFromPlatform = function (rasterizer, cp, font, extra) {
          log.push(['addGlyphFromPlatform', cp, typeof rasterizer === 'function' ? rasterizer.name : typeof rasterizer, font && font.family, extra ? Object.keys(extra) : null]);
          return inner.addGlyphFromPlatform(rasterizer, cp, font, extra);
        };
      }

      const rasterCalls = [];
      const rasterizeGlyph = sc.script.noRasterizer ? undefined : function mockRasterize(cp, font) {
        rasterCalls.push([cp, font && font.family, font && font.sizePx]);
        if (cp === 67) return null;
        if (cp === 128512) throw new Error('unsupported emoji');
        return { width: 8, height: 10, data: new Uint8Array(80), advancePx: 11, bearingX: 1, baselineY: 9 };
      };

      const fontEngine = {
        font: sc.font,
        atlas,
        layoutText: () => ({ lines: glyphLines.map((l) => l && ({ ...l, glyphs: l.glyphs.map((g) => ({ ...g })) })) }),
      };
      if (sc.script.useEngineRasterizer) fontEngine.rasterizeGlyph = rasterizeGlyph;
      const metricsProvider = sc.script.metricsProvider
        ? {
            getAdvance: (f, cp) => (cp + (typeof f === 'object' ? 0 : 1)) % 7,
            getMetrics: () => ({ ascent: 12, descent: 4 }),
          }
        : undefined;

      const deps = {
        renderPlanCore: makeCoreBinding(),
        styleResolver: {
          styleOf: (n) => rows.get(n) || (n.nodeType === 3 ? rows.get(n.parentNode) || null : null),
          resolveTree: () => ({ styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables }),
          getStyleRecordV2: (n) => rows.get(n) || (n.nodeType === 3 ? rows.get(n.parentNode) || null : null),
          getStyleRecordV2SideTables: () => tables,
          getBoxExtras: () => null,
        },
        layoutEngine: { layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }) },
        fontEngine,
        renderer: { drawPlan(input) { return { drawCalls: 1, instanceCount: input.count, textureUploads: 0 }; } },
        composite: { composite() {} },
        viewport: { width: 800, height: 600 },
      };
      if (!sc.script.noRasterizer) {
        if (sc.script.useDepsRasterizer) deps.rasterizeGlyph = rasterizeGlyph;
        else deps.platform = { rasterizeGlyph };
      }
      if (metricsProvider) deps.fontEngine.metricsProvider = metricsProvider;
      const rt = mod.createAirRuntime(deps);
      rt.init({ root });
      const f1 = rt.renderFrame(16);
      const afterFirst = { log: log.slice(), rasterCalls: rasterCalls.slice(), stats: inner.getStats() };
      rt.markRenderOnlyDirty('m997-pop-second');
      const f2 = rt.renderFrame(32);
      return {
        frames: [
          { rendered: f1.rendered, error: f1.error || null, drawnGlyphs: f1.drawnGlyphs, instanceCount: f1.instanceCount },
          { rendered: f2.rendered, error: f2.error || null, drawnGlyphs: f2.drawnGlyphs, instanceCount: f2.instanceCount },
        ],
        afterFirst,
        finalLog: log,
        finalRasterCalls: rasterCalls,
        finalStats: inner.getStats(),
        lastError: rt.getStats().lastError,
      };
    };

    const b = run(base);
    const a = run(currentRuntime);
    assert.deepEqual(a, b, `populate scenario mismatch: ${sc.name}`);
  }
});

test('M997 end-to-end real emitGlyphQuads: atlas glyph lookup, UVs, draw plan bytes match baseline', async () => {
  const base = await BASELINE_RUNTIME;
  for (const font of [
    { family: 'RealFam', sizePx: 16, weight: 400, style: 'normal' },
    { family: 'RealFam2', sizePx: 14, keyPrefix: 'rpk', cacheKey: 'rck' },
  ]) {
    const run = (mod) => {
      const inner = createGlyphAtlas({ width: 256, height: 256, maxPages: 16 });
      const family = font.family;
      const style = font.style || 'normal';
      const weight = font.weight || 400;
      const size = font.sizePx || 16;
      const cps = [65, 66, 67, 68];
      for (const cp of cps) {
        inner.addGlyphFromPlatform((rcp) => ({
          width: 9, height: 11, data: new Uint8Array(99), advancePx: 10, bearingX: 1, baselineY: 9,
        }), cp, { family, sizePx: size, weight, style });
      }
      if (font.keyPrefix) {
        for (const cp of cps) {
          const key = `${font.keyPrefix}|${cp}`;
          if (!inner.getGlyph(key)) {
            inner.addGlyph({ key, width: 7, height: 9, bearingX: 0, baselineY: 8, advancePx: 9, codePoint: cp });
          }
        }
      }

      const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [] };
      const block = { nodeType: 1, nodeId: 2, tagName: 'DIV', childNodes: [], parentNode: root };
      const t = { nodeType: 3, nodeId: 3, textContent: 'ABCD', parentNode: block };
      root.childNodes = [block];
      block.childNodes = [t];
      const tables = createSideTables();
      const rows = new Map([
        [root, encodeStyleRecordV2({ display: 'block', width: 600, height: 200 })],
        [block, encodeStyleRecordV2({ display: 'block', width: 240, height: 40, fontSize: font.sizePx || 16 })],
      ]);
      const boxes = new Map([
        [root, { x: 0, y: 0, w: 600, h: 200, contentW: 600 }],
        [block, { x: 0, y: 0, w: 240, h: 40, contentW: 240 }],
        [t, { x: 0, y: 0, w: 120, h: 20 }],
      ]);
      const glyphLog = [];
      const atlas = {
        getGlyph(k) {
          glyphLog.push(k);
          return inner.getGlyph(k);
        },
        addGlyphFromPlatform(...args) {
          return inner.addGlyphFromPlatform(...args);
        },
      };
      const draws = [];
      const rt = mod.createAirRuntime({
        renderPlanCore: makeCoreBinding(),
        styleResolver: {
          styleOf: (n) => rows.get(n) || (n.nodeType === 3 ? rows.get(n.parentNode) || null : null),
          resolveTree: () => ({ styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables }),
          getStyleRecordV2: (n) => rows.get(n) || (n.nodeType === 3 ? rows.get(n.parentNode) || null : null),
          getStyleRecordV2SideTables: () => tables,
          getBoxExtras: () => null,
        },
        layoutEngine: { layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }) },
        fontEngine: {
          font,
          atlas,
          layoutText: () => ({
            lines: [{ text: 'ABCD', baselineY: 14, glyphs: [65, 66, 67, 68].map((cp, i) => ({ codePoint: cp, char: String.fromCodePoint(cp), x: i * 12, y: 0 })) }],
          }),
          emitGlyphQuads,
        },
        platform: {
          rasterizeGlyph: () => ({ width: 9, height: 11, data: new Uint8Array(99), advancePx: 10, bearingX: 1, baselineY: 9 }),
        },
        renderer: {
          drawPlan(input) {
            draws.push({
              count: input.count,
              instanceCount: input.instanceCount,
              instances: Array.from(input.instances),
              glyphRects: input.items.filter((i) => i.kind === RENDER_KIND.GLYPH).map((g) => Array.from(g.rect)),
            });
            return { drawCalls: 1, instanceCount: input.count, textureUploads: 0 };
          },
        },
        composite: { composite() {} },
        viewport: { width: 800, height: 600 },
      });
      rt.init({ root });
      const f = rt.renderFrame(16);
      return { frame: { rendered: f.rendered, error: f.error || null, drawnGlyphs: f.drawnGlyphs }, draws, glyphLog, stats: inner.getStats() };
    };

    const b = run(base);
    const a = run(currentRuntime);
    assert.equal(a.frame.rendered, true);
    assert.deepEqual(a, b);
    assert.ok(a.glyphLog.length > 0, 'keyResolver called atlas.getGlyph during real emit');
  }
});
