// M42: minimal dirty rows on the persistent-session delta path.
//
// The bridge no longer marks every row dirty before `air_layout_relayout`;
// it diffs the submission state and sends only changed rows. The kernel
// restores clean cached subtrees from relative coordinates, which can drift
// by 1 ulp when a clean subtree moves, so the bridge proves bit-parity
// against the previous pass's consumer-visible output and expands the dirty
// set (then all rows, then full `set_tree`) on any divergence.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRustLayout, setDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_WORD, STYLE_V2_UNIT } from '../../src/air-contracts/style-record-v2.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
setDefaultLayoutWasmSource(WASM_BYTES);
const BASE_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES)).exports;

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(v) {
  f32Scratch[0] = v;
  return u32Scratch[0] >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function measureTextRun({ text }) {
  let width = 0;
  for (const ch of text) width += 7 + (ch.codePointAt(0) % 3);
  return { width, height: 19.2 };
}

function compareBoxes(label, actual, oracle) {
  assert.equal(actual.nodes.size, oracle.nodes.size, `${label}: node count`);
  for (const [node, box] of actual.nodes) {
    const expect = oracle.nodes.get(node);
    assert.ok(expect, `${label}: oracle is missing a node`);
    for (const key of ['x', 'y', 'w', 'h', 'contentX', 'contentY', 'contentW', 'contentH']) {
      assert.equal(f32Bits(box[key]), f32Bits(expect[key]), `${label}: ${key} bit mismatch (${box[key]} vs ${expect[key]})`);
    }
    assert.equal(box.lines.length, expect.lines.length, `${label}: line count`);
    for (let i = 0; i < box.lines.length; i += 1) {
      for (const key of ['x', 'y', 'w', 'h']) {
        assert.equal(
          f32Bits(box.lines[i][key]),
          f32Bits(expect.lines[i][key]),
          `${label}: line[${i}].${key} bit mismatch`,
        );
      }
    }
  }
}

// Count submitted layout rows the way rust-layout collects them (text nodes
// with empty text are skipped; every element counts).
function countLayoutRows(root) {
  const seen = new Set();
  const stack = [root];
  let rows = 0;
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const textLike = node.nodeType === 3;
    if (textLike) {
      const data = typeof node.text === 'string' ? node.text
        : (typeof node.textContent === 'string' ? node.textContent
          : (typeof node.data === 'string' ? node.data : ''));
      if (data === '') continue;
    }
    rows += 1;
    if (textLike) continue;
    const kids = node.childNodes !== undefined ? node.childNodes : node.children;
    if (kids) for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }
  return rows;
}

function spiedExports(counters) {
  const spy = {};
  for (const key of Object.keys(BASE_EXPORTS)) spy[key] = BASE_EXPORTS[key];
  spy.air_layout_set_tree = (...args) => {
    counters.setTree += 1;
    return BASE_EXPORTS.air_layout_set_tree(...args);
  };
  spy.air_layout_apply_delta = (...args) => {
    counters.applyDelta += 1;
    // Record the descriptor fields the bridge wrote: patch masks/parents and
    // the has_text_run_count / text_run_count / run-update header words.
    const deltaPtr = args[1] >>> 0;
    const dv = new DataView(BASE_EXPORTS.memory.buffer);
    const patchCount = dv.getUint32(deltaPtr + 76, true);
    const patchPtr = dv.getUint32(deltaPtr + 36, true);
    const masks = [];
    const parents = [];
    for (let i = 0; i < patchCount; i += 1) {
      const p = patchPtr + i * 52;
      masks.push(dv.getUint32(p + 8, true));
      parents.push(dv.getInt32(p + 12, true));
    }
    counters.lastDelta = {
      patchCount,
      masks,
      parents,
      hasTextRunCount: dv.getUint32(deltaPtr + 96, true),
      textRunCount: dv.getUint32(deltaPtr + 100, true),
      runUpdateCount: dv.getUint32(deltaPtr + 104, true),
      styleUpsertCount: dv.getUint32(deltaPtr + 88, true),
    };
    return BASE_EXPORTS.air_layout_apply_delta(...args);
  };
  spy.air_layout_relayout = (...args) => {
    counters.relayout += 1;
    counters.lastDirty = args[3] >>> 0;
    counters.dirtyCounts.push(counters.lastDirty);
    return BASE_EXPORTS.air_layout_relayout(...args);
  };
  return spy;
}

function freshBoxes(root, opts) {
  const fresh = createRustLayout();
  try {
    return fresh.layoutTree(root, opts);
  } finally {
    fresh.dispose();
  }
}

// ---------------------------------------------------------------------------
// v2 fixture fuzzer: random trees + random mutation sequences, every pass
// bit-compared against a brand new `set_tree` session (fresh full oracle).
// ---------------------------------------------------------------------------

function buildV2Fuzzer(seed) {
  const rng = mulberry32(seed);
  const pick = (values) => values[Math.floor(rng() * values.length)];
  const int = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));
  const words = ['alpha', 'beta', 'gamma', 'delta'];

  function style(role) {
    const fields = { display: 'block' };
    if (role === 'container') {
      fields.display = pick(['block', 'flex', 'flex']);
      if (fields.display === 'flex') {
        fields.flexDirection = pick(['row', 'column']);
        fields.alignItems = pick(['flex-start', 'stretch', 'center']);
        fields.gap = int(0, 8);
      }
      fields.width = rng() < 0.7 ? pick([200, 260, 320, 360]) : { value: pick([70, 100]), unit: '%' };
      if (rng() < 0.5) fields.height = int(40, 120);
    } else {
      fields.display = pick(['block', 'block', 'inline-block']);
      fields.width = pick([20, 40, 60, 80, 100]);
      fields.height = int(10, 40);
    }
    if (rng() < 0.4) fields.paddingLeft = int(0, 12);
    if (rng() < 0.4) fields.paddingTop = int(0, 12);
    if (rng() < 0.3) fields.marginLeft = pick([0, 4, 8, 'auto']);
    if (rng() < 0.3) fields.marginTop = int(0, 10);
    if (rng() < 0.3) fields.borderLeftWidth = int(0, 3);
    if (rng() < 0.3) fields.fontSize = pick([12, 14, 16, 20]);
    if (rng() < 0.3) fields.lineHeight = pick([18, 20, 24]);
    if (rng() < 0.2) fields.whiteSpace = pick(['normal', 'nowrap']);
    if (role === 'leaf' && rng() < 0.3) fields.flexGrow = int(1, 2);
    if (role === 'container' && rng() < 0.2) fields.flexGrow = 1;
    return fields;
  }

  let elements = [];
  let texts = [];
  function build(level) {
    const role = level >= 2 ? 'leaf' : 'container';
    const fields = style(role);
    const node = { nodeType: 1, tagName: 'DIV', childNodes: [] };
    node.styleRecordV2 = encodeStyleRecordV2(fields);
    node.__fields = fields;
    elements.push(node);
    if (role === 'leaf' && rng() < 0.25) {
      node.naturalWidth = int(10, 50);
      node.naturalHeight = int(10, 30);
    }
    const kids = int(0, role === 'container' && level < 2 ? 3 : 1);
    for (let i = 0; i < kids; i += 1) {
      if (role === 'leaf' && rng() < 0.5) {
        const text = { nodeType: 3, data: pick(words) + (rng() < 0.4 ? ' ' + pick(words) : '') };
        texts.push(text);
        node.childNodes.push(text);
      } else if (level < 2) {
        node.childNodes.push(build(level + 1));
      }
    }
    return node;
  }
  const root = build(0);

  const setFields = (node, fields) => {
    node.__fields = fields;
    node.styleRecordV2 = encodeStyleRecordV2(fields);
  };

  const ops = [];
  ops.push(() => {
    const node = pick(elements);
    setFields(node, { ...node.__fields, width: 20 + int(0, 180) });
  });
  ops.push(() => {
    const node = pick(elements);
    setFields(node, { ...node.__fields, paddingLeft: int(0, 20), paddingTop: int(0, 20) });
  });
  ops.push(() => {
    const text = pick(texts);
    if (text) text.data = pick(words) + (rng() < 0.5 ? ' x' : '');
  });
  ops.push(() => {
    const node = pick(elements);
    const hidden = node.__fields.display === 'none';
    setFields(node, { ...node.__fields, display: hidden ? 'block' : 'none' });
  });
  ops.push(() => {
    const node = pick(elements);
    if (node.naturalWidth !== undefined) {
      node.naturalWidth = 10 + int(0, 50);
      node.naturalHeight = 10 + int(0, 30);
    }
  });
  ops.push(() => {
    const node = pick(elements);
    setFields(node, {
      ...node.__fields,
      height: rng() < 0.5 ? 15 + int(0, 90) : { value: pick([30, 50, 80]), unit: '%' },
    });
  });
  ops.push(() => {
    const node = pick(elements);
    setFields(node, { ...node.__fields, flexGrow: rng() < 0.5 ? 0 : 1, flexShrink: rng() < 0.5 ? 1 : 2 });
  });
  ops.push(() => {
    const node = pick(elements);
    setFields(node, {
      ...node.__fields,
      marginLeft: rng() < 0.5 ? 'auto' : int(0, 12),
      marginTop: rng() < 0.5 ? 'auto' : int(0, 12),
    });
  });
  ops.push(() => {
    const node = pick(elements);
    setFields(node, { ...node.__fields, fontSize: 10 + int(0, 16), lineHeight: pick([15, 18, 22, 26]) });
  });
  ops.push(() => {
    const node = pick(elements);
    setFields(node, { ...node.__fields, width: { value: 5 + int(0, 10), unit: 'rem' } });
  });
  ops.push(() => {
    const node = pick(elements);
    if (node.__fields.display !== 'flex') return;
    setFields(node, {
      ...node.__fields,
      alignItems: pick(['flex-start', 'stretch', 'center', 'flex-end']),
      justifyContent: pick(['flex-start', 'center', 'space-between', 'space-evenly']),
      flexDirection: pick(['row', 'column']),
    });
  });
  ops.push(() => {
    const node = pick(elements);
    setFields(node, { ...node.__fields, whiteSpace: pick(['normal', 'nowrap', 'pre-line']) });
  });
  const settings = { viewport: { width: 400, height: 300 }, rootFontSize: 16 };
  ops.push(() => {
    settings.viewport = {
      width: 300 + int(0, 300),
      height: 250 + int(0, 200),
      scrollX: int(0, 20),
      scrollY: int(0, 20),
      dpr: pick([1, 2]),
    };
  });
  ops.push(() => {
    settings.viewport = {
      ...settings.viewport,
      scrollX: int(0, 40),
      scrollY: int(0, 40),
    };
  });
  ops.push(() => {
    settings.rootFontSize = pick([12, 14, 16, 20]);
  });
  const topology = () => {
    const node = pick(elements);
    if (node.childNodes.length > 0 && rng() < 0.5) {
      node.childNodes.pop();
    } else {
      const text = { nodeType: 3, data: 'added' };
      texts.push(text);
      node.childNodes.push(text);
    }
  };
  const refreshLiveLists = () => {
    const liveElements = [];
    const liveTexts = [];
    const seen = new Set();
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || seen.has(node)) continue;
      seen.add(node);
      if (node.nodeType === 3) liveTexts.push(node);
      else liveElements.push(node);
      const kids = node.childNodes || [];
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
    elements = liveElements;
    texts = liveTexts;
  };
  return { root, ops, topology, rng, settings, refresh: refreshLiveLists };
}

test('M42 delta dirty: minimal dirty rows stay bit-identical to fresh full set_tree across fuzz sequences', () => {
  let minimalPasses = 0;
  let deltaPasses = 0;
  for (let seed = 11; seed <= 30; seed += 1) {
    const fuzz = buildV2Fuzzer(seed);
    const { root } = fuzz;
    const counters = { setTree: 0, applyDelta: 0, relayout: 0, lastDirty: 0, dirtyCounts: [] };
    const engine = createRustLayout({ layoutExports: spiedExports(counters) });
    const { settings } = fuzz;
    const opts = () => ({
      viewport: { ...settings.viewport },
      rootFontSize: settings.rootFontSize,
      measureTextRun,
    });

    compareBoxes(`seed ${seed} initial`, engine.layoutTree(root, opts()), freshBoxes(root, opts()));
    assert.equal(counters.setTree, 1, 'first pass submits the full tree');

    for (let pass = 1; pass <= 14; pass += 1) {
      const opIndex = Math.floor(fuzz.rng() * fuzz.ops.length);
      const topologyChange = fuzz.rng() < 0.15;
      if (topologyChange) {
        fuzz.topology();
        fuzz.refresh();
      } else {
        fuzz.ops[opIndex]();
      }
      const beforeSetTree = counters.setTree;
      const beforeRelayout = counters.relayout;
      const result = engine.layoutTree(root, opts());
      compareBoxes(`seed ${seed} pass ${pass}`, result, freshBoxes(root, opts()));
      const rowCount = countLayoutRows(root);
      if (topologyChange) {
        assert.equal(counters.setTree, beforeSetTree + 1, `seed ${seed} pass ${pass}: topology change uses set_tree`);
      } else {
        assert.equal(counters.setTree, beforeSetTree, `seed ${seed} pass ${pass}: style/text change stays on the delta path`);
        assert.ok(counters.relayout > beforeRelayout, `seed ${seed} pass ${pass}: delta path relayouted`);
        deltaPasses += 1;
        if (counters.lastDirty > 0 && counters.lastDirty < rowCount) {
          minimalPasses += 1;
        }
        assert.ok(counters.lastDirty <= rowCount, 'dirty row count never exceeds the submitted row count');
      }
    }
    engine.dispose();
  }
  assert.ok(deltaPasses >= 100, `expected a broad delta sample, got ${deltaPasses}`);
  assert.ok(minimalPasses >= 30, `expected minimal dirty passes, got ${minimalPasses} of ${deltaPasses}`);
});

test('M42 delta dirty: moved-clean-row ulp drift is detected and repaired by expanding dirty subtrees', () => {
  const text = { nodeType: 3, data: 'delta x' };
  const make = (fields, kids = []) => {
    const node = { nodeType: 1, tagName: 'DIV', childNodes: kids, __fields: fields };
    node.styleRecordV2 = encodeStyleRecordV2(fields);
    return node;
  };
  const inner = make({ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', gap: 1, width: 320, height: 97, marginTop: 10 }, [
    make({ display: 'block', width: 100, height: 32, marginLeft: 'auto' }),
    make({ display: 'inline-block', width: 100, height: 11, borderLeftWidth: 2 }),
  ]);
  const hidden = make({ display: 'block', width: 360, paddingTop: 11, lineHeight: 20 }, [
    { nodeType: 3, data: 'added' },
  ]);
  const root = make({ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3, width: 260, height: 69, borderLeftWidth: 1 }, [
    inner,
    hidden,
    text,
  ]);
  const counters = { setTree: 0, applyDelta: 0, relayout: 0, lastDirty: 0, dirtyCounts: [] };
  const engine = createRustLayout({ layoutExports: spiedExports(counters) });
  const opts = { viewport: { width: 400, height: 300 }, measureTextRun };
  compareBoxes('ulp fixture initial', engine.layoutTree(root, opts), freshBoxes(root, opts));

  // marginLeft change on an unrelated inner row first (stores relative cache entries).
  const innerFirstChild = inner.childNodes[0];
  innerFirstChild.styleRecordV2 = encodeStyleRecordV2({ display: 'block', width: 100, height: 32, marginLeft: 0 });
  compareBoxes('ulp fixture warm', engine.layoutTree(root, opts), freshBoxes(root, opts));

  // Hide the middle flex item: the trailing text moves and a naive clean
  // restore drifts by 1 ulp, so the parity guard must retry with a dirty set
  // that includes the moved text row.
  hidden.styleRecordV2 = encodeStyleRecordV2({ display: 'none', width: 360, paddingTop: 11, lineHeight: 20 });
  const dirtyBefore = counters.dirtyCounts.length;
  const result = engine.layoutTree(root, opts);
  compareBoxes('ulp fixture after move', result, freshBoxes(root, opts));
  assert.equal(counters.setTree, 1, 'parity repair keeps the persistent session (no set_tree)');
  const attempts = counters.dirtyCounts.slice(dirtyBefore);
  assert.ok(attempts.length >= 2, `expected a parity retry, saw dirty counts ${attempts.join(',')}`);
  assert.ok(attempts[attempts.length - 1] > attempts[0], 'retry expands the dirty set');
  engine.dispose();
});

test('M42 delta dirty: unrepaired parity mismatch fails closed without set_tree retry and releases session once', () => {
  const make = (fields, kids = []) => {
    const node = { nodeType: 1, tagName: 'DIV', childNodes: kids, __fields: fields };
    node.styleRecordV2 = encodeStyleRecordV2(fields);
    return node;
  };
  const lead = make({ display: 'block', width: 60, height: 19.2 });
  const grow = make({ display: 'block', width: 100, height: 20 });
  const tailText = { nodeType: 3, data: 'tail' };
  const root = make({ display: 'flex', flexDirection: 'column', width: 200, alignItems: 'center' }, [
    lead,
    grow,
    make({ display: 'block', width: 50, height: 20 }),
    tailText,
  ]);
  const counters = { setTree: 0, applyDelta: 0, relayout: 0, lastDirty: 0, dirtyCounts: [] };
  // Corruption plan relative to the mutation pass: call 1 (minimal dirty)
  // corrupts the moved row 3, call 2 (expanded dirty) corrupts the still-clean
  // leading row 1. Row 1 stays outside the expanded dirty closure, so the
  // second mismatch exhausts the retry budget and forces the set_tree path.
  const corruptPlan = new Map();
  let passRelayouts = 0;
  let corrupting = false;
  const exportSpy = spiedExports(counters);
  const baseRelayout = BASE_EXPORTS.air_layout_relayout;
  exportSpy.air_layout_relayout = (...args) => {
    counters.relayout += 1;
    counters.lastDirty = args[3] >>> 0;
    counters.dirtyCounts.push(counters.lastDirty);
    if (corrupting) passRelayouts += 1;
    const status = baseRelayout(...args);
    const corruptRow = corrupting ? corruptPlan.get(passRelayouts) : undefined;
    if ((status >>> 0) === 0 && corruptRow !== undefined) {
      const handle = args[0] >>> 0;
      const outPtr = BASE_EXPORTS.air_layout_output_ptr(handle) >>> 0;
      const outCount = BASE_EXPORTS.air_layout_output_count(handle) >>> 0;
      if (outPtr !== 0 && corruptRow < outCount) {
        const mem = new DataView(BASE_EXPORTS.memory.buffer);
        const offset = outPtr + corruptRow * 136 + 8;
        mem.setFloat32(offset, mem.getFloat32(offset, true) + 1, true);
      }
    }
    return status;
  };
  let sessionFrees = 0;
  const baseFree = BASE_EXPORTS.air_layout_session_free;
  exportSpy.air_layout_session_free = (...args) => { sessionFrees += 1; return baseFree(...args); };
  const engine = createRustLayout({ layoutExports: exportSpy });
  const opts = { viewport: { width: 400, height: 300 }, measureTextRun };
  compareBoxes('fallback fixture initial', engine.layoutTree(root, opts), freshBoxes(root, opts));

  corruptPlan.set(1, 3);
  corruptPlan.set(2, 1);
  corrupting = true;
  passRelayouts = 0;
  grow.styleRecordV2 = encodeStyleRecordV2({ display: 'block', width: 100, height: 40 });
  const beforeSetTree = counters.setTree;
  assert.throws(() => engine.layoutTree(root, opts), (err) => {
    assert.equal(err.name, 'RustLayoutError');
    assert.equal(err.code, 'AIR_LAYOUT_DELTA_PARITY');
    return true;
  });
  corrupting = false;
  assert.equal(passRelayouts, 2, 'exactly two delta attempts, no full-path relayout retry');
  assert.equal(counters.setTree, beforeSetTree, 'exhausted parity guard never falls back to set_tree in the same pass');
  assert.equal(sessionFrees, 1, 'poisoned session freed exactly once');
  compareBoxes('next explicit pass after cleanup', engine.layoutTree(root, opts), freshBoxes(root, opts));
  assert.equal(counters.setTree, beforeSetTree + 1, 'next explicit layout creates a fresh set_tree session');
  assert.equal(sessionFrees, 1, 'no extra session frees during fresh layout');
  engine.dispose();
  assert.equal(sessionFrees, 2, 'dispose frees the fresh session exactly once');
});

test('M42 delta dirty: delta ABI failure fails closed and never retries via set_tree', () => {
  const counters = { setTree: 0, applyDelta: 0, relayout: 0, lastDirty: 0, dirtyCounts: [] };
  const spy = spiedExports(counters);
  let failDelta = false;
  spy.air_layout_apply_delta = (...args) => {
    counters.applyDelta += 1;
    if (failDelta) return 10; // V2_ABI_ERR status (TREE) -> structured ABI error
    return BASE_EXPORTS.air_layout_apply_delta(...args);
  };
  const root = {
    nodeType: 1,
    tagName: 'DIV',
    styleRecordV2: encodeStyleRecordV2({ display: 'flex', gap: 4, width: 300 }),
    childNodes: [
      { nodeType: 1, tagName: 'DIV', styleRecordV2: encodeStyleRecordV2({ display: 'block', width: 40, height: 20 }) },
      { nodeType: 1, tagName: 'DIV', styleRecordV2: encodeStyleRecordV2({ display: 'block', width: 60, height: 20 }) },
    ],
  };
  const engine = createRustLayout({ layoutExports: spy });
  const opts = { viewport: { width: 400, height: 300 }, measureTextRun };
  compareBoxes('abi fixture initial', engine.layoutTree(root, opts), freshBoxes(root, opts));
  assert.equal(counters.setTree, 1);

  let sessionFrees = 0;
  const baseFree = BASE_EXPORTS.air_layout_session_free;
  spy.air_layout_session_free = (...args) => { sessionFrees += 1; return baseFree(...args); };
  failDelta = true;
  root.childNodes[1].styleRecordV2 = encodeStyleRecordV2({ display: 'block', width: 90, height: 20 });
  assert.throws(() => engine.layoutTree(root, opts), (err) => {
    assert.equal(err.name, 'RustLayoutError');
    assert.equal(err.code, 'AIR_LAYOUT_TREE');
    assert.equal(err.stage, 'apply_delta');
    assert.equal(err.status, 10);
    return true;
  });
  assert.equal(counters.setTree, 1, 'delta ABI error never rebuilds via set_tree in the same pass');
  assert.equal(sessionFrees, 1, 'failed delta session freed exactly once');
  failDelta = false;
  compareBoxes('abi fixture explicit next pass', engine.layoutTree(root, opts), freshBoxes(root, opts));
  assert.equal(counters.setTree, 2, 'next explicit pass lays out cleanly from a fresh session');
  engine.dispose();
  assert.equal(sessionFrees, 2, 'dispose frees only the live session');
});

test('M42 delta dirty: sticky side-band metadata stays bit-identical across delta passes', () => {
  const make = (fields, kids = []) => {
    const node = { nodeType: 1, tagName: 'DIV', childNodes: kids, __fields: fields };
    node.styleRecordV2 = encodeStyleRecordV2(fields);
    return node;
  };
  const sticky = make({ display: 'block', position: 'sticky', top: 10, left: 3, height: 30 });
  const after = make({ display: 'block', height: 20 });
  const scroller = make({ display: 'block', overflow: 'auto', width: 300, height: 200 }, [
    make({ display: 'block', height: 100 }),
    sticky,
    after,
  ]);
  const root = make({ display: 'block', width: 800 }, [scroller]);
  const counters = { setTree: 0, applyDelta: 0, relayout: 0, lastDirty: 0, dirtyCounts: [] };
  const engine = createRustLayout({ layoutExports: spiedExports(counters) });
  const compareSticky = (label, actual, oracle) => {
    assert.equal(actual.sticky.size, oracle.sticky.size, `${label}: sticky count`);
    for (const [node, meta] of actual.sticky) {
      const expect = oracle.sticky.get(node);
      assert.ok(expect, `${label}: missing oracle sticky meta`);
      for (const key of ['x', 'y', 'w', 'h']) {
        assert.equal(f32Bits(meta.box[key]), f32Bits(expect.box[key]), `${label}: sticky.box.${key}`);
        assert.equal(f32Bits(meta.marginBox[key]), f32Bits(expect.marginBox[key]), `${label}: marginBox.${key}`);
        assert.equal(f32Bits(meta.cbContentBox[key]), f32Bits(expect.cbContentBox[key]), `${label}: cb.${key}`);
      }
      for (const side of ['top', 'right', 'bottom', 'left']) {
        assert.equal(meta.insets[side], expect.insets[side], `${label}: inset ${side}`);
        assert.equal(f32Bits(meta.margins[side]), f32Bits(expect.margins[side]), `${label}: margin ${side}`);
      }
      assert.deepEqual(meta.recordRange, expect.recordRange, `${label}: recordRange`);
      assert.equal(meta.flags, expect.flags, `${label}: flags`);
    }
  };
  const opts = () => ({ viewport: { width: 800, height: 400, scrollX: 0, scrollY: 0 }, measureTextRun });
  compareBoxes('sticky initial', engine.layoutTree(root, opts()), freshBoxes(root, opts()));
  compareSticky('sticky initial', engine.layoutTree(root, opts()), freshBoxes(root, opts()));

  after.styleRecordV2 = encodeStyleRecordV2({ display: 'block', height: 47 });
  const before = counters.setTree;
  const boxed = engine.layoutTree(root, opts());
  const oracle = freshBoxes(root, opts());
  compareBoxes('sticky after sibling change', boxed, oracle);
  compareSticky('sticky after sibling change', boxed, oracle);
  assert.equal(counters.setTree, before, 'sticky pass stays on the delta path');

  // Scroll change keeps the delta path but forces the all-rows dirty branch.
  const scrolled = engine.layoutTree(root, { viewport: { width: 800, height: 400, scrollX: 0, scrollY: 25 }, measureTextRun });
  const scrollOracle = freshBoxes(root, { viewport: { width: 800, height: 400, scrollX: 0, scrollY: 25 }, measureTextRun });
  compareBoxes('sticky after scroll', scrolled, scrollOracle);
  compareSticky('sticky after scroll', scrolled, scrollOracle);
  assert.equal(counters.setTree, before, 'scroll change keeps the delta path');
  engine.dispose();
});

test('M42 delta dirty: pseudo-active passes keep bit-identical output (all-rows dirty branch)', () => {
  const beforeRecord = encodeStyleRecordV2({ display: 'inline-block', width: 12, height: 12, marginRight: 4 });
  const label = { nodeType: 1, tagName: 'DIV', childNodes: [], __fields: { display: 'block', width: 120, height: 20 } };
  label.styleRecordV2 = encodeStyleRecordV2(label.__fields);
  const root = { nodeType: 1, tagName: 'DIV', childNodes: [], __fields: { display: 'block', width: 300 } };
  root.styleRecordV2 = encodeStyleRecordV2(root.__fields);
  root.childNodes.push({ nodeType: 1, tagName: 'DIV', childNodes: [], styleRecordV2: encodeStyleRecordV2({ display: 'block', width: 84, height: 19.2 }) });
  root.childNodes.push(label);
  const hooks = {
    getPseudoStyle: (node, pseudo) => (node === label && pseudo === '::before' ? beforeRecord : null),
    getPseudoContent: (node, pseudo) => (node === label && pseudo === '::before' ? '"*"' : undefined),
  };
  const counters = { setTree: 0, applyDelta: 0, relayout: 0, lastDirty: 0, dirtyCounts: [] };
  const engine = createRustLayout({ layoutExports: spiedExports(counters) });
  const opts = () => ({ viewport: { width: 400, height: 300 }, measureTextRun, ...hooks });
  const comparePseudo = (label2, actual, oracle) => {
    assert.equal(actual.pseudos.size, oracle.pseudos.size, `${label2}: pseudo origin count`);
    for (const [origin, byPseudo] of actual.pseudos) {
      const expect = oracle.pseudos.get(origin);
      assert.ok(expect, `${label2}: missing oracle pseudo map`);
      for (const [name, box] of byPseudo) {
        const expectBox = expect.get(name);
        assert.ok(expectBox, `${label2}: missing oracle ${name} box`);
        for (const key of ['x', 'y', 'w', 'h', 'contentX', 'contentY', 'contentW', 'contentH']) {
          assert.equal(f32Bits(box[key]), f32Bits(expectBox[key]), `${label2}: pseudo ${name}.${key}`);
        }
      }
    }
  };
  const first = engine.layoutTree(root, opts());
  compareBoxes('pseudo initial', first, freshBoxes(root, opts()));
  comparePseudo('pseudo initial', first, freshBoxes(root, opts()));

  label.styleRecordV2 = encodeStyleRecordV2({ display: 'block', width: 160, height: 24 });
  const before = counters.setTree;
  const moved = engine.layoutTree(root, opts());
  const oracle = freshBoxes(root, opts());
  compareBoxes('pseudo after width change', moved, oracle);
  comparePseudo('pseudo after width change', moved, oracle);
  assert.equal(counters.setTree, before, 'pseudo pass stays on the delta path');
  assert.ok(counters.dirtyCounts[counters.dirtyCounts.length - 1] >= 2, 'pseudo-active pass submits the full row set');
  engine.dispose();
});

// ---------------------------------------------------------------------------
// StyleRecord v2 rows: the same delta guarantee holds when only 128-word
// StyleRecord v2 rows are supplied (no legacy record in the tree).
// ---------------------------------------------------------------------------

function v2Record(width, height, extra = {}) {
  const fields = { display: "block", width, height };
  if (extra.padding !== undefined) fields.paddingTop = fields.paddingRight = fields.paddingBottom = fields.paddingLeft = extra.padding;
  if (extra.marginLeft !== undefined) fields.marginLeft = extra.marginLeft;
  return { styleRecordV2: encodeStyleRecordV2(fields), __fields: fields };
}

test("M42 delta dirty: StyleRecord v2 row mutations stay bit-identical to fresh full set_tree", () => {
  const row = () => ({ nodeType: 1, tagName: "DIV", childNodes: [] });
  const root = row();
  Object.assign(root, v2Record(300, 100));
  const a = row();
  const b = row();
  const text = { nodeType: 3, data: "hello" };
  b.childNodes.push(text);
  root.childNodes.push(a, b);
  Object.assign(a, v2Record(100, 19.2, { padding: 1 }));
  Object.assign(b, v2Record(80, 19.2, { marginLeft: "auto" }));

  const counters = { setTree: 0, applyDelta: 0, relayout: 0, lastDirty: 0, dirtyCounts: [] };
  const engine = createRustLayout({ layoutExports: spiedExports(counters) });
  const opts = { viewport: { width: 400, height: 300 }, measureTextRun };
  compareBoxes("v2 initial", engine.layoutTree(root, opts), freshBoxes(root, opts));
  const patch = (node, fields) => {
    node.__fields = { ...node.__fields, ...fields };
    node.styleRecordV2 = encodeStyleRecordV2(node.__fields);
  };
  const mutations = [
    () => patch(a, { width: 137.3 }),
    () => { text.data = "hello there"; },
    () => patch(a, { paddingTop: 7.1 }),
    () => patch(b, { height: 24.7 }),
    () => patch(a, { display: "none" }),
    () => patch(a, { display: "block" }),
    () => patch(b, { marginLeft: 5.5 }),
    () => patch(a, { width: 50.5 }),
  ];
  for (let i = 0; i < mutations.length; i += 1) {
    mutations[i]();
    compareBoxes("v2 pass " + i, engine.layoutTree(root, opts), freshBoxes(root, opts));
    assert.equal(counters.setTree, 1, "v2 pass " + i + ": stays on the delta path");
  }
  engine.dispose();
});

// ---------------------------------------------------------------------------
// INCDELTA: parent_index reparent + textRunCount growth on the delta path.
//
// The shipped `air_layout_apply_delta` supports both relaxations (parent
// patches via `V2_ABI_PATCH_PARENT_INDEX` and a new text-run count via
// `has_text_run_count`/`text_run_count` with new run ids staged through
// `text_run_updates`). Every pass must stay bit-identical to a fresh full
// `set_tree` session and must not increase the `set_tree` counter.
// ---------------------------------------------------------------------------

function incDeltaNode(fields, kids = []) {
  const item = { nodeType: 1, tagName: 'DIV', childNodes: kids, __fields: fields };
  item.styleRecordV2 = encodeStyleRecordV2(fields);
  return item;
}

test('INCDELTA delta dirty: reparented subtree stays on the delta path and bit-identical to fresh set_tree', () => {
  const labelA = { nodeType: 3, data: 'alpha' };
  const labelB = { nodeType: 3, data: 'beta beta' };
  const child1 = incDeltaNode({ display: 'block', width: 70, height: 18 }, [labelA]);
  const child2 = incDeltaNode({ display: 'block', width: 90, height: 22 }, [labelB]);
  const left = incDeltaNode({ display: 'block', width: 140, paddingTop: 3 }, [child1]);
  const right = incDeltaNode({ display: 'flex', flexDirection: 'column', width: 150, gap: 2 }, [child2]);
  const root = incDeltaNode({ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', width: 360, gap: 5 }, [left, right]);

  const counters = { setTree: 0, applyDelta: 0, relayout: 0, lastDirty: 0, dirtyCounts: [], lastDelta: null };
  const engine = createRustLayout({ layoutExports: spiedExports(counters) });
  const opts = () => ({ viewport: { width: 400, height: 300 }, measureTextRun });

  compareBoxes('reparent initial', engine.layoutTree(root, opts()), freshBoxes(root, opts()));
  assert.equal(counters.setTree, 1, 'first pass submits the full tree');

  // Move child1 from `left` to `right` (the new parent sorts before the old
  // parent in preorder, so row order changes and both parents must be dirty).
  left.childNodes.pop();
  right.childNodes.push(child1);

  const beforeSetTree = counters.setTree;
  const beforeRelayout = counters.relayout;
  const beforeDelta = counters.applyDelta;
  const result = engine.layoutTree(root, opts());
  compareBoxes('reparent pass', result, freshBoxes(root, opts()));
  assert.equal(counters.setTree, beforeSetTree, 'reparent stays on the delta path');
  assert.ok(counters.relayout > beforeRelayout, 'reparent pass relayouted');
  assert.ok(counters.applyDelta > beforeDelta, 'reparent rides apply_delta');
  const delta = counters.lastDelta;
  assert.ok(delta && delta.patchCount >= 1, 'delta submitted node patches');
  const parentMask = 1;
  const reparentPatch = delta.masks.findIndex((mask) => (mask & parentMask) !== 0);
  assert.ok(reparentPatch >= 0, 'reparent patch carries PATCH_PARENT_INDEX');
  assert.ok(delta.parents[reparentPatch] >= 0, 'reparented patch carries the new parent row');

  // Move it back: second reparent pass stays on the delta path too.
  right.childNodes.pop();
  left.childNodes.push(child1);
  const beforeSecond = counters.setTree;
  compareBoxes('reparent back', engine.layoutTree(root, opts()), freshBoxes(root, opts()));
  assert.equal(counters.setTree, beforeSecond, 'reparent back stays on the delta path');
  engine.dispose();
});

test('INCDELTA delta dirty: rejected reparent delta fails closed without full set_tree retry', () => {
  // A reparent delta rejected by the ABI (e.g. cyclic candidate) must throw
  // a typed RustLayoutError, release the session once, and never run set_tree.
  const counters = { setTree: 0, applyDelta: 0, relayout: 0, lastDirty: 0, dirtyCounts: [], lastDelta: null };
  const spy = spiedExports(counters);
  const baseApply = spy.air_layout_apply_delta;
  let rejectDelta = false;
  spy.air_layout_apply_delta = (...args) => {
    if (rejectDelta) {
      counters.applyDelta += 1;
      return 10; // V2_ABI_ERR_TREE (rejected candidate tree)
    }
    return baseApply(...args);
  };
  const child = incDeltaNode({ display: 'block', width: 60, height: 20 });
  const a = incDeltaNode({ display: 'block', width: 100 }, [child]);
  const b = incDeltaNode({ display: 'block', width: 100 });
  const root = incDeltaNode({ display: 'flex', flexDirection: 'column', width: 300 }, [a, b]);

  const engine = createRustLayout({ layoutExports: spy });
  const opts = () => ({ viewport: { width: 400, height: 300 }, measureTextRun });
  compareBoxes('reparent fallback initial', engine.layoutTree(root, opts()), freshBoxes(root, opts()));
  assert.equal(counters.setTree, 1);

  a.childNodes.pop();
  b.childNodes.push(child);
  rejectDelta = true;
  assert.throws(() => engine.layoutTree(root, opts()), (err) => {
    assert.equal(err.name, 'RustLayoutError');
    assert.equal(err.code, 'AIR_LAYOUT_TREE');
    assert.equal(err.stage, 'apply_delta');
    return true;
  });
  assert.equal(counters.setTree, 1, 'rejected reparent delta never falls back to set_tree');
  rejectDelta = false;
  compareBoxes('reparent explicit next pass', engine.layoutTree(root, opts()), freshBoxes(root, opts()));
  assert.equal(counters.setTree, 2, 'next explicit pass uses set_tree on the fresh session');
  engine.dispose();
});

test('INCDELTA delta dirty: textRunCount growth (element row swapped for a text row) stays on the delta path', () => {
  // Swapping an element child for a text node keeps nodeCount unchanged while
  // textRunCount grows by one (the new text row stages a new run id), so the
  // delta must carry has_text_run_count=1 / text_run_count=newCount plus the
  // new run staged through text_run_updates. The pass must stay on the delta
  // path (no set_tree) and match a fresh full set_tree oracle bit-for-bit.
  const counters = { setTree: 0, applyDelta: 0, relayout: 0, lastDirty: 0, dirtyCounts: [], lastDelta: null };
  const engine = createRustLayout({ layoutExports: spiedExports(counters) });
  const opts = () => ({ viewport: { width: 400, height: 300 }, measureTextRun });
  const existingText = { nodeType: 3, data: 'x' };
  const placeholder = incDeltaNode({ display: 'block', width: 10, height: 10 });
  const container = incDeltaNode({ display: 'block', width: 200, height: 40 }, [placeholder]);
  const root = incDeltaNode({ display: 'block', width: 300 }, [container, existingText]);

  compareBoxes('run growth initial', engine.layoutTree(root, opts()), freshBoxes(root, opts()));
  assert.equal(counters.setTree, 1);

  // Replace the element row with a text row: nodeCount stays 4, textRunCount 1 -> 2.
  container.childNodes[0] = { nodeType: 3, data: 'new run' };
  const beforeSetTree = counters.setTree;
  compareBoxes('run growth pass', engine.layoutTree(root, opts()), freshBoxes(root, opts()));
  assert.equal(counters.setTree, beforeSetTree, 'textRunCount growth stays on the delta path');
  const delta = counters.lastDelta;
  assert.ok(delta && delta.hasTextRunCount === 1, 'delta sets has_text_run_count=1');
  assert.equal(delta.textRunCount, 2, 'delta carries the new text_run_count');
  assert.ok(delta.runUpdateCount >= 1, 'new/changed runs staged through text_run_updates');

  // Text run content change (count unchanged) clears the run-count header words.
  container.childNodes[0].data = 'new run with more words';
  compareBoxes('run text change', engine.layoutTree(root, opts()), freshBoxes(root, opts()));
  assert.equal(counters.setTree, beforeSetTree, 'text run content change stays on the delta path');
  assert.equal(counters.lastDelta.hasTextRunCount, 0, 'unchanged textRunCount sends has_text_run_count=0');
  assert.equal(counters.lastDelta.textRunCount, 0, 'unchanged textRunCount sends text_run_count=0');
  assert.ok(counters.lastDelta.runUpdateCount >= 1, 'run update submitted for changed text');
  engine.dispose();
});

test('INCDELTA delta dirty: textRunCount shrink keeps the full set_tree fallback', () => {
  // Swapping a text row for an element row shrinks textRunCount: the bridge
  // must reject the delta and rebuild through set_tree, with identical boxes.
  const counters = { setTree: 0, applyDelta: 0, relayout: 0, lastDirty: 0, dirtyCounts: [], lastDelta: null };
  const engine = createRustLayout({ layoutExports: spiedExports(counters) });
  const opts = () => ({ viewport: { width: 400, height: 300 }, measureTextRun });
  const textChild = { nodeType: 3, data: 'shrinks' };
  const container = incDeltaNode({ display: 'block', width: 200, height: 40 }, [textChild]);
  const root = incDeltaNode({ display: 'block', width: 300 }, [container]);

  compareBoxes('run shrink initial', engine.layoutTree(root, opts()), freshBoxes(root, opts()));
  assert.equal(counters.setTree, 1);

  container.childNodes[0] = incDeltaNode({ display: 'block', width: 12, height: 12 });
  const beforeSetTree = counters.setTree;
  compareBoxes('run shrink pass', engine.layoutTree(root, opts()), freshBoxes(root, opts()));
  assert.equal(counters.setTree, beforeSetTree + 1, 'textRunCount shrink falls back to set_tree');
  engine.dispose();
});
