// M1027 (SEGDRAWSCANOPT): differential parity against pinned 40-char baseline
// commit for createSegmentDrawPlan and scanTextContents (via createAirRuntime
// public frame/layout APIs). Pure Node + committed ABI 5 core wasm.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createSideTables, STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = path.resolve(HERE, '..', '..');
const MODULE_REL = 'src/air-runtime/runtime.mjs';
const BASELINE_COMMIT = '15dfd6254e47f2dc0de9a79fa06f02500441e309';

function loadBaselineRuntime() {
  const source = execFileSync('git', ['show', `${BASELINE_COMMIT}:${MODULE_REL}`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const moduleDir = path.dirname(path.join(WORKTREE_ROOT, MODULE_REL));
  const rewritten = source.replace(
    /(from\s+['"])(\.{1,2}\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(moduleDir, spec)).href}${post}`,
  );
  assert.notEqual(rewritten, source);
  const dir = mkdtempSync(path.join(tmpdir(), 'm1027-runtime-baseline-'));
  const file = path.join(dir, 'runtime.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return { dir, url: pathToFileURL(file).href };
}

const baselinePkg = loadBaselineRuntime();
const baseline = await import(baselinePkg.url);
const current = await import('../../src/air-runtime/runtime.mjs');
test.after(() => {
  try { rmSync(baselinePkg.dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const CORE_WASM = new Uint8Array(readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
));
const CORE_MODULE = new WebAssembly.Module(CORE_WASM);

function makeCoreBinding() {
  const instance = new WebAssembly.Instance(CORE_MODULE, {});
  return { exports: Object.fromEntries(Object.entries(instance.exports)), memory: instance.exports.memory };
}

function f32Word(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0] >>> 0;
}

function baseRow(bg = [0.2, 0.3, 0.4, 1]) {
  const row = encodeStyleRecordV2({ display: 'block', width: 180, height: 40 });
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Word(bg[0]);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G] = f32Word(bg[1]);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B] = f32Word(bg[2]);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A] = f32Word(bg[3]);
  return row;
}

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildRichPlan() {
  const items = [];
  const boxes = [];
  const textRuns = [];
  const images = [];
  const backgroundLayers = [];
  const gradTable = [{ stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]] }];
  for (let i = 0; i < 48; i += 1) {
    let item;
    if (i % 16 === 3) {
      item = { role: 'backdrop-blur', texOrAtlasPage: (i * 7) % 5, blur: { radius: 4 + i } };
    } else if (i % 16 === 7) {
      item = { kind: 99, role: 'filter', filterState: { steps: [{ kind: 'blur', radius: 2 }], filterAlpha: 0.8 }, texOrAtlasPage: 3 };
    } else if (i % 16 === 11) {
      item = { kind: 1, role: i % 32 === 11 ? 'group-open' : 'group-close', texOrAtlasPage: 0 };
    } else if (i % 16 === 14) {
      item = { kind: 99, role: 'FILTER_FILTER', filter: { state: { steps: [] } }, texOrAtlasPage: 2 };
    } else {
      item = {
        kind: 1,
        texOrAtlasPage: [0, 1, 2, 3, 4, 2.7, -1, NaN][i % 8],
        rect: [i * 4, i % 12, 40, 20],
        clipRect: i % 5 === 0 ? [0, 0, 120, 80] : undefined,
        clipId: i % 6,
      };
    }
    items.push(item);
    boxes.push({ itemIndex: i, x: i * 4, y: 0, w: 40, h: 20, clipRect: item.clipRect });
    if (i % 3 === 0) textRuns.push({ instanceIndex: i, text: `run-${i}`, glyphs: [{ x: i }] });
    if (i % 5 === 0) images.push({ itemIndex: i, src: `img-${i}.png` });
    if (i % 4 === 0) {
      backgroundLayers.push({
        itemIndex: i % 3 === 0 ? i + 1000 : i,
        layers: [
          { itemIndex: i, layer: 0 },
          { itemIndex: i + 1, layer: 1 },
          { itemIndex: i + 999, layer: 2 },
          { layer: 'no-index' },
          null,
        ],
        tag: `bg-${i}`,
      });
    }
  }
  return {
    items,
    itemCount: items.length,
    boxes,
    textRuns,
    images,
    backgroundLayers,
    filters: items.filter((it) => it.role === 'filter'),
    gradTable,
    meta: items.map((it, idx) => ({ idx, kind: it.kind })),
    batches: [{ start: 0, count: 48 }],
    batchesInfo: { merged: 3 },
    texturePages: [0, 1, 2],
    groups: [{ groupId: 1, itemStart: 10, itemEnd: 12 }],
  };
}

function buildSegments(plan) {
  const fromPlanner = current.planBackdropDrawSegments(plan) || [];
  const custom = [
    {
      drawItems: [
        ...plan.items.slice(0, 6).map((item, fullIndex) => ({ item, fullIndex })),
        { item: plan.items[7], fullIndex: 7 },
        { item: plan.items[11], fullIndex: 11 },
        null,
        { item: plan.items[12], fullIndex: '12' },
        { item: plan.items[13], fullIndex: 1e9 },
        { item: plan.items[14], fullIndex: 14 },
      ],
      backdropItems: [{ item: { texOrAtlasPage: 2, extra: 'b0' }, itemIndex: 100 }],
      filterItems: [
        { item: { role: 'filter', tag: 'f3' }, itemIndex: 3 },
        { item: { role: 'filter', tag: 'f1' }, itemIndex: 1 },
        { bad: true },
        { item: { role: 'filter', tag: 'f3-dup' }, itemIndex: 3 },
      ],
    },
    {
      drawItems: [0, 1, 2, 3, 4, 5, 6, 8, 9, 10].map((fi) => ({ item: plan.items[fi], fullIndex: fi * 100000 })),
      backdropItems: [],
      filterItems: [],
    },
    { drawItems: [], backdropItems: [], filterItems: [] },
  ];
  return [...fromPlanner, ...custom];
}

function snapshotPair(a, b, pairMap = new Map()) {
  if (a === null || typeof a !== 'object') return a;
  if (pairMap.has(a)) return pairMap.get(a);
  if (Array.isArray(a)) {
    const arr = [];
    pairMap.set(a, arr);
    for (const v of a) arr.push(snapshotPair(v, b, pairMap));
    return arr;
  }
  const out = {};
  pairMap.set(a, out);
  for (const k of Object.keys(a)) out[k] = snapshotPair(a[k], b, pairMap);
  return out;
}

test('M1027 createSegmentDrawPlan matches pinned baseline across multi-backdrop/clip segments', () => {
  assert.equal(typeof current.createSegmentDrawPlan, 'function');
  assert.equal(typeof current.planBackdropDrawSegments, 'function');
  assert.deepEqual(
    Object.keys(current).sort(),
    Object.keys(baseline).sort(),
    'runtime module export surface unchanged',
  );

  const rng = makeRng(0x1027cafe);
  const plans = [buildRichPlan(), buildRichPlan(), { items: [] }];
  plans[1].backgroundLayers = undefined;
  plans[1].filters = undefined;
  plans[1].meta = undefined;
  plans[1].gradTable = null;
  delete plans[1].batches;
  delete plans[1].batchesInfo;

  let caseIdx = 0;
  for (const plan of plans) {
    const segments = buildSegments(plan);
    for (const seg of segments) {
      for (const lutArg of [null, new Map([[0, 0]])]) {
        const expected = baseline.createSegmentDrawPlan(plan, seg, lutArg);
        const actual = current.createSegmentDrawPlan(plan, seg, lutArg);
        assert.deepStrictEqual(actual, expected, `case ${caseIdx} deepStrictEqual`);
        assert.deepStrictEqual(Reflect.ownKeys(actual || {}), Reflect.ownKeys(expected || {}), `case ${caseIdx} key order`);
        if (actual && expected) {
          for (const k of ['boxes', 'textRuns', 'images', 'backgroundLayers', 'backdropBlurs']) {
            if (Array.isArray(expected[k]) && expected[k].length > 0) {
              assert.notStrictEqual(actual[k], expected[k], `${k} array must be fresh`);
            }
          }
        }
        caseIdx += 1;
      }
    }
  }

  assert.strictEqual(current.createSegmentDrawPlan(null, {}), null);
  assert.strictEqual(current.createSegmentDrawPlan({}, { drawItems: 'x' }), null);
  assert.deepStrictEqual(current.createSegmentDrawPlan({}, { drawItems: [] }), baseline.createSegmentDrawPlan({}, { drawItems: [] }));

  const rich = buildRichPlan();
  const segs = current.planBackdropDrawSegments(rich);
  assert.ok(segs.length >= 3, 'rich plan produces multiple backdrop-separated segments');

  const refA = baseline.createSegmentDrawPlan(rich, segs[1], null);
  const beforeA = snapshotPair(refA);
  const out1 = current.createSegmentDrawPlan(rich, segs[1], null);
  out1.items.reverse();
  out1.itemCount = -1;
  if (Array.isArray(out1.boxes)) {
    out1.boxes.length = 0;
  }
  if (Array.isArray(out1.textRuns) && out1.textRuns[0]) out1.textRuns[0].itemIndex = 99999;
  if (out1.filters && out1.filters[0]) out1.filters[0].injected = true;
  if (out1.backgroundLayers && out1.backgroundLayers[0] && out1.backgroundLayers[0].layers[0]) {
    out1.backgroundLayers[0].layers[0].itemIndex = 77777;
  }
  out1.injectedTop = 'pollute';
  delete out1.gradTable;

  const out2 = current.createSegmentDrawPlan(rich, segs[1], null);
  const out2Compare = { ...out2, meta: out2.meta === out2.items ? 'SELF_META' : out2.meta };
  assert.deepStrictEqual(out2, baseline.createSegmentDrawPlan(rich, segs[1], null), 'later call unpolluted');
  assert.deepStrictEqual(refA, beforeA, 'baseline oracle result unpolluted');
  void out2Compare;
  assert.strictEqual(out2.meta, out2.items, 'meta aliases segment items just like baseline');

  for (let iter = 0; iter < 120; iter += 1) {
    const n = Math.floor(rng() * 30);
    const drawItems = [];
    for (let k = 0; k < n; k += 1) {
      const pick = rng();
      let item;
      if (pick < 0.12) item = { role: 'filter', filter: { steps: [] }, texOrAtlasPage: Math.floor(rng() * 4) };
      else if (pick < 0.2) item = { role: 'group-open' };
      else if (pick < 0.25) item = null;
      else item = { kind: 1, texOrAtlasPage: rng() * 6 - 1, idx: k };
      const fiPick = rng();
      const fullIndex = fiPick < 0.75
        ? Math.floor(rng() * 40) - 5
        : (fiPick < 0.85 ? 1e8 + k * 1e6 : fiPick < 0.92 ? k + 0.5 : `k${k}`);
      drawItems.push({ item, fullIndex });
    }
    const seg = {
      drawItems,
      backdropItems: rng() < 0.7 ? [{ item: { kind: 9 }, itemIndex: 2 }] : null,
      filterItems: rng() < 0.5 ? [{ item: { role: 'filter' }, itemIndex: 4 }] : [],
    };
    const a = current.createSegmentDrawPlan(rich, seg, null);
    const b = baseline.createSegmentDrawPlan(rich, seg, null);
    assert.deepStrictEqual(a, b, `random seg ${iter} parity`);
  }
});

function buildRichTextTree(rng) {
  let nextId = 100;
  const allText = [];
  const mkText = (text, field = 'textContent') => {
    const node = { nodeType: 3, nodeId: nextId++, tagName: '#TEXT' };
    if (field === 'tagAlias') node.tagName = '#TEXT_NODE';
    node[field === 'tagAlias' ? 'textContent' : field] = text;
    allText.push(node);
    return node;
  };
  const mkEl = (tag, kids, childKey = 'childNodes') => {
    const el = { nodeType: 1, nodeId: nextId++, tagName: tag };
    el[childKey] = kids;
    for (const k of kids) if (k && typeof k === 'object') k.parentNode = el;
    return el;
  };

  const t1 = mkText('Score: 1200');
  const t2 = mkText('hp 85/100', 'data');
  const t3 = mkText('coin x42', 'nodeValue');
  const t4 = mkText('buff++', 'text');
  const t5 = mkText('', 'textContent');
  const t6 = mkText('fallback-tc-nonstring', 'data');
  Object.defineProperty(t6, 'textContent', { get() { return 123; }, configurable: true });
  const t7 = mkText('unused', 'data');
  Object.defineProperty(t7, 'textContent', { get() { throw new Error('tc getter throws'); }, configurable: true });
  Object.defineProperty(t7, 'data', { get() { throw new Error('data getter throws'); }, configurable: true });
  Object.defineProperty(t7, 'nodeValue', { get() { return 'from-nodeValue-after-throw'; }, configurable: true });
  const t8 = { nodeType: 3, nodeId: nextId++, tagName: '#TEXT' };
  allText.push(t8);

  const specialA = { nodeType: 8, nodeId: nextId++, tagName: '#TEXT', textContent: 'via-tagName-TEXT' };
  const specialB = { tagName: '#TEXT_NODE', textContent: 'via-TEXT_NODE-no-nodeType' };
  allText.push(specialA, specialB);

  const el1 = mkEl('DIV', [t1, t2, mkEl('SPAN', [t3, t4])]);
  const el2 = mkEl('SECTION', [t5, t6, t7, t8], 'children');
  const el3 = mkEl('UL', [mkEl('LI', [specialA, specialB])]);
  const root = mkEl('DIV', [el1, mkText('root direct'), el2, el3]);

  const junkBranch = mkEl('ASIDE', [null, undefined, 42, 'str', false, { nodeType: 1, tagName: 'EMPTY' }]);
  root.childNodes.push(junkBranch);
  if (rng() > -1) {
    el1.childNodes.push(el1);
    el2.children.push(t1);
    root.childNodes.push(t1);
  }
  const allElements = [root, el1, el2, el3];
  const visitEls = (el) => {
    const kids = el.childNodes || el.children || [];
    for (const k of kids) {
      if (k && k.nodeType === 1 && !allElements.includes(k)) {
        allElements.push(k);
        visitEls(k);
      }
    }
  };
  visitEls(root);
  return { root, allText, allElements, mkText, mkEl };
}

function createFrameRig(api, tree, hooks = {}) {
  const { root, allElements } = tree;
  const rows = new Map();
  const boxes = new Map();
  for (const [i, el] of allElements.entries()) {
    rows.set(el, baseRow([0.1 + (i % 5) * 0.1, 0.2, 0.3, 1]));
    boxes.set(el, { x: 4, y: 10 + i * 22, width: 180, height: 20 });
  }
  for (const t of tree.allText) {
    boxes.set(t, { x: 8, y: 12, width: 60, height: 14 });
  }
  const tables = createSideTables();
  const layoutDirtyOrders = [];
  const counts = { layoutTree: 0, layoutText: 0, drawPlan: 0 };
  const styleResolver = {
    styleOf: (n) => rows.get(n) || null,
    resolveTree() {
      return { styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables };
    },
    resolveDirty() {
      return {
        styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables,
        recomputedNodes: [...rows.keys()], recomputedCount: rows.size,
      };
    },
    getStyleRecordV2(node, pseudo) {
      if (pseudo !== undefined && pseudo !== null) return null;
      return rows.get(node) || null;
    },
    getStyleRecordV2SideTables() { return tables; },
  };
  const layoutEngine = {
    layoutTree(_root, options) {
      counts.layoutTree += 1;
      if (options && Array.isArray(options.dirtyNodes)) layoutDirtyOrders.push(options.dirtyNodes.map((n) => n.nodeId ?? n.tagName));
      if (hooks.onLayoutTree) hooks.onLayoutTree(options, runtime);
      return { layoutOf: (n) => boxes.get(n) || null, nodes: boxes };
    },
  };
  const fontEngine = {
    layoutTree() {},
    layoutText(node) {
      counts.layoutText += 1;
      if (!node || node.nodeType !== 3) return null;
      let text = '';
      try { if (typeof node.textContent === 'string') text = node.textContent; } catch { /* ignore */ }
      if (!text && typeof node.data === 'string') text = node.data;
      if (!text && typeof node.nodeValue === 'string') text = node.nodeValue;
      if (!text && typeof node.text === 'string') text = node.text;
      if (!text) return null;
      return { runs: [{ text, rect: [12, 14, 60, 16] }] };
    },
  };
  const renderer = {
    beginFrame() {},
    drawPlan(input) {
      counts.drawPlan += 1;
      return { drawCalls: 1, instanceCount: input.count, drawMs: 0.1, textureUploads: 0 };
    },
    endFrame() {},
  };
  let clock = 1000;
  const runtime = api.createAirRuntime({
    renderPlanCore: makeCoreBinding(),
    styleResolver,
    layoutEngine,
    fontEngine,
    renderer,
    viewport: { width: 320, height: 240, dpr: 1 },
    now: () => { clock += 1; return clock; },
  });
  runtime.init({ root });
  return { runtime, layoutDirtyOrders, counts };
}

function normalizeFrameResult(res) {
  if (!res || typeof res !== 'object') return res;
  const out = { ...res };
  if (out.boxes instanceof Map) out.boxes = `Map(${out.boxes.size})`;
  if ('error' in out && out.error) out.error = String(out.error.message || out.error);
  return out;
}

test('M1027 scanTextContents frame parity across mixed subtree, duplicate, cyclic and getter trees', () => {
  const rng = makeRng(0x5ca17ea);
  const cloneTree = () => buildRichTextTree(rng);

  for (let scenario = 0; scenario < 2; scenario += 1) {
    const tA = cloneTree();
    const tB = cloneTree();
    const ra = createFrameRig(baseline, tA);
    const rb = createFrameRig(current, tB);

    for (let frame = 0; frame < 24; frame += 1) {
      if (frame === 0 || frame === 5) {
        // initial + mutated dirty frame
      }
      if (frame > 0) {
        for (const t of tA.allText) {
          if (t.nodeId % 3 === frame % 3) {
            const desc = Object.getOwnPropertyDescriptor(t, 'textContent');
            if (desc && 'value' in desc) t.textContent = `s${scenario}-f${frame}-${t.nodeId}`;
            else {
              const dDesc = Object.getOwnPropertyDescriptor(t, 'data');
              if (dDesc && 'value' in dDesc) t.data = `d${scenario}-f${frame}-${t.nodeId}`;
            }
          }
        }
        for (const t of tB.allText) {
          if (t.nodeId % 3 === frame % 3) {
            const desc = Object.getOwnPropertyDescriptor(t, 'textContent');
            if (desc && 'value' in desc) t.textContent = `s${scenario}-f${frame}-${t.nodeId}`;
            else {
              const dDesc = Object.getOwnPropertyDescriptor(t, 'data');
              if (dDesc && 'value' in dDesc) t.data = `d${scenario}-f${frame}-${t.nodeId}`;
            }
          }
        }
      }
      if (frame === 4 || frame === 12) {
        const la = tA.root.childNodes;
        const lb = tB.root.childNodes;
        la.push(la[1]);
        lb.push(lb[1]);
      }
      if (frame === 8) {
        tA.root.childNodes.reverse();
        tB.root.childNodes.reverse();
      }
      const outA = normalizeFrameResult(ra.runtime.renderFrame(frame * 16 + 16));
      const outB = normalizeFrameResult(rb.runtime.renderFrame(frame * 16 + 16));
      assert.deepStrictEqual(outB, outA, `scenario ${scenario} frame ${frame} result parity`);
      assert.deepStrictEqual(rb.layoutDirtyOrders, ra.layoutDirtyOrders, `scenario ${scenario} frame ${frame} layout dirty order`);
      assert.deepStrictEqual(rb.counts, ra.counts, `scenario ${scenario} frame ${frame} counts`);
      const diagA = ra.runtime.getDiagnostics().renderedRuns
        .filter((r) => r.kind === 'text')
        .map((r) => ({ text: r.text, x: r.rect && r.rect[0], y: r.rect && r.rect[1] }));
      const diagB = rb.runtime.getDiagnostics().renderedRuns
        .filter((r) => r.kind === 'text')
        .map((r) => ({ text: r.text, x: r.rect && r.rect[0], y: r.rect && r.rect[1] }));
      assert.deepStrictEqual(diagB, diagA, `scenario ${scenario} frame ${frame} rendered text runs`);
    }

    for (let i = 0; i < 10; i += 1) {
      const la = ra.runtime.ensureLayoutCurrent(500 + i);
      const lb = rb.runtime.ensureLayoutCurrent(500 + i);
      assert.deepStrictEqual(normalizeFrameResult(lb), normalizeFrameResult(la));
    }
    const stA = ra.runtime.getStats();
    const stB = rb.runtime.getStats();
    for (const k of ['mounted', 'ready', 'framesAttempted', 'renderedFrames', 'failedFrames']) {
      assert.equal(stB[k], stA[k], `stats.${k}`);
    }
    ra.runtime.stop();
    rb.runtime.stop();
  }
});

test('M1027 scanTextContents handles reentrant layout callback and failure-retry identically to baseline', () => {
  let reentrantSeenA = 0;
  let reentrantSeenB = 0;
  const treeA = buildRichTextTree(makeRng(7));
  const treeB = buildRichTextTree(makeRng(7));
  let innerA = 0;
  let innerB = 0;
  const ra = createFrameRig(baseline, treeA, {
    onLayoutTree() {
      const r = ra.runtime.ensureLayoutCurrent(999);
      if (r.reentrant) innerA += 1;
      if (reentrantSeenA < 1) {
        reentrantSeenA += 1;
        treeA.allText[0].textContent = 'mutated-in-callback';
      }
    },
  });
  const rb = createFrameRig(current, treeB, {
    onLayoutTree() {
      const r = rb.runtime.ensureLayoutCurrent(999);
      if (r.reentrant) innerB += 1;
      if (reentrantSeenB < 1) {
        reentrantSeenB += 1;
        treeB.allText[0].textContent = 'mutated-in-callback';
      }
    },
  });

  for (let f = 0; f < 8; f += 1) {
    assert.deepStrictEqual(
      normalizeFrameResult(rb.runtime.renderFrame(1000 + f * 20)),
      normalizeFrameResult(ra.runtime.renderFrame(1000 + f * 20)),
    );
    assert.deepStrictEqual(rb.layoutDirtyOrders, ra.layoutDirtyOrders);
  }
  assert.ok(innerA > 0 && innerB > 0);
  assert.equal(innerB, innerA);
  ra.runtime.stop();
  rb.runtime.stop();
});
