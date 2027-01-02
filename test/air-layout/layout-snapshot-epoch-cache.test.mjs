import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './wasm-default.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createLayoutEngine, styleFieldsPartsSnapshot } from '../../src/air-layout/engine.mjs';
import { createStyleDeclaration, VStyleDeclaration } from '../../src/air-vnode/style.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

// M878 LAYOUTSNAPREUSE: per-node layout snapshot style-source memo.
// Consecutive layoutTree runs must agree box for box with a fresh uncached
// engine after any style mutation: VStyleDeclaration setProperty / cssText /
// in-place _entries triple edits / expando properties / raw target prototype
// patches / plain-object style edits / record swaps and in-place word edits /
// class-driven cascade replacements. Unchanged VStyleDeclaration nodes on
// consecutive captures must also skip the Proxy field sweep (44 style key
// gets + Object.keys + cssText serialization + 16 getPropertyValue calls), as
// observed through an outer counting Proxy and call counters.

let sharedAdapter = null;
function sharedInlineAdapter() {
  if (sharedAdapter === null) {
    const wasmBytes = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
    const instance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
    sharedAdapter = createInlineCoreAdapter({ exports: instance.exports, memory: instance.exports.memory });
  }
  return sharedAdapter;
}
function withInlineAdapter(fn) {
  const prior = getInlineCoreAdapterProvider();
  setInlineCoreAdapterProvider(sharedInlineAdapter());
  try {
    return fn(sharedInlineAdapter());
  } finally {
    setInlineCoreAdapterProvider(prior);
  }
}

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
  if (spec.gapX !== undefined) fields.columnGap = len(spec.gapX);
  if (spec.gapY !== undefined) fields.rowGap = len(spec.gapY);
  if (spec.overflow !== undefined) { fields.overflowX = spec.overflow; fields.overflowY = spec.overflow; }
  return encodeStyleRecordV2(fields);
}

function el(styleSpec, children = [], extra = {}) {
  const record = makeStyle(styleSpec || {});
  return Object.assign({ tag: 'DIV', nodeType: 1, children, childNodes: children, record }, extra);
}

function text(value, styleSpec = {}) {
  const record = makeStyle(styleSpec);
  return { type: 'text', text: value, textContent: value, record, styleRecordV2: record };
}

function charMeasurer(charWidth = 10, lineHeight = 20) {
  return (input) => ({ width: input.text.length * charWidth, height: lineHeight });
}

const getStyleRecord = (node) => (node && node.record ? node.record : null);
const VP = { width: 200, height: 100 };
function baseOpts(extra = {}) {
  return { getStyleRecord, viewport: { ...VP }, ...extra };
}

function boxOf(result, node) {
  const b = result.nodes.get(node);
  assert.ok(b, 'node has a box in the result');
  return { x: b.x, y: b.y, w: b.w, h: b.h };
}

function assertLayoutMatchesFresh(root, opts, result, nodes, label) {
  const fresh = createLayoutEngine().layoutTree(root, opts);
  for (const n of nodes) {
    assert.deepEqual(boxOf(result, n), boxOf(fresh, n), `${label}: box matches fresh engine`);
  }
}

function makeVStyleNode(spec = {}, css = 'margin-left: 2px; na', extra = {}) {
  const record = makeStyle(spec);
  const style = createStyleDeclaration();
  style.cssText = css;
  return { tag: 'DIV', nodeType: 1, children: [], childNodes: [], record, style, ...extra };
}

function layoutWithForcedCapture(engine, root, opts) {
  // Non-empty dirtyNodes forces captureSnapshot on every call while keeping
  // the same layout inputs, so consecutive captures exercise the node memo.
  return engine.layoutTree(root, { ...opts, dirtyNodes: [root] });
}

test('M878 VStyleDeclaration setProperty / cssText / _entries mutations are caught by capture and preflight', () => {
  withInlineAdapter(() => {
    const child = makeVStyleNode({ width: 60, height: 24 }, 'width: 60px; height: 24px; margin-left: 2px');
    const root = el({ width: 200, height: 100 }, [child]);
    const opts = baseOpts();
    const engine = createLayoutEngine();

    const r1 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r1, child).x, 0);
    const r2 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r2, child).x, 0, 'unchanged forced capture matches');
    assertLayoutMatchesFresh(root, opts, r2, [root, child], 'unchanged');

    // Fixed margin-left in the style declaration does not shift layout; the
    // auto keyword in VStyleDeclaration does (readMarginAutoFromStyleFields).
    child.style.setProperty('margin-left', 'auto');
    const r3 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r3, child).x, 140, 'setProperty margin-left:auto centers child');
    assertLayoutMatchesFresh(root, opts, r3, [root, child], 'setProperty auto');

    // cssText replacement flips margin back to a fixed value.
    child.style.cssText = 'width: 60px; height: 24px; margin-left: 20px';
    const r4 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r4, child).x, 0, 'cssText replacement clears auto margin');
    assertLayoutMatchesFresh(root, opts, r4, [root, child], 'cssText replace');

    // Priority-only edit changes cssText emitted by the serializer; the clean
    // preflight fingerprint must miss (new result object) while boxes match.
    const beforeParts = styleFieldsPartsSnapshot(child.style);
    const idx = child.style._entries.findIndex((e) => e[0] === 'marginLeft');
    assert.ok(idx >= 0);
    child.style._entries[idx][2] = 'important';
    assert.notDeepEqual(styleFieldsPartsSnapshot(child.style), beforeParts);
    const cleanPriority = engine.layoutTree(root, opts);
    assertLayoutMatchesFresh(root, opts, cleanPriority, [root, child], 'priority edit');

    // In-place _entries value edit to auto must miss both forced and clean paths.
    const cleanBefore = engine.layoutTree(root, opts);
    child.style._entries[idx][1] = 'auto';
    const cleanAfter = engine.layoutTree(root, opts);
    assert.notEqual(cleanAfter, cleanBefore, 'in-place _entries edit misses clean preflight');
    assert.equal(boxOf(cleanAfter, child).x, 140, 'in-place _entries auto edit updates box');
    assertLayoutMatchesFresh(root, opts, cleanAfter, [root, child], 'in-place _entries edit');

    // Deleting the entry through the Proxy also invalidates.
    delete child.style.marginLeft;
    const r5 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r5, child).x, 0, 'deleted marginLeft clears auto');
    assertLayoutMatchesFresh(root, opts, r5, [root, child], 'delete entry');
  });
});

test('M878 style object replacement, getPropertyValue closure state, and record swaps invalidate', () => {
  withInlineAdapter(() => {
    const child = el({ width: 60, height: 20 });
    const root = el({ width: 200, height: 100 }, [child]);
    const opts = baseOpts();
    const engine = createLayoutEngine();

    const r1 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r1, child).x, 0);

    // Style object replacement (plain object with margins alias).
    child.style = { marginLeft: '30px' };
    const r2 = layoutWithForcedCapture(engine, root, opts);
    assertLayoutMatchesFresh(root, opts, r2, [root, child], 'plain style add');

    child.style.marginLeft = '55px';
    const r3 = layoutWithForcedCapture(engine, root, opts);
    assertLayoutMatchesFresh(root, opts, r3, [root, child], 'plain style in-place edit');

    // getPropertyValue double driving margin-left: auto (layout-observable).
    child.style = { getPropertyValue: (p) => (p === 'margin-left' ? 'auto' : '') };
    const r4 = layoutWithForcedCapture(engine, root, opts);
    assertLayoutMatchesFresh(root, opts, r4, [root, child], 'gp double auto');

    // Closure state change inside the same getPropertyValue function reference.
    let gpState = 'auto';
    child.style = { getPropertyValue: (p) => (p === 'margin-left' ? gpState : '') };
    const r5 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r5, child).x, 140, 'gp closure auto centers child');
    const cleanGpBefore = engine.layoutTree(root, opts);
    assert.equal(cleanGpBefore, r5, 'clean preflight hits after forced capture');
    gpState = '10px';
    const cleanGpAfter = engine.layoutTree(root, opts);
    assert.notEqual(cleanGpAfter, cleanGpBefore, 'closure-backed getPropertyValue state change invalidates preflight');
    const r6 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r6, child).x, 0, 'closure-backed gp no longer auto after state change');
    assertLayoutMatchesFresh(root, opts, r6, [root, child], 'gp closure');

    // Nested margins object on plain style.
    child.style = { margins: { marginLeft: 'auto' } };
    const r7 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r7, child).x, 140, 'plain nested margins auto centers');
    assertLayoutMatchesFresh(root, opts, r7, [root, child], 'plain margins auto');
    child.style.margins.marginLeft = '15px';
    const r8 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r8, child).x, 0, 'plain nested margins in-place edit clears auto');
    assertLayoutMatchesFresh(root, opts, r8, [root, child], 'plain margins in-place edit');

    // Record replacement and in-place record word mutation.
    child.style = null;
    child.record = makeStyle({ width: 50, height: 20 });
    layoutWithForcedCapture(engine, root, opts);
    child.record = makeStyle({ width: 95, height: 20 });
    assert.equal(boxOf(layoutWithForcedCapture(engine, root, opts), child).w, 95, 'record object swap');
    child.record.set(makeStyle({ width: 130, height: 20 }));
    const r9 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r9, child).w, 130, 'in-place record word mutation');
    assertLayoutMatchesFresh(root, opts, r9, [root, child], 'record in-place');
  });
});

test('M878 VStyleDeclaration raw expandos and prototype patches invalidate', () => {
  withInlineAdapter(() => {
    const child = makeVStyleNode({ width: 60, height: 24 }, 'width: 60px; height: 24px');
    const root = el({ width: 200, height: 100 }, [child]);
    const opts = baseOpts({ measureTextRun: charMeasurer(10, 20) });
    const engine = createLayoutEngine();

    layoutWithForcedCapture(engine, root, opts);
    layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(layoutWithForcedCapture(engine, root, opts), child).x, 0);

    // Expando margins object on the Proxy target (read through Proxy get).
    Object.defineProperty(child.style, 'margins', { value: { marginLeft: 'auto' }, enumerable: true, configurable: true });
    const r1 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r1, child).x, 140, 'expando margins auto centers');
    assertLayoutMatchesFresh(root, opts, r1, [root, child], 'expando margins');

    // Nested in-place mutation inside expando margins object clears auto.
    child.style.margins.marginLeft = '12px';
    const r2 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r2, child).x, 0, 'nested margins edit clears auto');
    assertLayoutMatchesFresh(root, opts, r2, [root, child], 'nested margins edit');

    delete child.style.margins;
    const r3 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r3, child).x, 0, 'expando removed');
    assertLayoutMatchesFresh(root, opts, r3, [root, child], 'expando removed');

    // Raw target prototype patch must not serve stale cached entries.
    const raw = child.style.valueOf();
    const prevProto = Object.getPrototypeOf(raw);
    const fakeProto = Object.create(prevProto);
    fakeProto.__m878Patch = true;
    Object.setPrototypeOf(raw, fakeProto);
    const r4 = layoutWithForcedCapture(engine, root, opts);
    assertLayoutMatchesFresh(root, opts, r4, [root, child], 'raw prototype swap');
    Object.setPrototypeOf(raw, prevProto);
    const r5 = layoutWithForcedCapture(engine, root, opts);
    assertLayoutMatchesFresh(root, opts, r5, [root, child], 'raw prototype restored');
  });
});

test('M878 class-driven cascade swap of node style/record is caught', () => {
  withInlineAdapter(() => {
    const classStyles = {
      a: { width: 40, height: 20, marginLeft: 0 },
      b: { width: 80, height: 20, marginLeft: 0 },
    };
    const child = { tag: 'DIV', nodeType: 1, children: [], childNodes: [], className: 'a' };
    const root = el({ width: 200, height: 100 }, [child]);
    const engine = createLayoutEngine();
    function resolve(node) {
      const spec = classStyles[node.className] || classStyles.a;
      const rec = makeStyle(spec);
      const style = createStyleDeclaration();
      style.cssText = `width: ${spec.width}px; height: ${spec.height}px`;
      node.record = rec;
      node.style = style;
      return rec;
    }
    const opts = { getStyleRecord: resolve, viewport: { ...VP } };

    const r1 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r1, child).w, 40);

    child.className = 'b';
    const r2 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r2, child).w, 80, 'class swap to cascade b updates width');
    assertLayoutMatchesFresh(root, opts, r2, [root, child], 'class cascade');

    child.className = 'a';
    const r3 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r3, child).w, 40, 'class swap back to a');
    assertLayoutMatchesFresh(root, opts, r3, [root, child], 'class cascade back');
  });
});

test('M878 r2 counted outer Proxy nodes replay styleFieldsParts and stay fresh on hit and mutation', () => {
  withInlineAdapter((adapter) => {
    function makeCounted(node) {
      const counters = { get: 0, ownKeys: 0, getOwnPropertyDescriptor: 0, keys: new Set() };
      const proxy = new Proxy(node.style, {
        get(t, p, r) {
          counters.get += 1;
          if (typeof p === 'string') counters.keys.add(p);
          return Reflect.get(t, p, r);
        },
        ownKeys(t) { counters.ownKeys += 1; return Reflect.ownKeys(t); },
        getOwnPropertyDescriptor(t, p) { counters.getOwnPropertyDescriptor += 1; return Reflect.getOwnPropertyDescriptor(t, p); },
      });
      node.style = proxy;
      return counters;
    }
    const childA = makeVStyleNode({ width: 60, height: 24 }, 'width: 60px; height: 24px; margin-left: 2px');
    const childB = makeVStyleNode({ width: 80, height: 24 }, 'width: 80px; height: 24px; margin-left: 2px');
    const countersA = makeCounted(childA);
    const countersB = makeCounted(childB);
    const root = el({ width: 200, height: 100 }, [childA, childB]);
    const opts = baseOpts();
    const engine = createLayoutEngine();

    // Warm capture builds the node memo and the per-node walked replay segments.
    layoutWithForcedCapture(engine, root, opts);
    countersA.get = 0; countersA.ownKeys = 0; countersA.getOwnPropertyDescriptor = 0; countersA.keys.clear();
    countersB.get = 0; countersB.ownKeys = 0; countersB.getOwnPropertyDescriptor = 0; countersB.keys.clear();

    const hit1 = engine.layoutTree(root, opts);
    assert.equal(boxOf(hit1, childA).x, 0);
    assert.equal(boxOf(hit1, childB).x, 0);
    // The walked replay executes styleFieldsParts for real every run, so the
    // outer Proxy sees the full read sequence (44 keys + cssText + gp + keys),
    // which is what makes any outer Proxy state change impossible to miss.
    assert.ok(countersA.get > 30, `replay reads full Proxy field set on hit, got ${countersA.get}`);
    assert.ok(countersA.ownKeys > 0, 'replay runs Object.keys ownKeys trap on hit');
    assert.ok(countersA.keys.size > 10, `replay touches many keys: ${[...countersA.keys].join(',')}`);

    // Mutating one node misses preflight and re-runs the full capture for the
    // tree; the rebuilt cache then replays again for both nodes.
    countersA.get = 0; countersA.keys.clear();
    countersB.get = 0; countersB.keys.clear();
    childB.style.setProperty('margin-left', 'auto');
    const clean2 = engine.layoutTree(root, opts);
    assert.notEqual(clean2, hit1, 'mutated node B misses preflight');
    assert.ok(countersB.get > 30, `mutated node B re-reads full Proxy field set on miss, got ${countersB.get}`);
    assert.equal(boxOf(clean2, childB).x, 120, 'mutated node B centers');
    assert.equal(boxOf(clean2, childA).x, 0, 'untouched node A keeps no auto margin');
    assertLayoutMatchesFresh(root, opts, clean2, [root, childA, childB], 'one node mutated');

    countersA.get = 0; countersA.ownKeys = 0; countersA.keys.clear();
    countersB.get = 0; countersB.ownKeys = 0; countersB.keys.clear();
    const hit2 = engine.layoutTree(root, opts);
    assert.equal(hit2, clean2, 'clean preflight hits again after mutation cached');
    assert.ok(countersA.ownKeys > 0 && countersB.ownKeys > 0, 'replay runs ownKeys for both nodes on hit');
    assert.ok(adapter.serializeEntries && typeof adapter.serializeEntries === 'function');
  });
});

test('M878 captureSnapshot returned fields are isolated from cached snapshot storage', () => {
  withInlineAdapter(() => {
    const child = makeVStyleNode({ width: 60, height: 24 }, 'width: 60px; height: 24px; margin-left: 2px');
    const root = el({ width: 200, height: 100 }, [child]);
    const opts = baseOpts();
    const engine = createLayoutEngine();

    const r1 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r1, child).x, 0);
    // Clean preflight after forced capture must still hit and return a stable
    // result even though snapshot arrays are memoized internally.
    const clean1 = engine.layoutTree(root, opts);
    assert.equal(clean1, engine.layoutTree(root, opts), 'clean preflight hits after forced captures');
    assert.equal(boxOf(clean1, child).x, 0);

    // Mutating earlier result boxes never leaks into cache entries.
    r1.nodes.get(child).x = -1;
    const r2 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r2, child).x, 0, 'fresh capture unaffected by earlier result mutation');
    assertLayoutMatchesFresh(root, opts, r2, [root, child], 'result isolation');
  });
});

test('M878 multi-run mixed mutation sequence matches a fresh engine at every step', () => {
  withInlineAdapter(() => {
    const a = makeVStyleNode({ width: 50, height: 20 }, 'width: 50px; height: 20px; margin-left: 2px');
    const b = el({ width: 30, height: 20 }, [], { style: { marginLeft: '4px', aspectRatio: '1 / 1' } });
    const t = text('hello');
    const root = el({ width: 200, height: 100 }, [a, b, t]);
    const opts = baseOpts({ measureTextRun: charMeasurer(10, 20) });
    const engine = createLayoutEngine();
    const nodes = [root, a, b, t];

    const steps = [
      ['initial', () => {}],
      ['a setProperty width', () => { a.style.setProperty('width', '70px'); }],
      ['a cssText', () => { a.style.cssText = 'width: 90px; margin-left: auto; height: 20px'; }],
      ['b plain margin edit', () => { b.style.marginLeft = '22px'; }],
      ['a in-place _entries', () => { a.style._entries[1][1] = '10px'; }],
      ['b style swap', () => { b.style = { marginLeft: '8px', width: '35px' }; }],
      ['a raw expando margins', () => { Object.defineProperty(a.style, 'margins', { value: { marginLeft: '9px' }, configurable: true }); }],
      ['a raw expando margins nested', () => { a.style.margins.marginLeft = '14px'; }],
      ['a remove expando', () => { delete a.style.margins; }],
      ['a style object swap', () => { a.style = createStyleDeclaration(); a.style.cssText = 'width: 45px; margin-left: 30px; height: 20px'; }],
      ['t text length', () => { t.text = 'hello world'; t.textContent = 'hello world'; }],
      ['a record swap', () => { a.record = makeStyle({ width: 120, height: 20 }); }],
    ];

    for (let i = 0; i < steps.length; i++) {
      const [label, mutate] = steps[i];
      mutate();
      // Alternate forced capture and clean preflight paths on the same engine.
      const forced = layoutWithForcedCapture(engine, root, opts);
      assertLayoutMatchesFresh(root, opts, forced, nodes, `step ${i} forced (${label})`);
      const clean = engine.layoutTree(root, opts);
      assertLayoutMatchesFresh(root, opts, clean, nodes, `step ${i} clean (${label})`);
    }
  });
});

test('M878 raw symbol expando, _onChange swap, _entries accessor, and adapter dispose/rebind invalidate', () => {
  withInlineAdapter((adapter) => {
    const child = makeVStyleNode({ width: 60, height: 24 }, 'width: 60px; height: 24px; margin-left: auto');
    const root = el({ width: 200, height: 100 }, [child]);
    const opts = baseOpts();
    const engine = createLayoutEngine();
    const raw = child.style.valueOf();

    const r1 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r1, child).x, 140);

    // A symbol expando on the raw target flips the VStyle source to the walked
    // (non-memo) segment; output stays identical and later edits stay caught.
    const sym = Symbol('m878-symbol-expando');
    raw[sym] = { note: 1 };
    const r2 = layoutWithForcedCapture(engine, root, opts);
    assertLayoutMatchesFresh(root, opts, r2, [root, child], 'symbol expando');
    child.style.setProperty('margin-left', '4px');
    const r3 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r3, child).x, 0, 'edit after symbol expando caught');
    assertLayoutMatchesFresh(root, opts, r3, [root, child], 'edit with symbol expando');
    delete raw[sym];

    // Replacing _onChange keeps it an own data prop; layout unaffected, cache
    // still has to track triples and style. Replacing _entries with a fresh
    // array (same triples) must be noticed through the identity anchor.
    const prevOnChange = raw._onChange;
    raw._onChange = () => {};
    const r4 = layoutWithForcedCapture(engine, root, opts);
    assertLayoutMatchesFresh(root, opts, r4, [root, child], 'onChange swap');
    raw._onChange = prevOnChange;

    raw._entries = raw._entries.map((e) => [e[0], e[1], e[2]]);
    const r5 = layoutWithForcedCapture(engine, root, opts);
    assertLayoutMatchesFresh(root, opts, r5, [root, child], 'entries array swap');
    child.style.setProperty('margin-left', 'auto');
    const r6 = layoutWithForcedCapture(engine, root, opts);
    assert.equal(boxOf(r6, child).x, 140, 'edit after entries array swap caught');
    assertLayoutMatchesFresh(root, opts, r6, [root, child], 'edit after entries swap');

    // Accessor descriptor on raw._entries must not be trusted as memo source.
    const entriesNow = raw._entries;
    Object.defineProperty(raw, '_entries', {
      get() { return entriesNow; },
      set(v) { void v; },
      enumerable: true, configurable: true,
    });
    const r7 = layoutWithForcedCapture(engine, root, opts);
    assertLayoutMatchesFresh(root, opts, r7, [root, child], 'entries accessor');
    Object.defineProperty(raw, '_entries', { value: entriesNow, writable: true, enumerable: true, configurable: true });
    const r8 = layoutWithForcedCapture(engine, root, opts);
    assertLayoutMatchesFresh(root, opts, r8, [root, child], 'entries restored data prop');

    // Disposing the inline adapter drops the VStyle memo (full walker path),
    // and rebinding it restores identical results. A fresh adapter instance is
    // used so the shared fixture stays live for the other tests.
    const freshAdapter = createInlineCoreAdapter((() => {
      const wasmBytes = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
      const instance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
      return { exports: instance.exports, memory: instance.exports.memory };
    })());
    setInlineCoreAdapterProvider(freshAdapter);
    const r9 = layoutWithForcedCapture(engine, root, opts);
    assertLayoutMatchesFresh(root, opts, r9, [root, child], 'fresh adapter swap');
    freshAdapter.dispose();
    assert.throws(() => layoutWithForcedCapture(engine, root, opts), (err) => {
      assert.equal(err && err.code, 'INLINE_CORE_ADAPTER_DISPOSED', `expected INLINE_CORE_ADAPTER_DISPOSED, got ${err && err.code}`);
      return true;
    }, 'disposed adapter style reads fail closed with typed error');
    setInlineCoreAdapterProvider(adapter);
    const r11 = layoutWithForcedCapture(engine, root, opts);
    assertLayoutMatchesFresh(root, opts, r11, [root, child], 'rebound adapter');
    child.style.setProperty('margin-left', '6px');
    const r12 = engine.layoutTree(root, opts);
    assert.notEqual(boxOf(r12, child).x, boxOf(r11, child).x, 'clean pass after rebind reflects fresh margin without stale cache');
    assertLayoutMatchesFresh(root, opts, r12, [root, child], 'clean pass after rebind');
  });
});

test('M878 deep nested margins chain and throwing getters invalidate through walked segments', () => {
  withInlineAdapter(() => {
    const m4 = { marginLeft: '12px' };
    const m3 = { margins: m4 };
    const m2 = { margins: m3 };
    const m1 = { margins: m2 };
    const child = el({ width: 60, height: 20 }, [], { style: { margins: m1 } });
    const root = el({ width: 200, height: 100 }, [child]);
    const opts = baseOpts();
    const engine = createLayoutEngine();

    layoutWithForcedCapture(engine, root, opts);
    layoutWithForcedCapture(engine, root, opts);
    m4.marginLeft = 'auto';
    const r1 = layoutWithForcedCapture(engine, root, opts);
    assertLayoutMatchesFresh(root, opts, r1, [root, child], 'deep margins auto');

    const gpThrowChild = el({ width: 40, height: 20 }, [], {
      style: {
        getPropertyValue(p) {
          if (p === 'margin-left') {
            if (gpThrowChild.__throwGp) throw new Error('gp-boom');
            return gpThrowChild.__gpVal;
          }
          return '';
        },
      },
    });
    gpThrowChild.__gpVal = 'auto';
    const root2 = el({ width: 200, height: 100 }, [gpThrowChild]);
    const r2 = layoutWithForcedCapture(engine, root2, opts);
    assert.equal(boxOf(r2, gpThrowChild).x, 160, 'gp auto centers 40px child in 200px root');
    gpThrowChild.__throwGp = true;
    assert.throws(() => layoutWithForcedCapture(engine, root2, opts), (err) => {
      for (let e = err; e; e = e.cause) { if (e.message === 'gp-boom') return true; }
      return false;
    });
    gpThrowChild.__throwGp = false;
    gpThrowChild.__gpVal = '';
    const r4 = layoutWithForcedCapture(engine, root2, opts);
    assertLayoutMatchesFresh(root2, opts, r4, [root2, gpThrowChild], 'gp recovered');
  });
});

test('M878 r2 outer Proxy marginLeft / cssText / ownKeys overrides never serve stale capture or preflight', () => {
  withInlineAdapter(() => {
    function makeTree(style) {
      const child = { tag: 'DIV', nodeType: 1, children: [], childNodes: [], record: encodeStyleRecordV2({ width: 60, height: 20 }), style };
      const root = el({ width: 200, height: 100 }, [child]);
      return { child, root, opts: baseOpts() };
    }
    // Case 1: outer Proxy overrides marginLeft with mutable closure state.
    {
      let override = null;
      const inner = createStyleDeclaration();
      inner.cssText = 'width: 60px; height: 20px; margin-left: 2px';
      const style = new Proxy(inner, { get(t, p, r) { if (p === 'marginLeft' && override !== null) return override; return Reflect.get(t, p, r); } });
      const { child, root, opts } = makeTree(style);
      const engine = createLayoutEngine();
      const w1 = engine.layoutTree(root, opts);
      const w2 = engine.layoutTree(root, opts);
      assert.equal(boxOf(w1, child).x, 0);
      override = 'auto';
      const clean = engine.layoutTree(root, opts);
      assert.notEqual(clean, w2, 'outer marginLeft override misses clean preflight');
      assert.equal(boxOf(clean, child).x, 140, 'outer marginLeft auto centers child');
      assertLayoutMatchesFresh(root, opts, clean, [root, child], 'outer marginLeft override');
      // Forced capture must also re-read live Proxy values and match fresh.
      const forced = layoutWithForcedCapture(engine, root, opts);
      assert.equal(boxOf(forced, child).x, 140);
      assertLayoutMatchesFresh(root, opts, forced, [root, child], 'outer marginLeft forced');
    }
    // Case 2: outer Proxy overrides cssText with mutable closure state.
    {
      let cssOverride = 'width: 60px; height: 20px; margin-left: 2px';
      const inner = createStyleDeclaration();
      inner.cssText = 'width: 60px; height: 20px; margin-left: 2px';
      const style = new Proxy(inner, { get(t, p, r) { if (p === 'cssText') return cssOverride; return Reflect.get(t, p, r); } });
      const { child, root, opts } = makeTree(style);
      const engine = createLayoutEngine();
      const w1 = engine.layoutTree(root, opts);
      const w2 = engine.layoutTree(root, opts);
      assert.equal(boxOf(w1, child).x, 0);
      cssOverride = 'width: 60px; height: 20px; margin-left: auto';
      const clean = engine.layoutTree(root, opts);
      assert.notEqual(clean, w2, 'outer cssText override misses clean preflight');
      assert.equal(boxOf(clean, child).x, 140, 'outer cssText auto centers child on clean preflight');
      assertLayoutMatchesFresh(root, opts, clean, [root, child], 'outer cssText clean');
      const forced = layoutWithForcedCapture(engine, root, opts);
      assert.equal(boxOf(forced, child).x, 140, 'outer cssText auto caught by forced capture');
      assertLayoutMatchesFresh(root, opts, forced, [root, child], 'outer cssText forced');
    }
    // Case 3: outer Proxy overrides ownKeys/gopd injecting marginall: auto
    // (lowercase marginall is a margin alias key that enters style fields).
    {
      const inner = createStyleDeclaration();
      inner.cssText = 'width: 60px; height: 20px';
      let inject = false;
      const style = new Proxy(inner, {
        get(t, p, r) { if (p === 'marginall' && inject) return 'auto'; return Reflect.get(t, p, r); },
        ownKeys(t) { const k = Reflect.ownKeys(t); return inject && !k.includes('marginall') ? [...k, 'marginall'] : k; },
        getOwnPropertyDescriptor(t, p) { if (p === 'marginall' && inject) return { value: 'auto', writable: true, enumerable: true, configurable: true }; return Reflect.getOwnPropertyDescriptor(t, p); },
      });
      const { child, root, opts } = makeTree(style);
      const beforeInjectParts = styleFieldsPartsSnapshot(style);
      const engine = createLayoutEngine();
      const w1 = engine.layoutTree(root, opts);
      const w2 = engine.layoutTree(root, opts);
      assert.equal(engine.layoutTree(root, opts), w1);
      assert.equal(boxOf(w1, child).x, 0);
      inject = true;
      assert.notDeepEqual(styleFieldsPartsSnapshot(style), beforeInjectParts, 'injected marginall changes live style fields');
      const clean = engine.layoutTree(root, opts);
      assert.notEqual(clean, w2, 'injected marginall via outer ownKeys must miss clean preflight (fingerprint changed)');
      assertLayoutMatchesFresh(root, opts, clean, [root, child], 'outer ownKeys clean');
      const forced = layoutWithForcedCapture(engine, root, opts);
      assertLayoutMatchesFresh(root, opts, forced, [root, child], 'outer ownKeys forced');
    }
    // Case 4: cssOverride warm 2px -> auto forced capture -> back to 2px clean.
    {
      let cssOverride = 'width: 60px; height: 20px; margin-left: 2px';
      const inner = createStyleDeclaration();
      inner.cssText = 'width: 60px; height: 20px; margin-left: 2px';
      const style = new Proxy(inner, { get(t, p, r) { if (p === 'cssText') return cssOverride; return Reflect.get(t, p, r); } });
      const { child, root, opts } = makeTree(style);
      const forcedOpts = { ...opts, dirtyNodes: [root] };
      const engine = createLayoutEngine();
      const r1 = engine.layoutTree(root, forcedOpts);
      assert.equal(boxOf(r1, child).x, 0);
      cssOverride = 'width: 60px; height: 20px; margin-left: auto';
      const r2 = engine.layoutTree(root, forcedOpts);
      assert.equal(boxOf(r2, child).x, 140, 'forced capture reflects live cssText auto');
      cssOverride = 'width: 60px; height: 20px; margin-left: 2px';
      const r3 = engine.layoutTree(root, opts);
      assert.notEqual(r3, r2, 'cssText round-trip back to 2px must not reuse stale auto result');
      assert.equal(boxOf(r3, child).x, 0, 'round-trip back to 2px clears auto');
      assertLayoutMatchesFresh(root, opts, r3, [root, child], 'cssText round-trip clean');
    }
  });
});

test('M878 r2 non-extensible / frozen raw target, _entries accessor, and symbol expando are handled without stale snapshots', () => {
  withInlineAdapter(() => {
    function makeTree(style) {
      const child = { tag: 'DIV', nodeType: 1, children: [], childNodes: [], record: encodeStyleRecordV2({ width: 60, height: 20 }), style };
      const root = el({ width: 200, height: 100 }, [child]);
      return { child, root, opts: baseOpts() };
    }
    // Object.preventExtensions(raw) makes VStyle ownKeys omit non-configurable
    // target keys (Proxy invariant TypeError). Under ADR-037 that error fails
    // closed instead of being swallowed; restoring a valid style recovers cleanly.
    {
      const style = createStyleDeclaration();
      style.cssText = 'width: 60px; height: 20px; margin-left: auto';
      const { child, root, opts } = makeTree(style);
      const engine = createLayoutEngine();
      const r1 = engine.layoutTree(root, opts);
      assert.equal(boxOf(r1, child).x, 140);
      const cleanBefore = engine.layoutTree(root, opts);
      assert.equal(cleanBefore, r1, 'clean repeat hits before preventExtensions');
      const raw = style.valueOf();
      Object.preventExtensions(raw);
      const isInvariantTypeError = (err) => {
        for (let e = err; e; e = e.cause) { if (e instanceof TypeError) return true; }
        return false;
      };
      assert.throws(() => layoutWithForcedCapture(engine, root, opts), isInvariantTypeError,
        'non-extensible raw Proxy ownKeys invariant violation fails closed with TypeError cause');
      assert.throws(() => engine.layoutTree(root, opts), isInvariantTypeError,
        'clean pass also fails closed while Proxy invariant is violated');
      const replacement = createStyleDeclaration();
      replacement.cssText = 'width: 60px; height: 20px; margin-left: 4px';
      child.style = replacement;
      const recovered = engine.layoutTree(root, opts);
      assert.notEqual(boxOf(recovered, child).x, boxOf(r1, child).x, 'recovered pass reads fresh style without stale cache');
      assertLayoutMatchesFresh(root, opts, recovered, [root, child], 'recovered after style replacement');
      const repeat = engine.layoutTree(root, opts);
      assert.equal(repeat, recovered, 'clean repeat after recovery hits fresh cache entry');
      engine.dispose();
    }
    // Accessor on raw._entries must not be trusted as a cached data property.
    {
      const style = createStyleDeclaration();
      style.cssText = 'width: 60px; height: 20px; margin-left: auto';
      const { child, root, opts } = makeTree(style);
      const engine = createLayoutEngine();
      engine.layoutTree(root, opts);
      const raw = style.valueOf();
      const entriesNow = raw._entries;
      Object.defineProperty(raw, '_entries', {
        get() { return entriesNow; },
        set(v) { void v; },
        enumerable: true, configurable: true,
      });
      const clean = engine.layoutTree(root, opts);
      assertLayoutMatchesFresh(root, opts, clean, [root, child], 'entries accessor');
      Object.defineProperty(raw, '_entries', { value: entriesNow, writable: true, enumerable: true, configurable: true });
      const forced = layoutWithForcedCapture(engine, root, opts);
      assertLayoutMatchesFresh(root, opts, forced, [root, child], 'entries restored');
    }
    // Symbol expando and _onChange swap on the raw target.
    {
      const style = createStyleDeclaration();
      style.cssText = 'width: 60px; height: 20px; margin-left: auto';
      const { child, root, opts } = makeTree(style);
      const engine = createLayoutEngine();
      engine.layoutTree(root, opts);
      const raw = style.valueOf();
      const sym = Symbol('m878-r2-sym');
      raw[sym] = 1;
      const clean = engine.layoutTree(root, opts);
      assertLayoutMatchesFresh(root, opts, clean, [root, child], 'symbol expando');
      delete raw[sym];
      const prev = raw._onChange;
      raw._onChange = () => {};
      const forced = layoutWithForcedCapture(engine, root, opts);
      assertLayoutMatchesFresh(root, opts, forced, [root, child], 'onChange swap');
      raw._onChange = prev;
    }
  });
});

test('M878 engine source stays pure LF ESM with the node style memo present', () => {
  const src = readFileSync(new URL('../../src/air-layout/engine.mjs', import.meta.url), 'utf8');
  assert.equal(src.includes('\r'), false, 'engine.mjs pure LF');
  assert.equal(/^\s*import\b.*\bnode:/m.test(src), false, 'no node: imports');
  assert.equal(/\beval\s*\(/.test(src), false, 'no eval');
  assert.equal(/new\s+Function\s*\(/.test(src), false, 'no new Function');
  assert.ok(src.includes('const nodeStylePartsMemo = new WeakMap()'), 'node style parts memo present');
  assert.ok(src.includes('function matchWalkSeg('), 'walked replay compare sink present');
  assert.equal(src.includes('matchVsStyleSeg'), false, 'no VStyle Declaration anchor fast path remains');
});
