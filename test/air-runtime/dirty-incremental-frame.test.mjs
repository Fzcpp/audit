// M1493: dirty-scoped runtime style and layout convergence on the kernel-only
// ADR-033 final form.
//
// Pure Node only (no browser tooling): a real air-assembly document running on
// the committed ABI 5 unified core (`crates/audit-core/dist/audit_core.wasm`
// via `CORE_WASM_RELATIVE_PATH`: kernel style resolver + kernel layout + kernel
// render-plan staging; no JS fallbacks) renders a ~290-node virtual tree on a
// fake host platform. Every dirty-incremental frame is checked against a fresh
// full recompute oracle built from the serialized live doc state: every
// laid-out node box and every drawn plan item rect/color and text run must
// match. Operation counts (kernel `air_style_resolve` passes, StyleRecord v2
// row recompute diffs, layoutTree invocations, plan builds) are asserted
// deterministically — never with wall-clock thresholds.
//
// Kernel-only dirty contract pinned here:
//   - the kernel style facade has no incremental dirty ABI: `resolveDirty`
//     re-resolves the full tree and derives `recomputedNodes` from the 128-word
//     StyleRecord v2 row diff, so a single-node style change reports exactly
//     one recomputed row;
//   - the frozen kernel resolver view exposes no `_lookupSideEntry`
//     introspection, so the runtime cannot prove a paint-only frame and runs a
//     conservative layout pass on every dirty frame (paint-only geometry still
//     stays bit-identical);
//   - clean idle frames perform zero kernel resolves, layouts and plan builds;
//   - render-only frames reuse the cached plan without style resolve or layout.
import '../air-layout/wasm-default.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import {
  CORE_ABI_VERSION,
  CORE_FUNCTION_EXPORT_COUNT,
  CORE_WASM_RELATIVE_PATH,
  loadCoreWasm,
} from '../../src/air-kernel-core/core-loader.mjs';

const EPS = 1e-6;
const DEFAULT_VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });
const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const CORE_WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL(`../../${CORE_WASM_RELATIVE_PATH}`, import.meta.url)),
);

// M228/M273/M287: the assembly no longer compiles CSS text at runtime and no
// longer falls back to the deleted 0.5em metrics heuristic. Tests bake their
// stylesheets offline into the APR1 rule table and supply a baked FAF1
// FontAsset (0.5em advances, mirroring the legacy geometry) covering the code
// points in their markup. Loaded with dynamic import() so the air-runtime test
// static import allowlist (node: and ../../src/<module>/ specifiers) stays
// untouched.
const { bakeCssTextsToPrecompiledTable } = await import('../../tools/air-compiler/bake-rules.mjs');
const { encodeFontAsset } = await import('../../src/air-font/font-asset.mjs');

const TEST_FONT_ASSET_CACHE = new Map();
function testFontAssetFor(sources) {
  const seen = new Set();
  for (let cp = 0x20; cp <= 0x7e; cp += 1) seen.add(cp);
  const addString = (value) => {
    if (typeof value !== 'string') return;
    for (const ch of value) {
      const cp = ch.codePointAt(0);
      if (!Number.isInteger(cp) || cp < 0x20 || (cp >= 0xd800 && cp <= 0xdfff)) continue;
      seen.add(cp);
    }
  };
  for (const source of sources) {
    if (Array.isArray(source)) {
      for (const item of source) addString(item);
    } else {
      addString(source);
    }
  }
  const codePoints = Array.from(seen).sort((a, b) => a - b);
  const key = codePoints.join(',');
  let bytes = TEST_FONT_ASSET_CACHE.get(key);
  if (!bytes) {
    bytes = encodeFontAsset({
      version: 2,
      unitsPerEm: 1000,
      fontSizePx: 1000,
      ascenderUnits: 800,
      descenderUnits: 200,
      lineGapUnits: 0,
      faceIndex: 0,
      fontHash: 0x05ec1735,
      codePoints,
      advancesUnits: codePoints.map(() => 500),
    });
    TEST_FONT_ASSET_CACHE.set(key, bytes);
  }
  return bytes;
}

// Base stylesheet: class/type/descendant selectors only (no sibling combinators,
// no :has, no pseudo-elements) so paint-only inline style changes stay
// layout-neutral while still exercising the kernel dirty path.
const BASE_CSS = `
.root { display: flex; flex-direction: column; width: 100%; }
.list { display: flex; flex-direction: column; width: 100%; }
.card { display: flex; flex-direction: column; padding: 4px; margin-bottom: 4px; width: 100%; background-color: #102030; }
.row { display: flex; flex-direction: row; gap: 4px; width: 100%; }
.label { color: #eeeeee; font-size: 14px; width: 60%; white-space: nowrap; }
.badge { color: #ffff00; font-size: 12px; width: 20%; }
.card.wide { width: 500px; }
.card.alert .badge { color: #ff0000; }
.card.huge .label { font-size: 28px; line-height: 34px; }
`;

const WRAP_CSS = `
.root { display: flex; flex-direction: column; width: 200px; }
.card { display: block; padding: 2px; width: 120px; }
.label { display: block; width: 120px; color: #eeeeee; font-size: 14px; white-space: normal; }
.badge { display: block; width: 40px; height: 16px; background-color: #00ff88; }
`;

const SIBLING_CSS = `
.row { display: flex; flex-direction: row; width: 800px; }
.sib-label { display: block; width: 120px; height: 16px; color: #ffffff; }
.sib-badge { display: block; width: 40px; height: 16px; color: #ffff00; }
.sib-label.on + .sib-badge { width: 110px; color: #ff00ff; }
`;

const HAS_CSS = `
.list { display: flex; flex-direction: column; width: 600px; }
.has-card { display: flex; flex-direction: column; box-sizing: border-box; width: 200px; padding: 2px; background-color: #101010; }
.has-badge { display: block; width: 30px; height: 16px; background-color: #00ffff; }
.has-card:has(.hot) { width: 320px; }
.has-card:has(.hot) .has-badge { width: 80px; }
`;

const PSEUDO_CSS = `
.list { display: flex; flex-direction: column; width: 200px; }
.pseudo-card { display: flex; flex-direction: column; width: 160px; padding: 4px; }
.pseudo-badge { display: block; width: 60px; font-size: 12px; color: #ffff00; }
.pseudo-badge::before { display: block; width: 60px; font-size: 12px; white-space: normal; color: #00ff00; }
.pseudo-badge.short::before { content: "SHORT"; }
.pseudo-badge.long::before { content: "A long pseudo element content that wraps several lines"; }
`;

function buildListHtml(cardCount = 48) {
  let rows = '';
  for (let i = 0; i < cardCount; i += 1) {
    rows += `<div class="card" id="card-${i}"><div class="row"><span class="label" id="label-${i}">Item ${i}</span><span class="badge" id="badge-${i}">B${i}</span></div></div>`;
  }
  return `<div class="root" id="root"><div class="list" id="list">${rows}</div></div>`;
}

function createMockGl() {
  let nextConst = 0x10000;
  const consts = new Map();
  return new Proxy({}, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop !== 'string') return undefined;
      if (/^[A-Z0-9_]+$/.test(prop)) {
        if (!consts.has(prop)) consts.set(prop, nextConst++);
        return consts.get(prop);
      }
      const fn = () => {
        if (/^create/.test(prop)) return {};
        if (prop === 'getShaderParameter' || prop === 'getProgramParameter') return true;
        if (prop === 'getShaderInfoLog' || prop === 'getProgramInfoLog') return '';
        if (prop === 'getError') return 0;
        if (prop === 'getParameter') return 4096;
        return undefined;
      };
      target[prop] = fn;
      return fn;
    },
  });
}

function makeFakeGlyph(codePoint, font) {
  const sizePx = Number.isFinite(Number(font && font.sizePx)) && Number(font.sizePx) > 0
    ? Number(font.sizePx)
    : 16;
  const width = Math.ceil(sizePx) + 4;
  const height = Math.ceil(sizePx) + 4;
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 31 + codePoint) & 0xff;
  const family = (font && font.family) || 'font';
  const weight = font && font.weight !== undefined ? Number(font.weight) : 400;
  const style = (font && font.style) || 'normal';
  return {
    key: `${family}|${weight}|${style}|${sizePx}|${codePoint}`,
    codePoint,
    family,
    weight,
    style,
    sizePx,
    width,
    height,
    bearingX: 2,
    baselineY: height - 2,
    padding: 2,
    data,
    advancePx: sizePx * 0.5,
  };
}

function createPlatform(viewportRef) {
  const gl = createMockGl();
  let clock = 1000;
  const state = { frameRequests: 0, pending: new Map(), nextId: 1 };
  const platform = {
    getScreenCanvas() {
      return { width: viewportRef.width, height: viewportRef.height };
    },
    getWebGL2Context() {
      return gl;
    },
    getViewport() {
      return { width: viewportRef.width, height: viewportRef.height, dpr: viewportRef.dpr };
    },
    now() {
      clock += 1;
      return clock;
    },
    requestFrame(cb) {
      state.frameRequests += 1;
      const id = state.nextId;
      state.nextId += 1;
      state.pending.set(id, cb);
      return id;
    },
    cancelFrame(id) {
      state.pending.delete(id);
    },
    loadFont(family) {
      return Promise.resolve({ family });
    },
    rasterizeGlyph(codePoint, font) {
      return makeFakeGlyph(codePoint, font);
    },
    decodeImage(src) {
      return Promise.resolve({ image: { src }, width: 1, height: 1 });
    },
    fetchBytes() {
      return Promise.resolve(new Uint8Array([0]));
    },
    onInput() {
      return () => {};
    },
    onResize() {
      return () => {};
    },
    createDocumentShim() {
      return null;
    },
  };
  return { platform, platformState: state };
}

function instantiateUnifiedCore() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM_BYTES), {});
  const exportsObj = { memory: instance.exports.memory };
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  return { exports: exportsObj, memory: instance.exports.memory };
}

// ABI 5 unified core binding with call-count spies on the kernel entry points
// that stage each frame: style resolve, layout relayout/set-tree and render
// plan build. Counters are per-binding so oracle rigs never share them.
function createSpiedUnifiedCore() {
  const counts = { styleResolve: 0, renderBuild: 0, layoutRelayout: 0, layoutSetTree: 0 };
  const base = instantiateUnifiedCore();
  const exportsObj = { memory: base.memory };
  for (const key of Object.keys(base.exports)) {
    if (key === 'memory') continue;
    const fn = base.exports[key];
    if (typeof fn !== 'function') {
      exportsObj[key] = fn;
      continue;
    }
    exportsObj[key] = (...args) => {
      if (key === 'air_style_resolve') counts.styleResolve += 1;
      else if (key === 'air_render_build') counts.renderBuild += 1;
      else if (key === 'air_layout_relayout' || key === 'air_layout_relayout_viewport') counts.layoutRelayout += 1;
      else if (key === 'air_layout_set_tree' || key === 'air_layout_set_tree_flat_styles' || key === 'air_layout_set_tree_from_segments') counts.layoutSetTree += 1;
      return fn(...args);
    };
  }
  return { binding: { exports: exportsObj, memory: base.memory }, counts };
}

function elementsOf(doc) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.nodeType === 1) out.push(node);
    const kids = node.childNodes || [];
    for (let i = 0; i < kids.length; i += 1) walk(kids[i]);
  };
  walk(doc.documentElement);
  return out;
}

function rowSnapshot(rig) {
  const map = new Map();
  for (const el of rig.elements) {
    const row = rig.resolver.getStyleRecordV2(el);
    if (row) map.set(el, Uint32Array.from(row));
  }
  return map;
}

function changedRowNodes(rig, before) {
  const changed = [];
  for (const [el, prev] of before) {
    const row = rig.resolver.getStyleRecordV2(el);
    if (!row) continue;
    for (let i = 0; i < row.length; i += 1) {
      if (row[i] !== prev[i]) {
        changed.push(el);
        break;
      }
    }
  }
  return changed;
}

function nodeSet(nodes) {
  return new Set(nodes);
}

async function createRig(options = {}) {
  const viewportRef = { ...(options.viewport || DEFAULT_VIEWPORT) };
  const { platform, platformState } = createPlatform(viewportRef);
  const cssTexts = options.cssTexts || [BASE_CSS];
  const html = options.html === undefined ? buildListHtml() : options.html;
  const baked = bakeCssTextsToPrecompiledTable(cssTexts);
  const { binding, counts: coreCounts } = createSpiedUnifiedCore();
  const assemblyOptions = {
    platform,
    shaperWasmBytes: WASM_BYTES,
    html,
    precompiledRules: baked.bytes,
    fontAsset: testFontAssetFor([html, cssTexts]),
    unifiedCore: binding,
  };
  if (options.pinViewport !== false) assemblyOptions.viewport = { ...viewportRef };
  const handle = createAir1RuntimeAssembly(assemblyOptions);
  await handle.ready;

  const counters = {
    layout: [],
    plans: [],
    onNextLayout: null,
  };
  const engine = handle.layoutEngine;
  const originalLayout = engine.layoutTree.bind(engine);
  engine.layoutTree = function countedLayout(rootNode, ctx) {
    const before = typeof engine.getStats === 'function' ? engine.getStats() : null;
    const hook = counters.onNextLayout;
    counters.onNextLayout = null;
    if (typeof hook === 'function') hook(rootNode, ctx);
    const result = originalLayout(rootNode, ctx);
    const after = typeof engine.getStats === 'function' ? engine.getStats() : null;
    counters.layout.push({
      dirtyHints: ctx && Array.isArray(ctx.dirtyNodes) ? ctx.dirtyNodes.slice() : null,
      passesBefore: before ? before.layoutPasses : null,
      passesAfter: after ? after.layoutPasses : null,
      cacheHits: after ? after.cacheHits : null,
      dirtyForced: after ? after.dirtyForced : null,
    });
    return result;
  };
  const renderer = handle.renderer;
  const originalDrawPlan = renderer.drawPlan.bind(renderer);
  renderer.drawPlan = function countedDrawPlan(input, packed, ctx) {
    counters.plans.push(input);
    return originalDrawPlan(input, packed, ctx);
  };

  const doc = handle.doc;
  return {
    handle,
    doc,
    runtime: handle.runtime,
    resolver: handle.styleResolver,
    engine,
    cssTexts,
    viewportRef,
    platformState,
    counters,
    coreCounts,
    elements: elementsOf(doc),
    frame(timestamp = 16) {
      return handle.renderFrame(timestamp);
    },
    lastPlanInput() {
      return counters.plans.length > 0 ? counters.plans[counters.plans.length - 1] : null;
    },
    byId(id) {
      return doc.getElementById(id);
    },
    textOf(id) {
      const el = doc.getElementById(id);
      return el && el.childNodes.length > 0 ? el.childNodes[0] : null;
    },
    dispose() {
      try {
        handle.dispose();
      } catch (_disposeError) {
        // Best-effort cleanup.
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Oracle: structural path maps, box/plan comparison against a fresh full
// recompute built from the serialized live doc state and the same stylesheet.
// ---------------------------------------------------------------------------

function buildPathMaps(rig) {
  const nodePath = new Map();
  const idPath = new Map();
  const walk = (node, path, index) => {
    if (!node || typeof node !== 'object') return;
    let own;
    if (node.nodeType === 1) own = `${index}:${String(node.tagName || node.nodeName || '').toLowerCase()}`;
    else if (node.nodeType === 3) own = `${index}:#text`;
    else own = `${index}:#${node.nodeType}`;
    const full = path ? `${path}/${own}` : own;
    nodePath.set(node, full);
    if (typeof node.nodeId === 'number') idPath.set(node.nodeId, full);
    const kids = node.childNodes || [];
    for (let i = 0; i < kids.length; i += 1) walk(kids[i], full, i);
  };
  walk(rig.doc.documentElement, '', 0);
  return { nodePath, idPath };
}

function layoutBoxesByPath(rig) {
  const { nodePath } = buildPathMaps(rig);
  const out = new Map();
  for (const [node, box] of rig.runtime.layoutBoxes()) {
    const path = nodePath.get(node);
    if (path) out.set(path, box);
  }
  return out;
}

function near(actual, expected, label, eps = EPS) {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected}, got ${actual}`,
  );
}

// M123: layout boxes are Float32 and the kernel derives rect w/h from absolute
// coordinates. When the dirty pass restores an unchanged subtree translated to
// its new offset while the fresh oracle recomputes it there, identical CSS
// geometry may round to a neighbouring f32 value — bounded by the IEEE-754
// spacing of the box's coordinate scale. M126 later made relocated subtree
// cache restoration miss whenever the target origin changes or the relative
// round-trip is not bit-exact, so current fixtures observe zero drift; the exact
// coordinate-ulp bound stays the fail-closed oracle comparison instead of a flat
// 1e-6, and real layout drift (e.g. 0.01px) still fails.
function f32Ulp(value) {
  const magnitude = Math.abs(Number(value));
  if (!Number.isFinite(magnitude)) return Infinity;
  if (magnitude === 0) return 2 ** -149;
  return 2 ** (Math.floor(Math.log2(magnitude)) - 23);
}

function geometryTolerance(...coords) {
  let scale = 1;
  for (const value of coords) {
    const n = Number(value);
    if (Number.isFinite(n)) scale = Math.max(scale, Math.abs(n));
  }
  return Math.max(EPS, 2 * f32Ulp(scale));
}

function boxGeometryTolerance(actual, expected) {
  return geometryTolerance(
    actual.x, actual.y, actual.x + actual.w, actual.y + actual.h,
    expected.x, expected.y, expected.x + expected.w, expected.y + expected.h,
  );
}

function rectGeometryTolerance(actual, expected) {
  return geometryTolerance(
    actual[0], actual[1], actual[0] + actual[2], actual[1] + actual[3],
    expected[0], expected[1], expected[0] + expected[2], expected[1] + expected[3],
  );
}

function assertBoxNear(actual, expected, label, tolerance = EPS) {
  for (const field of ['x', 'y', 'w', 'h']) {
    near(actual[field], expected[field], `${label}.${field}`, tolerance);
  }
  if (actual.contentW === null || expected.contentW === null) {
    assert.equal(actual.contentW, expected.contentW, `${label}.contentW null parity`);
  } else {
    near(actual.contentW, expected.contentW, `${label}.contentW`, tolerance);
  }
  const actualTransform = actual.resolvedTransform || null;
  const expectedTransform = expected.resolvedTransform || null;
  if (actualTransform === null || expectedTransform === null) {
    assert.equal(actualTransform, expectedTransform, `${label}.resolvedTransform null parity`);
  } else {
    assert.equal(actualTransform.length, expectedTransform.length, `${label}.resolvedTransform length`);
    for (let i = 0; i < actualTransform.length; i += 1) {
      near(actualTransform[i], expectedTransform[i], `${label}.resolvedTransform[${i}]`);
    }
  }
}

function canonicalPlanItems(input, idPath) {
  const items = (input.items || []).map((item) => {
    const path = typeof item.nodeId === 'number' ? (idPath.get(item.nodeId) || `node${item.nodeId}`) : '';
    const rect = Array.isArray(item.rect) ? item.rect.slice(0, 4).map(Number) : [0, 0, 0, 0];
    const color = Array.isArray(item.color) ? item.color.slice(0, 4).map(Number) : null;
    return {
      path,
      kind: item.kind,
      role: item.role || '',
      color,
      rect,
    };
  });
  items.sort((a, b) => {
    const ka = `${a.path}|${a.kind}|${a.role}|${a.color ? a.color.join(',') : ''}|${a.rect.join(',')}`;
    const kb = `${b.path}|${b.kind}|${b.role}|${b.color ? b.color.join(',') : ''}|${b.rect.join(',')}`;
    if (ka < kb) return -1;
    if (ka > kb) return 1;
    return 0;
  });
  return items;
}

function canonicalTextRuns(input) {
  const runs = (input.textRuns || []).map((run) => ({
    text: typeof run.text === 'string' ? run.text : '',
    rect: Array.isArray(run.rect) ? run.rect.slice(0, 4).map(Number) : [0, 0, 0, 0],
    glyphCount: run.glyphCount === undefined ? null : run.glyphCount,
  }));
  runs.sort((a, b) => {
    const ka = `${a.text}|${a.rect.join(',')}|${a.glyphCount}`;
    const kb = `${b.text}|${b.rect.join(',')}|${b.glyphCount}`;
    if (ka < kb) return -1;
    if (ka > kb) return 1;
    return 0;
  });
  return runs;
}

// The fresh oracle is built from the live doc's serialized HTML at the current
// viewport with an empty kernel session: a full resolve + full layout pass.
// Every laid-out node rect and every drawn plan item rect/color/text run must
// match the dirty-incremental frame.
async function assertMatchesOracle(rig, label) {
  const html = rig.doc.documentElement.outerHTML;
  const oracle = await createRig({ html, cssTexts: rig.cssTexts, viewport: rig.viewportRef, pinViewport: true });
  try {
    const oracleFrame = oracle.frame(16);
    assert.equal(oracleFrame.rendered, true, `${label}: oracle frame rendered (${oracleFrame.error || 'no error'})`);
    assert.equal(oracle.coreCounts.styleResolve, 1, `${label}: oracle full-resolved once`);

    const liveBoxes = layoutBoxesByPath(rig);
    const oracleBoxes = layoutBoxesByPath(oracle);
    assert.ok(liveBoxes.size > 0, `${label}: live layout boxes captured`);
    assert.deepEqual(
      [...liveBoxes.keys()].sort(),
      [...oracleBoxes.keys()].sort(),
      `${label}: laid-out node set matches full recompute oracle`,
    );
    for (const [path, liveBox] of liveBoxes) {
      const oracleBox = oracleBoxes.get(path);
      assertBoxNear(liveBox, oracleBox, `${label}: box ${path}`, boxGeometryTolerance(liveBox, oracleBox));
    }

    const livePlanInput = rig.lastPlanInput();
    const oraclePlanInput = oracle.lastPlanInput();
    assert.ok(livePlanInput && oraclePlanInput, `${label}: draw plan inputs captured`);
    const liveIdPath = buildPathMaps(rig).idPath;
    const oracleIdPath = buildPathMaps(oracle).idPath;

    const liveItems = canonicalPlanItems(livePlanInput, liveIdPath);
    const oracleItems = canonicalPlanItems(oraclePlanInput, oracleIdPath);
    assert.equal(liveItems.length, oracleItems.length, `${label}: drawn item count matches oracle`);
    for (let i = 0; i < liveItems.length; i += 1) {
      const liveItem = liveItems[i];
      const oracleItem = oracleItems[i];
      assert.equal(liveItem.path, oracleItem.path, `${label}: item[${i}] path`);
      assert.equal(liveItem.kind, oracleItem.kind, `${label}: item[${i}] kind`);
      assert.equal(liveItem.role, oracleItem.role, `${label}: item[${i}] role`);
      if (liveItem.color === null || oracleItem.color === null) {
        assert.equal(liveItem.color, oracleItem.color, `${label}: item[${i}] color null parity`);
      } else {
        for (let k = 0; k < 4; k += 1) {
          near(liveItem.color[k], oracleItem.color[k], `${label}: item[${i}] ${liveItem.path} color[${k}]`);
        }
      }
      const itemTolerance = rectGeometryTolerance(liveItem.rect, oracleItem.rect);
      for (let k = 0; k < 4; k += 1) {
        near(liveItem.rect[k], oracleItem.rect[k], `${label}: item[${i}] ${liveItem.path} rect[${k}]`, itemTolerance);
      }
    }

    const liveRuns = canonicalTextRuns(livePlanInput);
    const oracleRuns = canonicalTextRuns(oraclePlanInput);
    assert.equal(liveRuns.length, oracleRuns.length, `${label}: text run count matches oracle`);
    for (let i = 0; i < liveRuns.length; i += 1) {
      assert.equal(liveRuns[i].text, oracleRuns[i].text, `${label}: textRun[${i}] text`);
      assert.equal(liveRuns[i].glyphCount, oracleRuns[i].glyphCount, `${label}: textRun[${i}] glyphCount`);
      const runTolerance = rectGeometryTolerance(liveRuns[i].rect, oracleRuns[i].rect);
      for (let k = 0; k < 4; k += 1) {
        near(liveRuns[i].rect[k], oracleRuns[i].rect[k], `${label}: textRun[${i}] rect[${k}]`, runTolerance);
      }
    }
  } finally {
    oracle.dispose();
  }
}

function boxesEqualMap(before, after) {
  assert.equal(before.size, after.size, 'layout box count unchanged');
  for (const [path, box] of before) {
    assert.ok(after.has(path), `box path ${path} still laid out`);
    assertBoxNear(after.get(path), box, `unchanged box ${path}`);
  }
}

function planItemsByPath(rig) {
  const input = rig.lastPlanInput();
  const { idPath } = buildPathMaps(rig);
  return canonicalPlanItems(input, idPath);
}

function backgroundColorItemForNode(rig, node) {
  const input = rig.lastPlanInput();
  if (!input || !Array.isArray(input.items)) return null;
  const item = input.items.find((entry) => entry.nodeId === node.nodeId
    && Array.isArray(entry.color)
    && (entry.role === 'background' || entry.role === undefined));
  return item ? item.color : null;
}

// Text `color` reaches paint through glyph items anchored on the element's text
// descendants (an element with transparent background emits no box item of its own).
function textColorForElement(rig, element) {
  const input = rig.lastPlanInput();
  if (!input || !Array.isArray(input.items)) return null;
  const textNodeIds = new Set();
  const stack = [...((element && element.childNodes) || [])];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (node.nodeType === 3) textNodeIds.add(node.nodeId);
    for (const child of node.childNodes || []) stack.push(child);
  }
  const item = input.items.find((entry) => textNodeIds.has(entry.nodeId) && Array.isArray(entry.color));
  return item ? item.color : null;
}

// ---------------------------------------------------------------------------
// 0. Unified core contract (ADR-033 kernel-only final form)
// ---------------------------------------------------------------------------

test('M1493 unified core: ABI 5 dist binding, capabilities and export count from the core loader contract', () => {
  assert.equal(CORE_WASM_RELATIVE_PATH, 'crates/audit-core/dist/audit_core.wasm', 'canonical dist core path');
  assert.equal(CORE_ABI_VERSION, 5, 'only ABI 5 is accepted');
  const core = loadCoreWasm({ wasmBytes: CORE_WASM_BYTES, abi: CORE_ABI_VERSION });
  assert.equal(core.exports.air_core_abi_version(), CORE_ABI_VERSION, 'core reports ABI 5');
  assert.equal(core.exports.air_core_capabilities(), 0x7ffffffe, 'core capability mask');
  const fnExports = Object.keys(core.exports).filter((key) => key !== 'memory' && typeof core.exports[key] === 'function');
  assert.equal(fnExports.length, CORE_FUNCTION_EXPORT_COUNT, 'export count matches the core loader contract');
});

// ---------------------------------------------------------------------------
// 1. Baseline: mount / clean idle frames
// ---------------------------------------------------------------------------

test('M1493 mount frame full-resolves once and lays out once on a 200+ node tree', async () => {
  const rig = await createRig();
  try {
    const first = rig.frame(16);
    assert.equal(first.rendered, true, first.error || 'mount frame rendered');
    assert.equal(rig.coreCounts.styleResolve, 1, 'mount resolves styles through the kernel exactly once');
    assert.equal(rig.coreCounts.renderBuild, 1, 'mount builds the render plan through the kernel exactly once');
    assert.equal(rig.coreCounts.layoutSetTree, 1, 'mount stages the layout tree once');
    assert.equal(rig.counters.layout.length, 1, 'mount lays out exactly once');
    assert.equal(rig.counters.layout[0].passesAfter - rig.counters.layout[0].passesBefore, 1);
    assert.equal(rig.resolver.stats.recomputedCount, rig.elements.length, 'mount recomputes every styled element row');
    assert.equal(rig.resolver.stats.recomputedCount > 150, true, `mount recomputes the full styled tree (got ${rig.resolver.stats.recomputedCount})`);
    const boxes = rig.runtime.layoutBoxes();
    assert.ok(boxes.size > 150, `200+ node tree produced 200+ layout boxes (got ${boxes.size})`);
    assert.equal(rig.runtime.getStats().layoutCount, 1);
    assert.equal(rig.runtime.getStats().planBuilds, 1);
  } finally {
    rig.dispose();
  }
});

test('M1493 clean idle frames perform zero style resolves, zero recomputes and zero layouts', async () => {
  const rig = await createRig();
  try {
    assert.equal(rig.frame(16).rendered, true);
    const recomputedAfterMount = rig.resolver.stats.recomputedCount;
    const before = {
      styleResolve: rig.coreCounts.styleResolve,
      renderBuild: rig.coreCounts.renderBuild,
      layoutRelayout: rig.coreCounts.layoutRelayout,
      layout: rig.counters.layout.length,
      planBuilds: rig.runtime.getStats().planBuilds,
    };
    for (let i = 0; i < 3; i += 1) {
      const idle = rig.frame(32 + i * 16);
      assert.equal(idle.rendered, false);
      assert.equal(idle.reason, 'clean');
    }
    assert.equal(rig.coreCounts.styleResolve, before.styleResolve, 'no kernel style resolve on idle frames');
    assert.equal(rig.coreCounts.renderBuild, before.renderBuild, 'no kernel render build on idle frames');
    assert.equal(rig.coreCounts.layoutRelayout, before.layoutRelayout, 'no kernel layout relayout on idle frames');
    assert.equal(rig.counters.layout.length, before.layout, 'no layoutTree on idle frames');
    assert.equal(rig.runtime.getStats().planBuilds, before.planBuilds, 'no plan rebuild on idle frames');
    assert.equal(rig.resolver.stats.recomputedCount, recomputedAfterMount, 'resolver computed zero style rows on idle frames');
  } finally {
    rig.dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. Single-node dirty paths: text, color-only, width, percentage, class
// ---------------------------------------------------------------------------

test('M1493 single leaf textContent edit resolves the dirty batch once, lays out once and matches the oracle', async () => {
  const rig = await createRig();
  try {
    assert.equal(rig.frame(16).rendered, true);
    const textNode = rig.textOf('label-5');
    assert.ok(textNode && textNode.nodeType === 3, 'label-5 has a text child');
    const labelBoxBefore = rig.runtime.getLayoutBox(rig.byId('label-5'));
    const plansBefore = rig.counters.plans.length;
    const layoutsBefore = rig.counters.layout.length;
    const recomputedBefore = rig.resolver.stats.recomputedCount;
    const rowsBefore = rowSnapshot(rig);

    textNode.textContent = 'Item 5 changed to a much longer label text';
    const res = rig.frame(48);
    assert.equal(res.rendered, true, res.error || 'text frame rendered');
    assert.equal(rig.coreCounts.styleResolve, 2, 'one kernel style resolve pass for the text frame');
    assert.equal(changedRowNodes(rig, rowsBefore).length, 0, 'text-only edit changes no element style row');
    assert.equal(rig.resolver.stats.recomputedCount, recomputedBefore, 'kernel recomputed row count stays zero for a text-only edit');
    assert.equal(rig.counters.layout.length, layoutsBefore + 1, 'text edit re-runs layout exactly once');
    const layoutCall = rig.counters.layout[rig.counters.layout.length - 1];
    assert.ok(layoutCall.dirtyHints.includes(textNode), 'layout receives the changed text node as dirty hint');
    assert.equal(rig.counters.plans.length, plansBefore + 1);
    assert.equal(rig.runtime.getLayoutBox(rig.byId('label-5')).w, labelBoxBefore.w, 'span width rule is unchanged');
    const planTexts = rig.lastPlanInput().textRuns.map((run) => run.text);
    assert.ok(planTexts.includes('Item 5 changed to a much longer label text'), 'plan textRuns carry the updated leaf text');
    await assertMatchesOracle(rig, 'leaf text edit');
  } finally {
    rig.dispose();
  }
});

test('M1493 leaf text wrap change moves parent height and following sibling (dirty == full oracle)', async () => {
  const html = '<div class="root" id="root">'
    + '<div class="card" id="card-0"><span class="label" id="label-0">Item</span><span class="badge" id="badge-0">B</span></div>'
    + '<div class="card" id="card-1"><span class="label" id="label-1">Next</span><span class="badge" id="badge-1">B</span></div>'
    + '</div>';
  const rig = await createRig({ html, cssTexts: [WRAP_CSS] });
  try {
    assert.equal(rig.frame(16).rendered, true);
    const card0Before = rig.runtime.getLayoutBox(rig.byId('card-0'));
    const card1Before = rig.runtime.getLayoutBox(rig.byId('card-1'));
    const badge1Before = rig.runtime.getLayoutBox(rig.byId('badge-1'));

    rig.textOf('label-0').textContent = 'Item zero wraps onto several lines inside the narrow fixed-width label column';
    const res = rig.frame(48);
    assert.equal(res.rendered, true, res.error || 'wrap frame rendered');
    assert.equal(rig.counters.layout.length, 2, 'wrap text change re-runs layout');
    const card0After = rig.runtime.getLayoutBox(rig.byId('card-0'));
    const card1After = rig.runtime.getLayoutBox(rig.byId('card-1'));
    const badge1After = rig.runtime.getLayoutBox(rig.byId('badge-1'));
    assert.ok(card0After.h > card0Before.h + 5, `wrapping leaf grew its parent card height (${card0Before.h} -> ${card0After.h})`);
    assert.ok(card1After.y > card1Before.y + 5, `following sibling moved down (${card1Before.y} -> ${card1After.y})`);
    assert.ok(badge1After.y > badge1Before.y + 5, 'following sibling child moved down');
    assert.equal(card1After.h, card1Before.h, 'following card height unchanged');
    await assertMatchesOracle(rig, 'wrap reflow');
  } finally {
    rig.dispose();
  }
});

test('M1493 color-only inline style change recomputes exactly the badge row and updates paint (oracle equality)', async () => {
  const rig = await createRig();
  try {
    assert.equal(rig.frame(16).rendered, true);
    const badge = rig.byId('badge-7');
    const layoutCallsBefore = rig.counters.layout.length;
    const planBuildsBefore = rig.runtime.getStats().planBuilds;
    const recomputedBefore = rig.resolver.stats.recomputedCount;
    const rowsBefore = rowSnapshot(rig);
    const boxesBefore = layoutBoxesByPath(rig);

    badge.style.color = 'rgb(0, 255, 0)';
    const res = rig.frame(64);
    assert.equal(res.rendered, true, res.error || 'color frame rendered');
    assert.equal(rig.coreCounts.styleResolve, 2, 'one kernel style resolve pass');
    assert.deepEqual(changedRowNodes(rig, rowsBefore), [badge], 'only the styled badge row changed');
    assert.equal(rig.resolver.stats.recomputedCount - recomputedBefore, 1, 'kernel recomputed row diff is exactly the badge');
    // The frozen kernel resolver view exposes no side-entry introspection, so
    // the runtime keeps a conservative layout pass on dirty frames.
    assert.equal(rig.counters.layout.length, layoutCallsBefore + 1, 'kernel-only dirty frame keeps the conservative layout pass');
    assert.equal(rig.runtime.getStats().planBuilds, planBuildsBefore + 1, 'render plan rebuilt for paint update');
    const color = textColorForElement(rig, badge);
    assert.ok(Array.isArray(color), 'badge glyph items carry the painted text color');
    near(color[1], 1, 'badge color green channel updated to 1');
    near(color[0], 0, 'badge color red channel updated to 0');
    const boxesAfter = layoutBoxesByPath(rig);
    boxesEqualMap(boxesBefore, boxesAfter);
    await assertMatchesOracle(rig, 'color-only inline change');
  } finally {
    rig.dispose();
  }
});

test('M1493 background-color-only inline change emits the new background color (oracle equality)', async () => {
  const rig = await createRig();
  try {
    assert.equal(rig.frame(16).rendered, true);
    const card = rig.byId('card-12');
    const recomputedBefore = rig.resolver.stats.recomputedCount;
    const rowsBefore = rowSnapshot(rig);
    card.style.backgroundColor = 'rgb(200, 40, 40)';
    const res = rig.frame(48);
    assert.equal(res.rendered, true, res.error || 'background frame rendered');
    assert.equal(rig.coreCounts.styleResolve, 2);
    assert.deepEqual(changedRowNodes(rig, rowsBefore), [card], 'background change recomputes only the card row');
    assert.equal(rig.resolver.stats.recomputedCount - recomputedBefore, 1);
    const color = backgroundColorItemForNode(rig, card);
    assert.ok(Array.isArray(color), 'card emits background box item');
    near(color[0], 200 / 255, 'card background red channel updated', 1e-3);
    near(color[1], 40 / 255, 'card background green channel updated', 1e-3);
    await assertMatchesOracle(rig, 'background-color change');
  } finally {
    rig.dispose();
  }
});

test('M1493 width inline style change runs layout once, recomputes one row and updates box + oracle', async () => {
  const rig = await createRig();
  try {
    assert.equal(rig.frame(16).rendered, true);
    const badge = rig.byId('badge-9');
    const before = rig.runtime.getLayoutBox(badge);
    const layoutCallsBefore = rig.counters.layout.length;
    const rowsBefore = rowSnapshot(rig);
    badge.style.width = '120px';
    const res = rig.frame(48);
    assert.equal(res.rendered, true, res.error || 'width frame rendered');
    assert.deepEqual(changedRowNodes(rig, rowsBefore), [badge], 'width change recomputes only the badge row');
    assert.equal(rig.counters.layout.length, layoutCallsBefore + 1, 'layout-affecting width change runs layout');
    const after = rig.runtime.getLayoutBox(badge);
    near(after.w, 120, 'badge width updated to 120px');
    assert.notEqual(after.w, before.w, 'badge width actually changed');
    await assertMatchesOracle(rig, 'width inline change');
  } finally {
    rig.dispose();
  }
});

test('M1493 percentage width change in a flex row reflows parent and siblings (dirty == full oracle)', async () => {
  const rig = await createRig();
  try {
    assert.equal(rig.frame(16).rendered, true);
    const badge = rig.byId('badge-3');
    const sibling = rig.byId('label-3');
    const badgeBefore = rig.runtime.getLayoutBox(badge);
    const siblingBefore = rig.runtime.getLayoutBox(sibling);
    badge.style.width = '55%';
    const res = rig.frame(48);
    assert.equal(res.rendered, true, res.error || 'percent frame rendered');
    assert.equal(rig.counters.layout.length, 2, 'percent width change runs layout');
    const badgeAfter = rig.runtime.getLayoutBox(badge);
    const siblingAfter = rig.runtime.getLayoutBox(sibling);
    assert.ok(badgeAfter.w > badgeBefore.w + 100, `percent width grew (${badgeBefore.w} -> ${badgeAfter.w})`);
    assert.ok(siblingAfter.w < siblingBefore.w || siblingAfter.x !== siblingBefore.x, 'flex sibling layout reflowed');
    await assertMatchesOracle(rig, 'percentage width reflow');
  } finally {
    rig.dispose();
  }
});

test('M1493 class change on parent affecting child font-size inheritance runs layout (dirty == full oracle)', async () => {
  const rig = await createRig();
  try {
    assert.equal(rig.frame(16).rendered, true);
    const card = rig.byId('card-20');
    const label = rig.byId('label-20');
    const labelBefore = rig.runtime.getLayoutBox(label);
    const rowsBefore = rowSnapshot(rig);
    card.className = 'card huge';
    const res = rig.frame(48);
    assert.equal(res.rendered, true, res.error || 'class inheritance frame rendered');
    assert.equal(rig.counters.layout.length, 2, 'class-driven font-size change runs layout');
    assert.deepEqual(changedRowNodes(rig, rowsBefore), [label], 'descendant label row carries the inherited font-size change');
    const labelAfter = rig.runtime.getLayoutBox(label);
    assert.ok(labelAfter.h > labelBefore.h, `label height grew with inherited font-size (${labelBefore.h} -> ${labelAfter.h})`);
    await assertMatchesOracle(rig, 'class inheritance');
  } finally {
    rig.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. Selector fanout: sibling '+', :has(), pseudo content
// ---------------------------------------------------------------------------

test('M1493 sibling "+" selector fanout updates the following sibling style and layout via expandDirty', async () => {
  const html = '<div class="row" id="row">'
    + '<span class="sib-label" id="l0">L0</span><span class="sib-badge" id="b0">B0</span>'
    + '<span class="sib-label" id="l1">L1</span><span class="sib-badge" id="b1">B1</span>'
    + '</div>';
  const rig = await createRig({ html, cssTexts: [SIBLING_CSS] });
  try {
    assert.equal(rig.frame(16).rendered, true);
    const label0 = rig.byId('l0');
    const badge0 = rig.byId('b0');
    const badge1 = rig.byId('b1');
    const badge0Before = rig.runtime.getLayoutBox(badge0);
    const badge1Before = rig.runtime.getLayoutBox(badge1);
    const rowsBefore = rowSnapshot(rig);
    label0.className = 'sib-label on';
    const res = rig.frame(48);
    assert.equal(res.rendered, true, res.error || 'sibling frame rendered');
    assert.equal(rig.coreCounts.styleResolve, 2);
    assert.deepEqual(changedRowNodes(rig, rowsBefore), [badge0], 'only the following sibling badge row changed from the + rule');
    assert.equal(rig.counters.layout.length, 2, 'sibling width change lays out');
    near(rig.runtime.getLayoutBox(badge0).w, 110, 'badge0 width driven by sibling + rule');
    assert.notEqual(badge0Before.w, 110);
    near(rig.runtime.getLayoutBox(badge1).w, badge1Before.w, 'badge1 keeps its base width');
    const badgeColor = textColorForElement(rig, badge0);
    assert.ok(Array.isArray(badgeColor), 'sibling badge glyph items carry the new color');
    near(badgeColor[0], 1, 'sibling badge color red channel updated');
    near(badgeColor[2], 1, 'sibling badge color blue channel updated');
    near(badgeColor[1], 0, 'sibling badge color green channel updated');
    await assertMatchesOracle(rig, 'sibling + selector');
  } finally {
    rig.dispose();
  }
});

test('M1493 :has() selector fanout updates ancestor and descendant layout via expandDirty', async () => {
  const html = '<div class="list" id="list">'
    + '<div class="has-card" id="hc-0"><span class="has-label" id="hl-0">A</span><span class="has-badge" id="hb-0">B</span></div>'
    + '<div class="has-card" id="hc-1"><span class="has-label" id="hl-1">C</span><span class="has-badge" id="hb-1">D</span></div>'
    + '</div>';
  const rig = await createRig({ html, cssTexts: [HAS_CSS] });
  try {
    assert.equal(rig.frame(16).rendered, true);
    const card = rig.byId('hc-0');
    const badge = rig.byId('hb-0');
    const otherCard = rig.byId('hc-1');
    near(rig.runtime.getLayoutBox(card).w, 200, 'card starts at base width');
    near(rig.runtime.getLayoutBox(badge).w, 30, 'badge starts at base width');
    const rowsBefore = rowSnapshot(rig);
    rig.byId('hl-0').className = 'has-label hot';
    const res = rig.frame(48);
    assert.equal(res.rendered, true, res.error || ':has frame rendered');
    assert.equal(rig.coreCounts.styleResolve, 2);
    const changed = changedRowNodes(rig, rowsBefore);
    assert.equal(changed.length, 2, 'expandDirty fans out the :has ancestor and descendant rows');
    assert.ok(changed.includes(card), 'ancestor card row recomputed');
    assert.ok(changed.includes(badge), 'descendant badge row recomputed');
    assert.equal(rig.counters.layout.length, 2, ':has width change lays out');
    near(rig.runtime.getLayoutBox(card).w, 320, ':has rule widened card to 320px');
    near(rig.runtime.getLayoutBox(badge).w, 80, ':has descendant rule widened badge to 80px');
    near(rig.runtime.getLayoutBox(otherCard).w, 200, 'non-matching card stays at 200px');
    await assertMatchesOracle(rig, ':has selector');
  } finally {
    rig.dispose();
  }
});

test('M1493 pseudo-element content change runs layout and updates the drawn pseudo content (oracle equality)', async () => {
  const html = '<div class="list" id="list">'
    + '<div class="pseudo-card" id="pc-0"><span class="pseudo-badge short" id="pb-0">B</span></div>'
    + '<div class="pseudo-card" id="pc-1"><span class="pseudo-badge short" id="pb-1">C</span></div>'
    + '</div>';
  const rig = await createRig({ html, cssTexts: [PSEUDO_CSS] });
  try {
    assert.equal(rig.frame(16).rendered, true);
    const badge = rig.byId('pb-0');
    const otherBadge = rig.byId('pb-1');
    const beforeBox = rig.runtime.getLayoutBox(badge);
    const otherBefore = rig.runtime.getLayoutBox(otherBadge);
    const beforeTexts = rig.lastPlanInput().textRuns.map((run) => run.text);
    assert.equal(beforeTexts.filter((text) => text === 'SHORT').length, 2, 'initial pseudo content rendered on both badges');
    badge.className = 'pseudo-badge long';
    const res = rig.frame(48);
    assert.equal(res.rendered, true, res.error || 'pseudo frame rendered');
    assert.equal(rig.counters.layout.length, 2, 'pseudo rule stylesheet keeps layout conservative');
    const afterBox = rig.runtime.getLayoutBox(badge);
    const otherAfter = rig.runtime.getLayoutBox(otherBadge);
    const afterTexts = rig.lastPlanInput().textRuns.map((run) => run.text);
    assert.ok(
      afterTexts.includes('A long pseudo element content that wraps several lines'),
      'updated pseudo content reaches the plan',
    );
    assert.equal(afterTexts.filter((text) => text === 'SHORT').length, 1, 'old pseudo content removed from the changed badge only');
    assert.ok(afterBox.h > beforeBox.h + 20, `pseudo content wrapping grew the badge box height (${beforeBox.h} -> ${afterBox.h})`);
    assert.ok(otherAfter.y > otherBefore.y + 20, 'following card moved down with the taller pseudo box');
    await assertMatchesOracle(rig, 'pseudo content change');
  } finally {
    rig.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Coalescing, paint-only invariance, plan reuse
// ---------------------------------------------------------------------------

test('M1493 five rapid mutations in one frame coalesce into one dirty batch matching sequential frames and oracle', async () => {
  const setup = async () => {
    const rig = await createRig();
    assert.equal(rig.frame(16).rendered, true);
    return rig;
  };
  const batched = await setup();
  const sequential = await setup();
  try {
    const applyFive = (rig, frameBetween) => {
      rig.byId('badge-1').style.color = 'rgb(10, 200, 30)';
      if (frameBetween) rig.frame(32);
      rig.byId('badge-2').style.width = '140px';
      if (frameBetween) rig.frame(48);
      rig.textOf('label-3').textContent = 'Batched label three text';
      if (frameBetween) rig.frame(64);
      rig.byId('card-4').className = 'card alert';
      if (frameBetween) rig.frame(80);
      rig.byId('card-5').style.backgroundColor = 'rgb(60, 70, 80)';
      return rig.frame(frameBetween ? 96 : 32);
    };
    const batchedResult = applyFive(batched, false);
    assert.equal(batchedResult.rendered, true, batchedResult.error || 'batched frame rendered');
    assert.equal(batched.coreCounts.styleResolve, 2, 'batch coalesced into a single kernel style resolve pass');
    assert.equal(batched.counters.layout.length, 2, 'batched path lays out once for the whole coalesced dirty batch');
    const batchedHints = batched.counters.layout[1].dirtyHints;
    assert.ok(Array.isArray(batchedHints), 'coalesced layout carries the dirty hint batch');
    assert.deepEqual(
      nodeSet(batchedHints),
      nodeSet([
        batched.byId('badge-1'),
        batched.byId('badge-2'),
        batched.textOf('label-3'),
        batched.byId('card-4'),
        batched.byId('card-5'),
      ]),
      'all five nodes appear once in the coalesced dirty batch',
    );

    const sequentialResult = applyFive(sequential, true);
    assert.equal(sequentialResult.rendered, true, sequentialResult.error || 'sequential final frame rendered');
    assert.equal(sequential.coreCounts.styleResolve, 6, 'sequential path resolves once per mutation frame');
    assert.equal(sequential.counters.layout.length, 6, 'sequential path lays out once per mutation frame');

    const batchedBoxes = layoutBoxesByPath(batched);
    const sequentialBoxes = layoutBoxesByPath(sequential);
    assert.deepEqual([...batchedBoxes.keys()].sort(), [...sequentialBoxes.keys()].sort(), 'batched and sequential lay out the same node set');
    for (const [path, box] of batchedBoxes) {
      assertBoxNear(box, sequentialBoxes.get(path), `batched vs sequential box ${path}`);
    }
    const batchedItems = planItemsByPath(batched);
    const sequentialItems = planItemsByPath(sequential);
    assert.equal(batchedItems.length, sequentialItems.length, 'batched and sequential plan item counts match');
    for (let i = 0; i < batchedItems.length; i += 1) {
      assert.equal(batchedItems[i].path, sequentialItems[i].path);
      assert.equal(batchedItems[i].kind, sequentialItems[i].kind);
      for (let k = 0; k < 4; k += 1) {
        near(batchedItems[i].rect[k], sequentialItems[i].rect[k], `batched vs sequential item ${i} rect[${k}]`);
      }
    }
    await assertMatchesOracle(batched, 'coalesced 5-mutation batch');
  } finally {
    batched.dispose();
    sequential.dispose();
  }
});

test('M1493 paint-only dirty frame leaves every layout box position and size identical to the pre-change snapshot', async () => {
  const rig = await createRig();
  try {
    assert.equal(rig.frame(16).rendered, true);
    const before = layoutBoxesByPath(rig);
    const rowsBefore = rowSnapshot(rig);
    rig.byId('badge-6').style.color = '#00ffaa';
    rig.byId('card-6').style.backgroundColor = '#223344';
    const res = rig.frame(48);
    assert.equal(res.rendered, true, res.error || 'paint-only frame rendered');
    assert.equal(rig.coreCounts.styleResolve, 2);
    const changed = changedRowNodes(rig, rowsBefore);
    assert.equal(changed.length, 2, 'paint-only batch recomputes exactly the two styled rows');
    assert.ok(changed.includes(rig.byId('badge-6')));
    assert.ok(changed.includes(rig.byId('card-6')));
    const after = layoutBoxesByPath(rig);
    assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), 'laid-out node set unchanged');
    for (const [path, box] of before) {
      const next = after.get(path);
      for (const field of ['x', 'y', 'w', 'h']) {
        assert.equal(next[field], box[field], `paint-only frame keeps ${path}.${field} bit-identical`);
      }
    }
    await assertMatchesOracle(rig, 'paint-only batch');
  } finally {
    rig.dispose();
  }
});

test('M1493 clean render-only frame after a paint-only dirty frame reuses the fresh plan without layout', async () => {
  const rig = await createRig();
  try {
    assert.equal(rig.frame(16).rendered, true);
    rig.byId('badge-8').style.color = 'rgb(255, 0, 255)';
    assert.equal(rig.frame(48).rendered, true);
    const layoutCallsAfterPaint = rig.counters.layout.length;
    const styleResolvesAfterPaint = rig.coreCounts.styleResolve;
    const statsAfterPaint = rig.runtime.getStats();
    assert.equal(statsAfterPaint.planBuilds, 2, 'paint-only frame built a fresh plan');
    const request = rig.runtime.markRenderOnlyDirty('overlay');
    assert.equal(request.accepted, true);
    const redraw = rig.frame(64);
    assert.equal(redraw.rendered, true, redraw.error || 'render-only frame rendered');
    assert.equal(redraw.renderOnly, true, 'clean redraw is render-only');
    assert.equal(rig.counters.layout.length, layoutCallsAfterPaint, 'render-only frame skips layout');
    assert.equal(rig.coreCounts.styleResolve, styleResolvesAfterPaint, 'render-only frame does not re-resolve styles');
    const stats = rig.runtime.getStats();
    assert.equal(stats.planBuilds, statsAfterPaint.planBuilds, 'render-only frame reuses the refreshed plan');
    assert.equal(stats.planReuses, statsAfterPaint.planReuses + 1, 'plan reuse counter advanced');
    const color = textColorForElement(rig, rig.byId('badge-8'));
    assert.ok(Array.isArray(color), 'reused plan glyph items carry the updated badge color');
    near(color[0], 1, 'reused plan keeps updated red channel');
    near(color[2], 1, 'reused plan keeps updated blue channel');
  } finally {
    rig.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. ensureLayoutCurrent: sync convergence, reentrancy, retry, resize
// ---------------------------------------------------------------------------

test('M1493 ensureLayoutCurrent converges pending text dirty synchronously and next frame repaints render-only', async () => {
  const rig = await createRig();
  try {
    assert.equal(rig.frame(16).rendered, true);
    const textNode = rig.textOf('label-11');
    const label = rig.byId('label-11');
    const boxBefore = rig.runtime.getLayoutBox(label);
    const styleResolveBefore = rig.coreCounts.styleResolve;
    const layoutBefore = rig.counters.layout.length;
    const recomputedBefore = rig.resolver.stats.recomputedCount;

    textNode.textContent = 'Synchronously converged label eleven';
    assert.equal(rig.doc.hasPendingDirty(), true, 'live doc has pending dirty before sync read');
    const sync = rig.runtime.ensureLayoutCurrent(48);
    assert.equal(sync.updated, true, `ensureLayoutCurrent updated (error=${sync.error || 'none'}, phase=${sync.phase || 'none'})`);
    assert.equal(sync.reason, null);
    assert.equal(sync.reentrant, false);
    assert.equal(sync.layoutRan, true, 'text dirty requires a layout pass');
    assert.equal(sync.styleResolved, true);
    assert.equal(sync.resolveVia, 'resolveDirty');
    assert.equal(sync.layoutSkipped, false);
    assert.equal(rig.coreCounts.styleResolve, styleResolveBefore + 1, 'sync convergence resolved styles once');
    assert.equal(rig.counters.layout.length, layoutBefore + 1, 'sync convergence ran layout once');
    assert.equal(rig.resolver.stats.recomputedCount, recomputedBefore, 'text-only sync changes no element style row');
    assert.equal(rig.doc.hasPendingDirty(), false, 'doc dirty queue drained');
    const syncBox = rig.runtime.getLayoutBox(label);
    assert.equal(syncBox.w, boxBefore.w, 'fixed-width label span keeps its width');
    assert.ok(sync.boxes instanceof Map && sync.boxes.size > 150, 'sync result carries the normalized box map');
    assert.ok(sync.boxes.has(textNode), 'sync box map includes the text node box');

    const styleResolveAfterSync = rig.coreCounts.styleResolve;
    const layoutAfterSync = rig.counters.layout.length;
    const planBuildsBefore = rig.runtime.getStats().planBuilds;
    const repaint = rig.frame(64);
    assert.equal(repaint.rendered, true, repaint.error || 'repaint frame rendered');
    assert.equal(repaint.renderOnly, true, 'next frame after sync convergence is render-only');
    assert.equal(rig.coreCounts.styleResolve, styleResolveAfterSync, 'repaint frame does not re-resolve styles');
    assert.equal(rig.counters.layout.length, layoutAfterSync, 'repaint frame does not re-run layout');
    assert.equal(rig.runtime.getStats().planBuilds, planBuildsBefore + 1, 'repaint frame rebuilds the plan');
    const planTexts = rig.lastPlanInput().textRuns.map((run) => run.text);
    assert.ok(planTexts.includes('Synchronously converged label eleven'), 'repaint plan carries the synchronously converged text');
    const idle = rig.frame(80);
    assert.equal(idle.rendered, false);
    assert.equal(idle.reason, 'clean');
    await assertMatchesOracle(rig, 'ensureLayoutCurrent text convergence');
  } finally {
    rig.dispose();
  }
});

test('M1493 ensureLayoutCurrent converges paint-only style dirty and schedules a repaint', async () => {
  const rig = await createRig();
  try {
    assert.equal(rig.frame(16).rendered, true);
    const badge = rig.byId('badge-14');
    const boxesBefore = layoutBoxesByPath(rig);
    const rowsBefore = rowSnapshot(rig);
    const layoutBefore = rig.counters.layout.length;
    const planBuildsBefore = rig.runtime.getStats().planBuilds;
    badge.style.color = 'rgb(1, 2, 3)';
    const sync = rig.runtime.ensureLayoutCurrent(48);
    assert.equal(sync.updated, true, `paint-only sync updated (error=${sync.error || 'none'})`);
    assert.equal(sync.styleResolved, true);
    assert.equal(sync.resolveVia, 'resolveDirty');
    // Kernel-only: the frozen kernel resolver view cannot prove paint-only, so
    // the sync convergence keeps the conservative layout pass while geometry
    // stays bit-identical.
    assert.equal(sync.layoutRan, true, 'kernel-only sync keeps the conservative layout pass');
    assert.equal(sync.layoutSkipped, false);
    assert.equal(rig.counters.layout.length, layoutBefore + 1, 'sync ran the conservative layout pass');
    assert.deepEqual(changedRowNodes(rig, rowsBefore), [badge], 'paint-only sync recomputes exactly the styled badge row');
    boxesEqualMap(boxesBefore, layoutBoxesByPath(rig));

    const repaint = rig.frame(64);
    assert.equal(repaint.rendered, true, repaint.error || 'repaint frame rendered');
    assert.equal(repaint.renderOnly, true, 'repaint after sync is render-only');
    assert.equal(rig.counters.layout.length, layoutBefore + 1, 'repaint frame keeps layout skipped');
    assert.equal(rig.runtime.getStats().planBuilds, planBuildsBefore + 1, 'repaint frame builds the refreshed plan');
    const color = textColorForElement(rig, badge);
    assert.ok(Array.isArray(color), 'repaint plan glyph items carry the badge color');
    near(color[0], 1 / 255, 'badge color red channel is 1/255', 1e-3);
    near(color[1], 2 / 255, 'badge color green channel is 2/255', 1e-3);
    near(color[2], 3 / 255, 'badge color blue channel is 3/255', 1e-3);
    await assertMatchesOracle(rig, 'ensureLayoutCurrent paint-only convergence');
  } finally {
    rig.dispose();
  }
});

test('M1493 ensureLayoutCurrent on a clean runtime is a no-op', async () => {
  const rig = await createRig();
  try {
    assert.equal(rig.frame(16).rendered, true);
    const styleResolveBefore = rig.coreCounts.styleResolve;
    const layoutBefore = rig.counters.layout.length;
    const clean = rig.runtime.ensureLayoutCurrent(32);
    assert.equal(clean.updated, false);
    assert.equal(clean.reason, 'clean');
    assert.equal(clean.reentrant, false);
    assert.equal(clean.layoutRan, false);
    assert.equal(clean.styleResolved, false);
    assert.equal(clean.layoutSkipped, false);
    assert.equal(rig.coreCounts.styleResolve, styleResolveBefore, 'clean sync does not resolve styles');
    assert.equal(rig.counters.layout.length, layoutBefore, 'clean sync does not call layoutTree');
    assert.ok(clean.boxes instanceof Map && clean.boxes.size > 150, 'clean sync returns current boxes');
  } finally {
    rig.dispose();
  }
});

test('M1493 ensureLayoutCurrent reentrant calls from layout callbacks return last published boxes without recursing', async () => {
  const rig = await createRig();
  try {
    assert.equal(rig.frame(16).rendered, true);
    const badge = rig.byId('badge-17');
    const oldBox = rig.runtime.getLayoutBox(badge);
    const layoutBefore = rig.counters.layout.length;

    let reentrantResult = null;
    let boxDuringLayout = null;
    rig.counters.onNextLayout = () => {
      reentrantResult = rig.runtime.ensureLayoutCurrent(48);
      boxDuringLayout = rig.runtime.getLayoutBox(badge);
    };
    badge.style.width = '132px';
    const res = rig.frame(48);
    assert.equal(res.rendered, true, res.error || 'layout frame rendered');
    assert.ok(reentrantResult, 'layout callback invoked ensureLayoutCurrent');
    assert.equal(reentrantResult.reentrant, true, 'reentrant call is flagged');
    assert.equal(reentrantResult.updated, false);
    assert.equal(reentrantResult.reason, 'reentrant');
    assert.equal(reentrantResult.layoutRan, false, 'reentrant call never runs layout');
    assert.equal(reentrantResult.styleResolved, false, 'reentrant call never resolves styles');
    assert.ok(reentrantResult.boxes instanceof Map, 'reentrant call returns a box map');
    assert.ok(boxDuringLayout, 'runtime.getLayoutBox answered during layout callback');
    near(boxDuringLayout.w, oldBox.w, 'reentrant read inside layout callback serves the last published box');
    assert.equal(rig.counters.layout.length, layoutBefore + 1, 'reentrant call did not recurse into a second layout');
    near(rig.runtime.getLayoutBox(badge).w, 132, 'outer layout pass committed the new width');

    // Now drive the same guard from an ensureLayoutCurrent-initiated layout pass.
    let innerResult = null;
    rig.counters.onNextLayout = () => {
      innerResult = rig.runtime.ensureLayoutCurrent(64);
    };
    badge.style.width = '148px';
    const outer = rig.runtime.ensureLayoutCurrent(64);
    assert.equal(outer.updated, true, `outer ensureLayoutCurrent converged (${outer.error || 'ok'})`);
    assert.equal(outer.layoutRan, true);
    assert.equal(outer.layoutSkipped, false);
    assert.ok(innerResult && innerResult.reentrant === true, 'nested ensureLayoutCurrent from ensure layout pass is reentrant');
    assert.equal(innerResult.updated, false);
    assert.equal(innerResult.layoutRan, false);
    assert.equal(rig.counters.layout.length, layoutBefore + 2, 'only the outer ensure pass laid out');
    near(rig.runtime.getLayoutBox(badge).w, 148, 'outer ensure pass committed the new width');
    await assertMatchesOracle(rig, 'reentrant ensureLayoutCurrent');
  } finally {
    rig.dispose();
  }
});

test('M1493 reentrant ensureLayoutCurrent during text layout callback returns safely (mock textLayout hook)', () => {
  const child = { nodeType: 1, nodeId: 20, tagName: 'DIV', childNodes: [] };
  const root = { nodeType: 1, nodeId: 10, tagName: 'DIV', childNodes: [child] };
  child.parentNode = root;
  const rows = new Map([[root, encodeStyleRecordV2({})], [child, encodeStyleRecordV2({})]]);
  const sideTables = createSideTables();
  const boxes = new Map([[root, { x: 0, y: 0, w: 200, h: 100, contentW: 200 }], [child, { x: 0, y: 0, w: 50, h: 20, contentW: 50 }]]);
  const counts = { layout: 0, textLayout: 0, reentrant: [] };
  const core = instantiateUnifiedCore();
  let runtime = null;
  const deps = {
    renderPlanMode: 'kernel',
    renderPlanCore: { exports: core.exports, memory: core.memory },
    styleResolver: {
      styleOf: () => null,
      getStyleRecordV2: (node) => rows.get(node) || null,
      getStyleRecordV2SideTables: () => sideTables,
      resolveTree: () => ({ styles: null, stylesV2: new Map(rows), sideTables: null, sideTablesV2: sideTables, recomputedCount: 0, cacheHitCount: 0, recomputedNodes: [] }),
      resolveDirty: () => ({ styles: null, stylesV2: new Map(rows), sideTables: null, sideTablesV2: sideTables, recomputedCount: 1, cacheHitCount: 1, recomputedNodes: [child] }),
    },
    layoutEngine: {
      layoutTree() {
        counts.layout += 1;
        return { nodes: boxes };
      },
    },
    textLayout() {
      counts.textLayout += 1;
      if (typeof deps.onTextLayout === 'function') deps.onTextLayout();
    },
    viewport: { width: 200, height: 100, dpr: 1 },
    renderer: {
      drawPlan(input) {
        return { drawCalls: 1, instanceCount: input && input.count !== undefined ? input.count : 1, textureUploads: 0 };
      },
    },
  };
  runtime = createAirRuntime(deps);
  try {
    runtime.init({ root });
    assert.equal('renderPlanMode' in runtime, false, 'runtime exposes no legacy mode getter');
    assert.equal(runtime.getStats().renderPlan.mode, 'kernel', 'runtime is kernel render-plan only');
    assert.equal(runtime.renderFrame(16).rendered, true);
    const layoutsBefore = counts.layout;
    const textLayoutsBefore = counts.textLayout;
    deps.onTextLayout = () => {
      counts.reentrant.push(runtime.ensureLayoutCurrent(32));
    };
    runtime.handleDirty([{ node: child, mask: DIRTY.STYLE }]);
    const res = runtime.renderFrame(32);
    assert.equal(res.rendered, true, res.error || 'mock frame rendered');
    assert.equal(counts.layout, layoutsBefore + 1, 'dirty frame runs layout once (mock resolver is conservative)');
    assert.equal(counts.textLayout, textLayoutsBefore + 1, 'dirty frame runs textLayout once');
    assert.equal(counts.reentrant.length, 1);
    assert.equal(counts.reentrant[0].reentrant, true, 'textLayout callback ensureLayoutCurrent is reentrant');
    assert.equal(counts.reentrant[0].updated, false);
    assert.equal(counts.reentrant[0].layoutRan, false);
    assert.equal(counts.layout, layoutsBefore + 1, 'reentrant textLayout callback did not trigger nested layout');
  } finally {
    runtime.stop();
  }
});

test('M1493 ensureLayoutCurrent layout failure keeps dirty state queued and succeeds on retry', async () => {
  const rig = await createRig();
  try {
    assert.equal(rig.frame(16).rendered, true);
    const badge = rig.byId('badge-22');
    const before = rig.runtime.getLayoutBox(badge);
    const layoutBefore = rig.counters.layout.length;
    badge.style.width = '176px';
    const countedLayout = rig.engine.layoutTree;
    let throwOnce = true;
    rig.engine.layoutTree = function failingLayout(rootNode, ctx) {
      if (throwOnce) {
        throwOnce = false;
        throw new Error('synthetic layout failure M1493');
      }
      return countedLayout.call(rig.engine, rootNode, ctx);
    };
    const failed = rig.runtime.ensureLayoutCurrent(48);
    assert.equal(failed.updated, false, 'failed sync convergence reports updated:false');
    assert.equal(failed.reason, 'error');
    assert.equal(failed.phase, 'layout');
    assert.ok(String(failed.error).includes('synthetic layout failure M1493'), 'error message is surfaced');
    assert.equal(failed.layoutRan, false);
    assert.equal(rig.runtime.getStats().dirtyNodes > 0, true, 'dirty nodes preserved for retry');
    near(rig.runtime.getLayoutBox(badge).w, before.w, 'failed layout leaves the previous box published');

    const retried = rig.runtime.ensureLayoutCurrent(64);
    assert.equal(retried.updated, true, `retry converged (${retried.error || 'ok'})`);
    assert.equal(retried.layoutRan, true);
    assert.equal(retried.styleResolved, true);
    near(rig.runtime.getLayoutBox(badge).w, 176, 'retry committed the pending width');
    assert.equal(rig.counters.layout.length >= layoutBefore + 1, true, 'retry invoked layoutTree');
    assert.equal(rig.runtime.getStats().dirtyNodes, 0, 'successful convergence clears dirty nodes');
    rig.engine.layoutTree = countedLayout;
    await assertMatchesOracle(rig, 'ensureLayoutCurrent retry');
  } finally {
    rig.dispose();
  }
});

test('M1493 dirty frame after viewport resize still adapts layout even for paint-only style dirty', async () => {
  const rig = await createRig({ pinViewport: false });
  try {
    const first = rig.frame(16);
    assert.equal(first.rendered, true, first.error || 'initial frame rendered');
    near(rig.runtime.getLayoutBox(rig.byId('root')).w, 800, 'root width matches initial 800px viewport');
    const layoutBefore = rig.counters.layout.length;
    rig.viewportRef.width = 640;
    rig.viewportRef.height = 480;
    rig.byId('badge-30').style.color = 'rgb(9, 9, 9)';
    const res = rig.frame(48);
    assert.equal(res.rendered, true, res.error || 'post-resize frame rendered');
    assert.ok(rig.counters.layout.length > layoutBefore, 'viewport resize forces layout even with a paint-only style record');
    near(rig.runtime.getLayoutBox(rig.byId('root')).w, 640, 'root width adapts to the 640px viewport');
    await assertMatchesOracle(rig, 'post-resize dirty frame');
  } finally {
    rig.dispose();
  }
});

test('M1493 attribute change with no layout effect resolves locally and still rebuilds the plan', async () => {
  const rig = await createRig();
  try {
    assert.equal(rig.frame(16).rendered, true);
    const card = rig.byId('card-33');
    const planBuildsBefore = rig.runtime.getStats().planBuilds;
    const rowsBefore = rowSnapshot(rig);
    card.setAttribute('data-noop', '1');
    const res = rig.frame(48);
    assert.equal(res.rendered, true, res.error || 'attr frame rendered');
    assert.equal(rig.coreCounts.styleResolve, 2, 'attribute change still resolves through the kernel dirty pass');
    assert.equal(changedRowNodes(rig, rowsBefore).length, 0, 'no-op attribute change keeps every style row identical');
    assert.equal(rig.counters.layout.length, 2, 'kernel-only dirty frame keeps the conservative layout pass');
    assert.equal(rig.runtime.getStats().planBuilds, planBuildsBefore + 1, 'plan still rebuilds for the dirty frame');
    await assertMatchesOracle(rig, 'no-op attribute change');
  } finally {
    rig.dispose();
  }
});

test('M1493 resolver without side-entry introspection falls back to conservative layout on dirty style frames', () => {
  const child = { nodeType: 1, nodeId: 20, tagName: 'DIV', childNodes: [] };
  const root = { nodeType: 1, nodeId: 10, tagName: 'DIV', childNodes: [child] };
  child.parentNode = root;
  const rows = new Map([[root, encodeStyleRecordV2({})], [child, encodeStyleRecordV2({})]]);
  const sideTables = createSideTables();
  const boxes = new Map([[root, { x: 0, y: 0, w: 200, h: 100, contentW: 200 }], [child, { x: 0, y: 0, w: 50, h: 20, contentW: 50 }]]);
  const counts = { resolveTree: 0, resolveDirty: 0, layout: 0 };
  const core = instantiateUnifiedCore();
  const runtime = createAirRuntime({
    renderPlanMode: 'kernel',
    renderPlanCore: { exports: core.exports, memory: core.memory },
    styleResolver: {
      styleOf: () => null,
      getStyleRecordV2: (node) => rows.get(node) || null,
      getStyleRecordV2SideTables: () => sideTables,
      resolveTree: () => {
        counts.resolveTree += 1;
        return { styles: null, stylesV2: new Map(rows), sideTables: null, sideTablesV2: sideTables, recomputedCount: 0, cacheHitCount: 0, recomputedNodes: [] };
      },
      resolveDirty: () => {
        counts.resolveDirty += 1;
        return { styles: null, stylesV2: new Map(rows), sideTables: null, sideTablesV2: sideTables, recomputedCount: 1, cacheHitCount: 1, recomputedNodes: [child] };
      },
    },
    layoutEngine: {
      layoutTree() {
        counts.layout += 1;
        return { nodes: boxes };
      },
    },
    viewport: { width: 200, height: 100, dpr: 1 },
    renderer: {
      drawPlan(input) {
        return { drawCalls: 1, instanceCount: input && input.count !== undefined ? input.count : 1, textureUploads: 0 };
      },
    },
  });
  try {
    runtime.init({ root });
    assert.equal(runtime.renderFrame(16).rendered, true);
    assert.deepEqual(counts, { resolveTree: 1, resolveDirty: 0, layout: 1 });
    runtime.handleDirty([{ node: child, mask: DIRTY.STYLE | DIRTY.ATTR }]);
    assert.equal(runtime.renderFrame(32).rendered, true);
    assert.equal(counts.resolveDirty, 1, 'incremental resolveDirty still used');
    assert.equal(counts.layout, 2, 'mock resolver without side-entry introspection keeps the conservative layout pass');
    const idle = runtime.renderFrame(48);
    assert.equal(idle.rendered, false);
    assert.equal(idle.reason, 'clean');
    assert.equal(counts.resolveDirty, 1);
    assert.equal(counts.layout, 2);
  } finally {
    runtime.stop();
  }
});

// ---------------------------------------------------------------------------
// 4. M123 regression: exact f32 geometry bound for relocated dirty subtrees
// ---------------------------------------------------------------------------

test('M123 relocated dirty subtree boxes stay within exact f32 coordinate ulps and real drift is rejected', async () => {
  const scenarios = [
    {
      name: 'wrap reflow',
      html: '<div class="root" id="root">'
        + '<div class="card" id="card-0"><span class="label" id="label-0">Item</span><span class="badge" id="badge-0">B</span></div>'
        + '<div class="card" id="card-1"><span class="label" id="label-1">Next</span><span class="badge" id="badge-1">B</span></div>'
        + '</div>',
      cssTexts: [WRAP_CSS],
      mutate(rig) {
        rig.textOf('label-0').textContent = 'Item zero wraps onto several lines inside the narrow fixed-width label column';
      },
      pick(rig) {
        return rig.byId('label-1');
      },
    },
    {
      name: 'class inheritance',
      html: undefined,
      cssTexts: undefined,
      mutate(rig) {
        rig.byId('card-20').className = 'card huge';
      },
      pick(rig) {
        return rig.textOf('label-35');
      },
    },
  ];
  for (const scenario of scenarios) {
    const rig = await createRig({ html: scenario.html, cssTexts: scenario.cssTexts });
    let oracle = null;
    try {
      assert.equal(rig.frame(16).rendered, true, `${scenario.name}: mount rendered`);
      const liveNode = scenario.pick(rig);
      const livePath = buildPathMaps(rig).nodePath.get(liveNode);
      const beforeBox = layoutBoxesByPath(rig).get(livePath);
      assert.ok(liveNode && livePath && beforeBox, `${scenario.name}: relocated subtree box captured before mutation`);
      scenario.mutate(rig);
      assert.equal(rig.frame(48).rendered, true, `${scenario.name}: dirty frame rendered`);
      oracle = await createRig({ html: rig.doc.documentElement.outerHTML, cssTexts: scenario.cssTexts });
      assert.equal(oracle.frame(16).rendered, true, `${scenario.name}: oracle rendered`);
      const oraclePath = buildPathMaps(oracle).nodePath.get(scenario.pick(oracle));
      assert.ok(oraclePath, `${scenario.name}: selector path resolved in oracle layout`);
      const liveBox = layoutBoxesByPath(rig).get(livePath);
      const oracleBox = layoutBoxesByPath(oracle).get(oraclePath);
      assert.ok(liveBox && oracleBox, `${scenario.name}: relocated box captured in both layouts`);
      assert.ok(
        Math.abs(liveBox.y - beforeBox.y) > EPS || Math.abs(liveBox.x - beforeBox.x) > EPS,
        `${scenario.name}: dirty mutation relocated the picked subtree (${beforeBox.x},${beforeBox.y} -> ${liveBox.x},${liveBox.y})`,
      );
      const drift = Math.abs(liveBox.h - oracleBox.h);
      const tolerance = boxGeometryTolerance(liveBox, oracleBox);
      // M126 relocated-subtree cache misses on origin change, so the dirty box now
      // matches the fresh oracle bit-exactly (drift=0) in these fixtures. Keep the
      // M123 coordinate-ulp contract non-vacuous: the live box stays inside the
      // exact f32 bound, a real 1-ulp neighbour is tolerated, and 0.01px is rejected.
      assert.ok(drift <= tolerance, `${scenario.name}: drift ${drift} stays within f32 coordinate bound ${tolerance}`);
      assert.ok(tolerance <= 1e-3, `${scenario.name}: f32 coordinate bound stays tight (${tolerance})`);
      assertBoxNear(liveBox, oracleBox, `${scenario.name}: relocated box`, tolerance);
      const ulpNeighbour = { ...oracleBox, h: Math.fround(oracleBox.h + f32Ulp(oracleBox.h)) };
      const ulpDrift = Math.abs(ulpNeighbour.h - oracleBox.h);
      assert.ok(ulpDrift > 0, `${scenario.name}: 1-ulp neighbour actually differs`);
      assert.ok(ulpDrift <= tolerance, `${scenario.name}: 1-ulp f32 drift ${ulpDrift} stays within coordinate bound ${tolerance}`);
      assertBoxNear(ulpNeighbour, oracleBox, `${scenario.name}: 1-ulp neighbour`, tolerance);
      assert.throws(
        () => assertBoxNear(liveBox, { ...oracleBox, h: oracleBox.h + 0.01 }, `${scenario.name}: mutated oracle`, tolerance),
        new RegExp(`${scenario.name}: mutated oracle\\.h`),
        `${scenario.name}: a real 0.01px drift is rejected`,
      );
    } finally {
      if (oracle) oracle.dispose();
      rig.dispose();
    }
  }
});
