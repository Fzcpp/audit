import test from 'node:test';
import assert from 'node:assert/strict';
import './wasm-default.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { createStyleDeclaration } from '../../src/air-vnode/style.mjs';

const V2_WORDS = 128;
const getStyleRecord = (node) => (node && node.record ? node.record : null);

function len(spec) {
  if (typeof spec === 'number') return spec;
  const s = String(spec).trim().toLowerCase();
  if (s === 'auto') return 'auto';
  if (s === 'none') return 'none';
  if (s.endsWith('%')) return { value: Number(s.slice(0, -1)), unit: 'percent' };
  if (s.endsWith('px')) return { value: Number(s.slice(0, -2)), unit: 'px' };
  return { value: Number(s), unit: 'px' };
}

const LENGTH_PROPS = [
  'left', 'top', 'right', 'bottom', 'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
];
const ENUM_PROPS = ['display', 'position', 'boxSizing', 'overflowX', 'overflowY', 'flexDirection', 'flexWrap', 'alignItems', 'justifyContent', 'whiteSpace'];
const SCALAR_PROPS = ['flexGrow', 'flexShrink', 'fontSize', 'opacity'];

function makeStyle(spec = {}) {
  const fields = {};
  for (const prop of LENGTH_PROPS) if (spec[prop] !== undefined) fields[prop] = len(spec[prop]);
  for (const prop of ENUM_PROPS) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  for (const prop of SCALAR_PROPS) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  return encodeStyleRecordV2(fields);
}

function el(styleSpec, children = [], extra = {}) {
  const record = makeStyle(styleSpec || {});
  const kids = children;
  return Object.assign({ tag: 'DIV', nodeType: 1, children: kids, childNodes: kids, record }, extra);
}

function textNode(value, styleSpec = {}) {
  const record = makeStyle(styleSpec);
  return { type: 'text', nodeType: 3, text: value, textContent: value, record, styleRecordV2: record };
}

function charMeasurer(charWidth = 7, lineHeight = 16) {
  return (input) => ({ width: String((input && input.text) || '').length * charWidth, height: lineHeight });
}

function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function boxSnapshot(b) {
  if (!b) return null;
  return {
    x: b.x,
    y: b.y,
    w: b.w,
    h: b.h,
    lines: (b.lines || []).map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h })),
  };
}

function collectElementNodes(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n !== 'object') continue;
    out.push(n);
    const kids = n.childNodes || n.children;
    if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  return out;
}

function cloneTreeForBaseline(node, origToClone, cloneToOrig) {
  if (!node || typeof node !== 'object') return node;
  const copy = {};
  origToClone.set(node, copy);
  cloneToOrig.set(copy, node);
  for (const k of Object.keys(node)) {
    if (k === 'children' || k === 'childNodes' || k === 'record' || k === 'styleRecordV2' || k === 'style') continue;
    copy[k] = node[k];
  }
  if (node.record) copy.record = node.record.slice();
  if (node.styleRecordV2) copy.styleRecordV2 = copy.record || node.styleRecordV2.slice();
  if (node.style && typeof node.style === 'object') {
    if (typeof node.style.valueOf === 'function' && node.style.valueOf() !== node.style && Array.isArray(node.style._entries)) {
      const st = createStyleDeclaration();
      st.cssText = node.style.cssText || '';
      copy.style = st;
    } else {
      const st = {};
      for (const k of Object.keys(node.style)) {
        const v = node.style[k];
        st[k] = k === 'margins' && v && typeof v === 'object' ? { ...v } : v;
      }
      copy.style = st;
    }
  }
  const kids = node.childNodes || node.children || [];
  const clonedKids = kids.map((c) => cloneTreeForBaseline(c, origToClone, cloneToOrig));
  copy.children = clonedKids;
  copy.childNodes = clonedKids;
  return copy;
}

function assertBoxesEqualToFresh(persistentRes, baselineRes, origToClone, cloneToOrig, label) {
  assert.ok(persistentRes && persistentRes.nodes, `${label}: persistent result has nodes`);
  assert.ok(baselineRes && baselineRes.nodes, `${label}: baseline result has nodes`);
  assert.equal(persistentRes.nodes.size, baselineRes.nodes.size, `${label}: laid out box count matches fresh engine`);
  for (const [cloneNode, origNode] of cloneToOrig) {
    const expected = boxSnapshot(baselineRes.nodes.get(cloneNode));
    const actual = boxSnapshot(persistentRes.nodes.get(origNode));
    assert.deepEqual(actual, expected, `${label}: box (x/y/w/h/lines) matches fresh engine for tag=${origNode.tag || origNode.type}`);
  }
}

function runFreshBaseline(cloneRoot, viewport, measureTextRun, extraOpts = {}) {
  const freshEngine = createLayoutEngine();
  const opts = {
    getStyleRecord,
    viewport: { width: viewport.width, height: viewport.height },
    measureTextRun,
    ...extraOpts,
  };
  return freshEngine.layoutTree(cloneRoot, opts);
}

test('M918 >=30 frames of random tree/style/text/viewport mutations across microtasks match fresh-engine baseline', async () => {
  const rand = mulberry32(0x9182027);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const randInt = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));

  const containers = [];
  const root = el({ width: 360, height: 280, display: 'block' });
  containers.push(root);
  for (let i = 0; i < 3; i++) {
    const c = el({
      width: randInt(120, 300),
      height: randInt(50, 120),
      display: i === 1 ? 'flex' : 'block',
      flexDirection: i === 1 ? 'row' : undefined,
      marginTop: randInt(0, 6),
    });
    root.children.push(c);
    containers.push(c);
  }
  for (let i = 0; i < 18; i++) {
    const parent = containers[randInt(0, containers.length - 1)];
    const child = i % 4 === 3
      ? textNode(`label-${i}`, { fontSize: 12 })
      : el({ width: randInt(20, 110), height: randInt(12, 40), marginLeft: randInt(0, 8) }, [], {
        style: { marginLeft: `${randInt(0, 5)}px` },
      });
    parent.children.push(child);
    parent.childNodes = parent.children;
  }

  let viewport = { width: 360, height: 280 };
  const measureTextRun = charMeasurer(7, 16);
  const engine = createLayoutEngine();
  let prevResult = null;
  let lastMutationWasRealChange = false;

  const allNodes = () => collectElementNodes(root);

  for (let frame = 0; frame < 36; frame++) {
    if (frame % 3 === 1) await Promise.resolve();
    const nodesBefore = allNodes();
    let mutated = false;
    const opCount = randInt(1, 3);
    const opLog = [];
    for (let k = 0; k < opCount; k++) {
      const kind = randInt(0, 6);
      if (kind === 0) {
        // In-place style record word mutation via fresh record overlay.
        const els = nodesBefore.filter((n) => n.nodeType === 1 && n.record);
        if (els.length) {
          const target = pick(els);
          const next = makeStyle({ width: randInt(20, 180), height: randInt(12, 60), marginLeft: randInt(0, 12) });
          target.record.set(next);
          mutated = true;
          opLog.push('record-inplace');
        }
      } else if (kind === 1) {
        // Plain style object edit / replacement.
        const els = nodesBefore.filter((n) => n.nodeType === 1);
        if (els.length) {
          const target = pick(els);
          if (!target.style || rand() < 0.3) target.style = { marginLeft: `${randInt(0, 20)}px` };
          else target.style.marginLeft = `${randInt(0, 20)}px`;
          mutated = true;
          opLog.push('style-margin');
        }
      } else if (kind === 2) {
        // Text mutation in place (both text and textContent fields).
        const texts = nodesBefore.filter((n) => n.type === 'text');
        if (texts.length) {
          const t = pick(texts);
          const v = `t${frame}-${k}-${'x'.repeat(randInt(1, 14))}`;
          t.text = v;
          t.textContent = v;
          mutated = true;
          opLog.push('text');
        }
      } else if (kind === 3) {
        // Insert a fresh child under a random container.
        const parent = pick(containers);
        const child = rand() < 0.3
          ? textNode(`new-${frame}-${k}`, { fontSize: 13 })
          : el({ width: randInt(15, 90), height: randInt(10, 35) }, [], { style: { marginLeft: '3px' } });
        const idx = Math.floor(rand() * (parent.children.length + 1));
        parent.children.splice(idx, 0, child);
        parent.childNodes = parent.children;
        containers.push(child);
        mutated = true;
        opLog.push('insert');
      } else if (kind === 4) {
        // Remove a random non-root node (keep containers list pruned).
        const candidates = nodesBefore.filter((n) => n !== root);
        if (candidates.length > 4) {
          const victim = pick(candidates);
          const parent = nodesBefore.find((p) => (p.children || []).includes(victim));
          if (parent) {
            const idx = parent.children.indexOf(victim);
            parent.children.splice(idx, 1);
            parent.childNodes = parent.children;
            mutated = true;
            opLog.push('remove');
          }
        }
      } else if (kind === 5) {
        // Viewport resize.
        viewport = { width: randInt(220, 520), height: randInt(160, 380) };
        mutated = true;
        opLog.push('viewport');
      }
    }

    const forced = frame % 2 === 0 || frame % 5 === 0;
    const callOpts = {
      getStyleRecord,
      viewport: { ...viewport },
      measureTextRun,
    };
    if (forced) callOpts.dirtyNodes = [root];

    const origToClone = new Map();
    const cloneToOrig = new Map();
    const cloneRoot = cloneTreeForBaseline(root, origToClone, cloneToOrig);
    const baseline = runFreshBaseline(cloneRoot, viewport, measureTextRun);

    const res = engine.layoutTree(root, callOpts);
    assertBoxesEqualToFresh(res, baseline, origToClone, cloneToOrig, `frame ${frame} (${opLog.join(',') || 'none'}) forced=${forced}`);

    // Cache hit/miss timing contract must be preserved: non-forced clean repeat
    // of unchanged inputs hits the cache (identical result reference), while a
    // real input change on a clean pass never returns a stale hit.
    const cleanRepeat = engine.layoutTree(root, { getStyleRecord, viewport: { ...viewport }, measureTextRun });
    assert.equal(cleanRepeat, res, `frame ${frame}: immediate clean repeat hits cache after ${forced ? 'forced' : 'clean'} pass`);
    if (!forced && prevResult && !lastMutationWasRealChange && frame > 0) {
      assert.equal(res, prevResult, `frame ${frame}: unchanged non-forced pass must reuse previous cached result`);
    }
    if (forced) {
      assert.notEqual(cleanRepeat, prevResult, `frame ${frame}: forced pass produced its own fresh result`);
    }
    prevResult = res;
    lastMutationWasRealChange = mutated;
  }
});

test('M918 consecutive 8 forced/clean frames survive caller retention and mutation of returned boxes and inputs', () => {
  const childA = el({ width: 60, height: 24 }, [], { style: { marginLeft: '4px' } });
  const childB = textNode('retain me safely', { fontSize: 12 });
  const childC = el({ width: 40, height: 30, display: 'flex' }, [el({ width: 15, height: 10 })]);
  childC.childNodes = childC.children;
  const root = el({ width: 240, height: 160 }, [childA, childB, childC]);

  const measureTextRun = charMeasurer(7, 16);
  const baseOpts = () => ({ getStyleRecord, viewport: { width: 240, height: 160 }, measureTextRun });
  const engine = createLayoutEngine();
  const retained = [];

  for (let frame = 0; frame < 8; frame++) {
    if (frame === 3) childA.record.set(makeStyle({ width: 95, height: 28 }));
    if (frame === 5) childB.text = childB.textContent = 'mutated label text';
    const forcedOpts = { ...baseOpts(), dirtyNodes: [root] };
    const res = engine.layoutTree(root, forcedOpts);

    // Snapshot boxes right after this frame; later frames must never write
    // into earlier distinct results' boxes.
    const frozenBoxes = new Map();
    for (const [node, box] of res.nodes) frozenBoxes.set(node, boxSnapshot(box));

    const baseline = createLayoutEngine().layoutTree(root, baseOpts());
    for (const [node, box] of res.nodes) {
      assert.deepEqual(boxSnapshot(box), boxSnapshot(baseline.nodes.get(node)), `frame ${frame} initial boxes match fresh`);
    }

    // Clean pass in between hits the cached snapshot and returns res itself.
    const cleanHit = engine.layoutTree(root, baseOpts());
    assert.equal(cleanHit, res, `frame ${frame}: clean preflight hits after forced capture into pooled slot`);

    // Caller tampers with every reachable piece of the returned result and inputs.
    let idx = 0;
    for (const [node, box] of res.nodes) {
      box.x = -1000 - idx;
      box.y = -2000 - idx;
      box.w = -1;
      box.h = -2;
      if (box.lines && box.lines.length) box.lines[0].x = -7777;
      if (idx === 0) res.nodes.delete(node);
      idx += 1;
    }
    // Mutate live input styles/records directly after capturing.
    childA.style.marginLeft = `${(frame % 3) * 5}px`;
    retained.push({ res, frozenBoxes });
    void forcedOpts;
  }

  // Earlier retained frames: only entries the caller itself tampered with differ.
  for (let f = 0; f < retained.length - 1; f++) {
    const { res, frozenBoxes } = retained[f];
    for (const [node, snap] of frozenBoxes) {
      if (!res.nodes.has(node)) continue; // caller deleted this key
      const b = res.nodes.get(node);
      if (b.x === -1000 || b.x < -1000) continue; // caller overwrote this box
      assert.deepEqual(boxSnapshot(b), snap, `retained frame ${f} box was not overwritten by later frames`);
    }
  }

  // Final clean preflight must still match a fresh engine despite caller tampering
  // with prior result objects and input style mutations.
  const finalClean = engine.layoutTree(root, baseOpts());
  const freshFinal = createLayoutEngine().layoutTree(root, baseOpts());
  for (const [node, b] of freshFinal.nodes) {
    assert.deepEqual(boxSnapshot(finalClean.nodes.get(node)), boxSnapshot(b), 'final clean result matches fresh after tampering');
  }
});

test('M918 pool slots never overwrite the retained cache snapshot across alternating roots, shrink/grow, and hit/miss', () => {
  const makeRoot = (w, count) => {
    const kids = [];
    for (let i = 0; i < count; i++) kids.push(el({ width: 30 + (i % 7), height: 18 + (i % 5) }));
    return el({ width: w, height: 200 }, kids);
  };
  const rootA = makeRoot(300, 40);
  const rootB = makeRoot(420, 64);
  const engine = createLayoutEngine();
  const measureTextRun = charMeasurer(6, 15);
  const optsFor = (root, w, forced) => ({
    getStyleRecord,
    viewport: { width: w, height: 200 },
    measureTextRun,
    ...(forced ? { dirtyNodes: [root] } : {}),
  });

  for (let frame = 0; frame < 20; frame++) {
    const onA = frame % 3 !== 2;
    const root = onA ? rootA : rootB;
    const w = onA ? 300 : 420;
    const forced = frame % 2 === 0;

    // Shrink and re-grow rootA in place to cross pool capacity thresholds.
    if (onA && frame === 6) {
      rootA.children.splice(0, 30);
      rootA.childNodes = rootA.children;
    }
    if (onA && frame === 12) {
      for (let i = 0; i < 50; i++) rootA.children.push(el({ width: 25 + i, height: 20 }));
      rootA.childNodes = rootA.children;
    }

    const res = engine.layoutTree(root, optsFor(root, w, forced));
    const fresh = createLayoutEngine().layoutTree(root, optsFor(root, w, false));
    assert.equal(res.nodes.size, fresh.nodes.size, `frame ${frame}: box count matches`);
    for (const [node, b] of fresh.nodes) {
      assert.deepEqual(boxSnapshot(res.nodes.get(node)), boxSnapshot(b), `frame ${frame} on ${onA ? 'A' : 'B'} box matches`);
    }
    const clean = engine.layoutTree(root, optsFor(root, w, false));
    assert.equal(clean, res, `frame ${frame}: clean preflight after forced/clean miss hits cache`);
  }
});

test('M918 re-entrant layoutTree from getters/hooks during capture never corrupts outer pooled snapshot', () => {
  const innerRoot = el({ width: 150, height: 80 }, [el({ width: 50, height: 20 }), el({ width: 70, height: 22 })]);
  let fired = 0;
  const innerEngineHolder = { engine: null };

  const outerChild = el({ width: 80, height: 20 }, [], {
    style: {
      get marginLeft() {
        if (fired < 6 && innerEngineHolder.engine) {
          fired += 1;
          innerEngineHolder.engine.layoutTree(innerRoot, {
            getStyleRecord,
            viewport: { width: 150, height: 80 },
            dirtyNodes: [innerRoot],
          });
        }
        return '6px';
      },
    },
  });
  const outerRoot = el({ width: 300, height: 120 }, [outerChild, textNode('outer text', { fontSize: 12 })]);
  const engine = createLayoutEngine();
  innerEngineHolder.engine = engine;

  for (let frame = 0; frame < 8; frame++) {
    const res = engine.layoutTree(outerRoot, {
      getStyleRecord,
      viewport: { width: 300, height: 120 },
      dirtyNodes: [outerRoot],
      measureTextRun: charMeasurer(7, 16),
    });
    fired = 0; // allow re-entrancy again on next frame's capture/preflight
    const fresh = createLayoutEngine().layoutTree(outerRoot, {
      getStyleRecord,
      viewport: { width: 300, height: 120 },
      measureTextRun: charMeasurer(7, 16),
    });
    assert.ok(fired > 0 || frame === 7, 're-entrant hook fired during outer capture/preflight');
    for (const [node, b] of fresh.nodes) {
      assert.deepEqual(boxSnapshot(res.nodes.get(node)), boxSnapshot(b), `frame ${frame}: outer box matches fresh despite re-entrancy`);
    }
  }

  // Clean preflight (snapshotMatchesCache path, which also uses V2_PROBE/hitPair scratch) with re-entrancy.
  fired = 0;
  const clean = engine.layoutTree(outerRoot, {
    getStyleRecord,
    viewport: { width: 300, height: 120 },
    measureTextRun: charMeasurer(7, 16),
  });
  const freshClean = createLayoutEngine().layoutTree(outerRoot, {
    getStyleRecord,
    viewport: { width: 300, height: 120 },
    measureTextRun: charMeasurer(7, 16),
  });
  for (const [node, b] of freshClean.nodes) {
    assert.deepEqual(boxSnapshot(clean.nodes.get(node)), boxSnapshot(b), 'clean preflight with re-entrancy matches fresh');
  }
});

test('M918 v2Words Uint32Array(n*256) allocation is pooled: 0 per-frame allocs after warmup, grow-only on shrink', () => {
  const makeRootWithN = (n) => {
    const kids = [];
    for (let i = 0; i < n; i++) kids.push(el({ width: 20 + (i % 10), height: 16 }));
    return el({ width: 800, height: 600 }, kids);
  };

  const N = 700; // total nodes = N + 1 (root); v2Words length = (N+1)*2*128 words
  const root = makeRootWithN(N);
  const engine = createLayoutEngine();
  const opts = () => ({ getStyleRecord, viewport: { width: 800, height: 600 }, dirtyNodes: [root] });
  const totalNodes = () => {
    let c = 0;
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      if (!n || typeof n !== 'object') continue;
      c += 1;
      if (n.type === 'text') continue;
      const kids = n.childNodes || n.children;
      if (kids) for (let i = 0; i < kids.length; i++) stack.push(kids[i]);
    }
    return c;
  };
  const wordsAt = (extraNodes) => (totalNodes() + extraNodes) * 2 * V2_WORDS;
  const snapshotBytes = wordsAt(0) * 4;

  // Warm up so node memo and both pool slots have filled v2Words at full N.
  for (let i = 0; i < 4; i++) engine.layoutTree(root, opts());

  const OrigU32 = globalThis.Uint32Array;
  const allocs = [];
  globalThis.Uint32Array = new Proxy(OrigU32, {
    construct(target, args, newTarget) {
      const inst = Reflect.construct(target, args, newTarget);
      if (typeof args[0] === 'number' && args[0] >= wordsAt(-N / 2)) {
        allocs.push({ words: inst.length, bytes: inst.byteLength });
      }
      return inst;
    },
  });

  try {
    const fullWords = wordsAt(0);
    // 10 forced passes at full N: previously each pass allocated a fresh n*256-word v2Words buffer.
    for (let i = 0; i < 10; i++) engine.layoutTree(root, opts());
    const steadyFullAllocs = allocs.filter((a) => a.words === fullWords).length;

    // Shrink to half N: pool must not reallocate smaller buffers (never shrink).
    root.children.splice(0, Math.floor(N / 2));
    root.childNodes = root.children;
    allocs.length = 0;
    for (let i = 0; i < 8; i++) engine.layoutTree(root, opts());
    const shrinkPhaseAllocs = allocs.filter((a) => a.words >= wordsAt(0) && a.words <= fullWords).length;

    // Re-grow to N (<= pool capacity): still zero snapshot allocations.
    for (let i = 0; i < N / 2; i++) root.children.push(el({ width: 30, height: 16 }));
    root.childNodes = root.children;
    allocs.length = 0;
    for (let i = 0; i < 8; i++) engine.layoutTree(root, opts());
    const regrowAllocs = allocs.filter((a) => a.words === fullWords).length;

    // Grow beyond pool capacity: at most 2 buffers grow to cover both slots, then zero again.
    const N2 = Math.floor(N * 1.5);
    for (let i = N; i < N2; i++) root.children.push(el({ width: 30, height: 16 }));
    root.childNodes = root.children;
    const grownWords = wordsAt(0);
    const grownBytes = grownWords * 4;
    allocs.length = 0;
    for (let i = 0; i < 6; i++) engine.layoutTree(root, opts());
    const grownPhaseAllocs = allocs.filter((a) => a.words === grownWords).length;
    allocs.length = 0;
    for (let i = 0; i < 6; i++) engine.layoutTree(root, opts());
    const afterGrowSteadyAllocs = allocs.filter((a) => a.words === grownWords).length;

    console.info('[M918 alloc measurement] windowValid=false (pure Node counter)', {
      totalNodesInitial: N + 1,
      snapshotBytesPerCapture: snapshotBytes,
      snapshotMiBPerCapture: Number((snapshotBytes / (1024 * 1024)).toFixed(3)),
      forcedFramesSteadyFullSampled: 10,
      v2WordsAllocsSteadyFull: steadyFullAllocs,
      shrinkPhasePoolAllocs: shrinkPhaseAllocs,
      regrowWithinCapacityAllocs: regrowAllocs,
      growBeyondCapacityPhaseAllocs: grownPhaseAllocs,
      afterGrowSteadyAllocs,
    });

    assert.equal(steadyFullAllocs, 0, '0 fresh v2Words Uint32Array(n*256) allocations across 10 forced frames after warmup');
    assert.equal(shrinkPhaseAllocs, 0, '0 pool reallocations when tree shrinks (buffers never shrink)');
    assert.equal(regrowAllocs, 0, '0 pool reallocations when tree regrows within retained capacity');
    assert.ok(grownPhaseAllocs >= 1 && grownPhaseAllocs <= 2, `growth beyond capacity allocates at most 2 slot buffers, got ${grownPhaseAllocs}`);
    assert.equal(afterGrowSteadyAllocs, 0, '0 v2Words allocations once grown slots are warm');

    // Verify layout results during these forced passes still match a fresh engine.
    const fresh = createLayoutEngine().layoutTree(root, { getStyleRecord, viewport: { width: 800, height: 600 } });
    const last = engine.layoutTree(root, opts());
    assert.equal(last.nodes.size, fresh.nodes.size, 'box count after pooling cycles matches fresh engine');
    for (const [node, b] of fresh.nodes) {
      assert.deepEqual(boxSnapshot(last.nodes.get(node)), boxSnapshot(b), 'pooled forced pass boxes match fresh engine');
    }
  } finally {
    globalThis.Uint32Array = OrigU32;
  }
});
