// M345 S2h-3: host-sampled animation contract + host animation sampler tests.
//
// Covers:
//   - JS-oracle parity (`buildRenderPlan`) for kernel plans built with the
//     `hostSampledAnimation` contract from `createHostAnimationSampler`:
//     opacity / color / background-color / border-color / border-width /
//     border-radius / visibility / transform / box-shadow animations, glyph
//     color animation, multi-node order, `display: none` elements and
//     pseudo-element visits;
//   - transitions across a persistent sampler session (baseline / start /
//     retarget / settle) with meta deep-equal to the JS oracle registry;
//   - paused / delayed / fill animation running-count rules and ANC1 pause
//     elapsed entries;
//   - sampled output side-table selection (`hostSampledSideTables`) when the
//     anim kernel appended transform / shadow rows;
//   - the no-animation / inactive path (static paint, word 116 stripped);
//   - `AIR_PLAN_ANIMATION_META` / `AIR_PLAN_TRANSITION_META` symbol attach
//     (non-enumerable, frozen, deep-equal to the JS walker's meta);
//   - `hostSampledAnimation` contract gate negatives (missing sampled row on
//     word 116 !== 0, sampled row still carrying word 116, malformed rows and
//     malformed contract fields) and sampler typed errors / stats.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { evaluateTimingFunction } from '../../src/air-style/values.mjs';
import {
  AIR_PLAN_ANIMATION_META,
  AIR_PLAN_TRANSITION_META,
  buildRenderPlan,
  createTransitionRegistryOracle,
  normalizeStyle,
  packRenderPlan,
  preparePseudoElements,
  renderPlanItemToInstanceFields,
} from '../../src/air-runtime/render-plan.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import {
  HOST_SAMPLER_ERROR,
  HostAnimationSamplerError,
  createHostAnimationSampler,
} from '../../src/air-runtime/host-animation-sampler.mjs';
import { createAnimKernelAdapter } from '../../src/air-runtime/anim-kernel-adapter.mjs';

const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });
const F32 = Math.fround;

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const V3_CORE = instantiate(V3_WASM);
let cachedAnimAdapter = null;
function animAdapter() {
  if (cachedAnimAdapter === null) cachedAnimAdapter = createAnimKernelAdapter({ core: V3_CORE });
  return cachedAnimAdapter;
}

function approxEqual(a, b, eps = 1e-5) {
  return Math.abs(a - b) <= eps;
}

function expectCoreError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RenderPlanCoreError, `expected RenderPlanCoreError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

function expectSamplerError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof HostAnimationSamplerError, `expected HostAnimationSamplerError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

function projectItem(item) {
  return {
    kind: Math.round(item.kind),
    role: item.role,
    nodeId: Math.round(item.nodeId),
    rect: item.rect.map(F32),
    radius: item.radius.map(F32),
    radiusY: item.radiusY ? item.radiusY.map(F32) : null,
    color: item.color.map(F32),
    borderColor: item.borderColor.map(F32),
    borderWidth: F32(item.borderWidth),
    clipRect: item.clipRect ? item.clipRect.map(F32) : null,
    textureRef: item.textureRef === null || item.textureRef === undefined ? null : F32(item.textureRef),
    texOrAtlasPage: Math.round(item.texOrAtlasPage || 0),
    glyphUvs: item.glyphUvs ? item.glyphUvs.map(F32) : null,
    uvRect: item.uvRect ? item.uvRect.map(F32) : null,
    flags: (item.flags || 0) & ~128,
    opacity: F32(item.opacity),
    extra: item.extra.map(F32),
    borderWidths: item.borderWidths ? item.borderWidths.map(F32) : null,
    aExtra: item.aExtra ? item.aExtra.map(F32) : null,
    borderStyle: item.borderStyle === null || item.borderStyle === undefined ? null : Math.round(item.borderStyle),
    pseudo: item.pseudo === '::before' ? 1 : (item.pseudo === '::after' ? 2 : 0),
    textStroke: item.textStroke
      ? { width: F32(item.textStroke.width), color: item.textStroke.color.map(F32) }
      : null,
  };
}

const TEXT_PROVIDER = () => ({
  runs: [{
    text: 'Hi',
    rect: [12, 24, 60, 16],
    glyphs: [
      { rect: [12, 24, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
      { rect: [22, 24, 10, 12], uvs: [0.5, 0, 1, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
    ],
  }],
});

/**
 * Resolver-backed scene. Element nodes are created once per scene; pass
 * `options.nodes` to reuse the same node objects across frames (persistent
 * transition registry parity).
 */
function createSceneNodes(options = {}) {
  const { text = false, hidden = false } = options;
  let nextId = 1;
  const el = (tag, cls) => ({
    nodeType: 1,
    nodeId: nextId++,
    tagName: tag.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  });
  const root = el('div', 'root');
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  let textNode = null;
  if (text) {
    textNode = {
      nodeType: 3,
      nodeId: nextId++,
      tagName: '#TEXT',
      parentNode: card,
      childNodes: [],
      textContent: 'Hi',
      className: '',
      attributes: {},
      style: {},
      flags: 0,
    };
    card.childNodes.push(textNode);
  }
  let hiddenNode = null;
  if (hidden) {
    hiddenNode = el('div', 'hidden');
    root.childNodes.push(hiddenNode);
    hiddenNode.parentNode = root;
  }
  return { root, card, textNode, hiddenNode };
}

function makeScene(options = {}) {
  const { rules, keyframes = null, text = false, hidden = false, pseudo = false } = options;
  const nodes = options.nodes || createSceneNodes({ text, hidden });
  const { root, card, textNode, hiddenNode } = nodes;
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  if (keyframes !== null) resolver.setKeyframes(keyframes);
  const res = resolver.resolveTree(root, { viewport: VP });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
  ]);
  if (textNode) boxes.set(textNode, { x: 12, y: 24, width: 60, height: 16 });
  if (hiddenNode) boxes.set(hiddenNode, { x: 0, y: 0, width: 20, height: 10 });
  const styleOf = (node) => res.styles.get(node) || null;
  const layoutOf = (node) => boxes.get(node) || null;
  const styleRecordV2Of = (node, pseudoName) => resolver.getStyleRecordV2(node, pseudoName === undefined ? null : pseudoName);
  let pseudoElements;
  if (pseudo) {
    const pseudoContents = options.pseudoContents || {};
    const pseudoBoxes = options.pseudoBoxes || {};
    pseudoElements = preparePseudoElements(root, {
      getPseudoStyle: (node, pseudoName) => resolver.resolvePseudo(node, pseudoName, { viewport: VP }),
      getPseudoContent: (node, pseudoName) => pseudoContents[`${node.nodeId}:${pseudoName}`] || '',
      layoutPseudoBox: (node, pseudoName) => pseudoBoxes[`${node.nodeId}:${pseudoName}`] || null,
    });
  }
  return { root, card, textNode, hiddenNode, resolver, res, boxes, styleOf, layoutOf, styleRecordV2Of, pseudoElements };
}

function nodeIsDisplayNone(scene, node) {
  const raw = scene.styleOf(node);
  const row = scene.styleRecordV2Of(node, null);
  if (!row) return false;
  const normalized = normalizeStyle(raw, scene.res.sideTables, null, { words: row, tables: scene.res.sideTablesV2 });
  return normalized.display === 0;
}

/**
 * Visits in the JS plan walker's order: every element in pre-order (including
 * `display: none`, which the JS walker samples before its display check),
 * pseudo visits for staged descriptors of non-hidden origins, text nodes
 * excluded (the JS walker never samples text nodes).
 */
function collectVisits(scene) {
  const visits = [];
  const tables = scene.res.sideTablesV2;
  const pseudoByOrigin = new Map();
  if (Array.isArray(scene.pseudoElements)) {
    for (const descriptor of scene.pseudoElements) {
      const origin = descriptor.originNode || descriptor.origin || null;
      if (!origin) continue;
      if (!pseudoByOrigin.has(origin)) pseudoByOrigin.set(origin, []);
      pseudoByOrigin.get(origin).push(descriptor.pseudo);
    }
  }
  const walk = (node) => {
    if (!node || node.nodeType !== 1) return;
    const row = scene.styleRecordV2Of(node, null);
    if (row) visits.push({ node, styleRecordV2: row, tables });
    if (nodeIsDisplayNone(scene, node)) return;
    const pseudos = pseudoByOrigin.get(node) || [];
    for (const pseudoName of pseudos) {
      const pseudoRow = scene.styleRecordV2Of(node, pseudoName);
      if (pseudoRow) visits.push({ node, pseudo: pseudoName, styleRecordV2: pseudoRow, tables });
    }
    for (const child of node.childNodes) walk(child);
  };
  walk(scene.root);
  return visits;
}

function jsInput(scene, extra = {}) {
  return {
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textNode ? TEXT_PROVIDER : undefined,
    viewport: VP,
    styleRecordV2Of: scene.styleRecordV2Of,
    styleRecordV2SideTables: scene.res.sideTablesV2,
    pseudoElements: scene.pseudoElements,
    keyframesOf: (name) => scene.resolver.getKeyframes(name),
    animKernel: animAdapter(),
    ...extra,
  };
}

function sampleScene(scene, sampler, clock = {}) {
  return sampler.sample({
    visits: collectVisits(scene),
    tables: scene.res.sideTablesV2,
    keyframesOf: (name) => scene.resolver.getKeyframes(name),
    viewport: { width: VP.width, height: VP.height },
    rootFontSize: 16,
    ...clock,
  });
}

function assertMetaSymbol(plan, symbol, expected, label) {
  const actual = plan[symbol];
  if (expected === null || expected === undefined) {
    assert.equal(actual, undefined, `${label}: meta symbol must be absent`);
    return;
  }
  assert.ok(actual, `${label}: meta symbol present`);
  assert.deepEqual(actual, expected, `${label}: meta deep-equal JS oracle`);
  assert.equal(Object.prototype.propertyIsEnumerable.call(plan, symbol), false, `${label}: meta symbol non-enumerable`);
  assert.equal(Object.isFrozen(actual), true, `${label}: meta frozen`);
}

function assertPlanParity(jsPlan, out, label) {
  assert.equal(out.itemCount, jsPlan.items.length, `${label}: item count`);
  assert.deepEqual(out.items.map(projectItem), jsPlan.items.map(projectItem), `${label}: item rows`);
  const jsPacked = packRenderPlan(jsPlan);
  assert.equal(out.instanceCount, jsPacked.instanceCount, `${label}: instance count`);
  assert.equal(out.instances.length, jsPacked.buffer.length, `${label}: instance buffer length`);
  const stride = 44;
  for (let i = 0; i < out.instances.length; i += 1) {
    // aParams[2] (offset 22) is the opaque auxHandle: the render kernel stores
    // the shadow side-table row index for shadow items while the JS walker
    // passes -1 for animated shadowRef arrays; only filter/backdrop-blur
    // roles expose the clip-table auxHandle contractually.
    const itemIndex = Math.floor(i / stride);
    const role = jsPlan.items[itemIndex] ? jsPlan.items[itemIndex].role : null;
    if ((i % stride) === 22 && role !== 'filter' && role !== 'backdrop-blur') continue;
    assert.ok(
      approxEqual(out.instances[i], jsPacked.buffer[i], 1e-5),
      `${label}: instance float ${i} ${out.instances[i]} != ${jsPacked.buffer[i]}`,
    );
  }
  for (let i = 0; i < jsPlan.items.length; i += 1) {
    const fields = renderPlanItemToInstanceFields(jsPlan.items[i]);
    const expectedMatrix = [...fields.aMatLoc1, ...fields.aMatLoc2.slice(0, 2)].map(F32);
    assert.ok(
      out.itemMatrices[i].matrix.every((value, k) => approxEqual(value, expectedMatrix[k], 1e-5)),
      `${label}: item ${i} matrix`,
    );
  }
  assertMetaSymbol(out.plan, AIR_PLAN_ANIMATION_META, jsPlan[AIR_PLAN_ANIMATION_META] || null, `${label} animation`);
  assertMetaSymbol(out.plan, AIR_PLAN_TRANSITION_META, jsPlan[AIR_PLAN_TRANSITION_META] || null, `${label} transition`);
}

function withAdapter(fn) {
  const adapter = createRenderPlanCoreAdapter(V3_CORE);
  const sampler = createHostAnimationSampler({ core: V3_CORE });
  try {
    return fn({ adapter, sampler });
  } finally {
    sampler.dispose();
    adapter.dispose();
  }
}

const FADE_FRAMES = [
  { offset: 0, declarations: { opacity: '0' } },
  { offset: 1, declarations: { opacity: '1' } },
];
const FADE_KEYFRAMES = [{ name: 'fade', frames: FADE_FRAMES }];

// ---------------------------------------------------------------------------
// Animation parity vs JS buildRenderPlan
// ---------------------------------------------------------------------------

test('M345 animation parity: opacity/color/bg/border/radius/visibility animations vs JS oracle', () => {
  const rules = [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(200, 100, 50)',
        color: 'rgb(255, 0, 0)',
        border: '2px solid rgb(10, 20, 30)',
        'border-radius': '2px',
        opacity: '0.5',
        animation: 'paint 1s linear infinite',
      },
    },
  ];
  const keyframes = [{
    name: 'paint',
    frames: [
      {
        offset: 0,
        declarations: {
          opacity: '0.2',
          color: 'rgb(0, 0, 255)',
          'background-color': 'rgb(0, 128, 0)',
          'border-color': 'rgb(255, 255, 0)',
          'border-width': '4px',
          'border-radius': '8px',
          visibility: 'hidden',
        },
      },
      {
        offset: 1,
        declarations: {
          opacity: '1',
          color: 'rgb(255, 0, 0)',
          'background-color': 'rgb(200, 100, 50)',
          'border-color': 'rgb(10, 20, 30)',
          'border-width': '2px',
          'border-radius': '2px',
          visibility: 'visible',
        },
      },
    ],
  }];
  const scene = makeScene({ rules, keyframes, text: true });
  withAdapter(({ adapter, sampler }) => {
    const clock = { animationTimeMs: 250, animationStartMs: 0 };
    const jsPlan = buildRenderPlan(jsInput(scene, clock));
    const hsa = sampleScene(scene, sampler, clock);
    assert.equal(hsa.active, true);
    assert.deepEqual(hsa.animationMeta, { count: 1, runningCount: 1, timeMs: 250 });
    const out = adapter.buildPlan({ ...jsInput(scene, clock), hostSampledAnimation: hsa });
    assertPlanParity(jsPlan, out, 'paint animation');
    // Sampled values land in the staged row: opacity 0.2 + (1-0.2)*0.25 = 0.4.
    const bg = out.items.find((item) => Math.round(item.nodeId) === scene.card.nodeId && item.role === 'background');
    assert.ok(approxEqual(bg.opacity, 0.4, 1e-5), `opacity 0.4 expected, got ${bg.opacity}`);
    // radius 8px -> 2px at 25%: 8 + (2 - 8) * 0.25 = 6.5.
    assert.ok(approxEqual(bg.radius[0], 6.5, 1e-5), `radius 6.5 expected, got ${bg.radius[0]}`);
    assert.equal(out.stats.hostSampledRows, collectVisits(scene).length);
    assert.equal(out.stats.animationMetaPresent, 1);
    assert.equal(out.stats.transitionMetaPresent, 0);
    assert.equal(out.stats.hostSampledSideTables, 0);
    assert.deepEqual(out.animationMeta, jsPlan[AIR_PLAN_ANIMATION_META]);
  });
});

test('M345 animation parity: transform + box-shadow overrides stage sampled output side tables', () => {
  const rules = [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(200, 100, 50)',
        'box-shadow': '1px 2px 3px rgba(0, 0, 0, 0.5)',
        transform: 'translate(0px, 0px)',
        animation: 'morph 1s linear infinite',
      },
    },
  ];
  const keyframes = [{
    name: 'morph',
    frames: [
      {
        offset: 0,
        declarations: {
          transform: 'translate(0px, 0px)',
          'box-shadow': '0px 0px 0px rgba(0, 0, 0, 0)',
        },
      },
      {
        offset: 1,
        declarations: {
          transform: 'translate(20px, 10px)',
          'box-shadow': '4px 4px 8px rgba(0, 0, 0, 0.5)',
        },
      },
    ],
  }];
  const scene = makeScene({ rules, keyframes });
  withAdapter(({ adapter, sampler }) => {
    const clock = { animationTimeMs: 500, animationStartMs: 0 };
    const jsPlan = buildRenderPlan(jsInput(scene, clock));
    const hsa = sampleScene(scene, sampler, clock);
    assert.ok(hsa.sideTables instanceof Uint32Array, 'transform/shadow override produces output UST1 side tables');
    assert.ok(hsa.sideTables.length > 0);
    assert.equal(hsa.stats.overridesApplied, 1);
    const out = adapter.buildPlan({ ...jsInput(scene, clock), hostSampledAnimation: hsa });
    assertPlanParity(jsPlan, out, 'transform+shadow animation');
    assert.equal(out.stats.hostSampledSideTables, 1, 'sampled output side tables staged');
    assert.ok(out.stats.sideTableWords > 132, 'staged UST1 stream carries the appended transform/shadow rows');
    const bg = out.items.find((item) => Math.round(item.nodeId) === scene.card.nodeId && item.role === 'background');
    assert.ok(approxEqual(bg.matrix[4], 10, 1e-5), `translate x 10 expected, got ${bg.matrix[4]}`);
    assert.ok(approxEqual(bg.matrix[5], 5, 1e-5), `translate y 5 expected, got ${bg.matrix[5]}`);
    assert.ok(out.items.some((item) => item.role === 'shadow'), 'animated box-shadow item emitted');
  });
});

test('M345 animation parity: multi-node order, display:none element and pseudo visit', () => {
  const rules = [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { 'background-color': 'rgb(200, 100, 50)', opacity: '0.5', animation: 'fade 1s linear infinite' } },
    { selector: '.hidden', declarations: { 'background-color': 'rgb(5, 6, 7)', display: 'none', animation: 'fade 1s linear infinite' } },
    { selector: '.card::before', declarations: { content: '"hi"', 'background-color': 'rgb(1, 2, 3)', animation: 'fade 1s linear infinite' } },
  ];
  const scene = makeScene({
    rules,
    keyframes: FADE_KEYFRAMES,
    hidden: true,
    pseudo: true,
    pseudoContents: { [`2:::before`]: '"hi"' },
    pseudoBoxes: { [`2:::before`]: { x: 12, y: 22, width: 30, height: 14 } },
  });
  withAdapter(({ adapter, sampler }) => {
    const clock = { animationTimeMs: 250, animationStartMs: 0 };
    const jsPlan = buildRenderPlan(jsInput(scene, clock));
    const hsa = sampleScene(scene, sampler, clock);
    // JS walker samples elements before the display check (card + hidden) and
    // pseudo visits (card::before): 3 animation samples, all running.
    assert.deepEqual(hsa.animationMeta, { count: 3, runningCount: 3, timeMs: 250 });
    assert.deepEqual(hsa.animationMeta, jsPlan[AIR_PLAN_ANIMATION_META]);
    const out = adapter.buildPlan({ ...jsInput(scene, clock), hostSampledAnimation: hsa });
    assertPlanParity(jsPlan, out, 'multi-node + display:none + pseudo');
    // display:none element stages a sampled row but emits no items.
    assert.equal(out.stats.hostSampledRows, 4, 'root + card + hidden + card::before sampled');
    assert.equal(out.items.some((item) => Math.round(item.nodeId) === scene.hiddenNode.nodeId), false, 'display:none element emits no items');
    assert.ok(out.items.some((item) => item.pseudo === '::before'), 'pseudo item emitted');
    const pseudoBox = out.items.find((item) => item.pseudo === '::before' && item.role === 'background');
    assert.ok(approxEqual(pseudoBox.opacity, 0.0625, 1e-5), `pseudo opacity 0.5*0.5*0.25 = 0.0625, got ${pseudoBox.opacity}`);
  });
});

// ---------------------------------------------------------------------------
// Transitions: persistent sampler session vs JS oracle registry
// ---------------------------------------------------------------------------

test('M345 transitions: baseline / start / retarget / settle meta + paint parity across frames', () => {
  withAdapter(({ adapter, sampler }) => {
    const oracle = createTransitionRegistryOracle();
    // Same node objects across frames: the JS oracle registry keys by node
    // identity and the kernel registry by (node_id, pseudo).
    const nodes = createSceneNodes({});
    const frame = (bg, timeMs) => {
      const scene = makeScene({
        nodes,
        rules: [
          { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
          { selector: '.card', declarations: { 'background-color': bg, transition: 'background-color 1s linear' } },
        ],
      });
      const clock = { transitionTimeMs: timeMs, transitionStartMs: 0 };
      const input = jsInput(scene, { ...clock, transitionRegistry: oracle });
      const jsPlan = buildRenderPlan(input);
      const hsa = sampleScene(scene, sampler, clock);
      const out = adapter.buildPlan({ ...input, hostSampledAnimation: hsa });
      return { jsPlan, out, hsa, scene };
    };
    // Baseline frame: registry snapshot only, no overrides.
    const f1 = frame('rgb(200, 0, 0)', 0);
    assert.deepEqual(f1.out.plan[AIR_PLAN_TRANSITION_META], f1.jsPlan[AIR_PLAN_TRANSITION_META]);
    assert.deepEqual(f1.out.plan[AIR_PLAN_TRANSITION_META], {
      count: 2, runningCount: 0, trackCount: 0, startedCount: 0, retargetedCount: 0, settledCount: 0, timeMs: 0, originMs: 0,
    });
    assertPlanParity(f1.jsPlan, f1.out, 'transition baseline');

    // Start: bg changes red -> blue at t=500; track starts.
    const f2 = frame('rgb(0, 0, 200)', 500);
    assertPlanParity(f2.jsPlan, f2.out, 'transition start');
    assert.deepEqual(f2.out.plan[AIR_PLAN_TRANSITION_META], f2.jsPlan[AIR_PLAN_TRANSITION_META]);
    assert.equal(f2.out.plan[AIR_PLAN_TRANSITION_META].startedCount, 1);
    assert.equal(f2.out.plan[AIR_PLAN_TRANSITION_META].runningCount, 1);
    assert.equal(f2.out.plan[AIR_PLAN_TRANSITION_META].trackCount, 1);

    // Mid-flight t=1000: half-way red -> blue.
    const f3 = frame('rgb(0, 0, 200)', 1000);
    assertPlanParity(f3.jsPlan, f3.out, 'transition mid');
    const bgMid = f3.out.items.find((item) => Math.round(item.nodeId) === f3.scene.card.nodeId && item.role === 'background');
    assert.ok(approxEqual(bgMid.color[0], 200 / 255 / 2, 1e-4), `mid red ${bgMid.color[0]}`);
    assert.ok(approxEqual(bgMid.color[2], 200 / 255 / 2, 1e-4), `mid blue ${bgMid.color[2]}`);

    // Retarget at t=750: bg changes blue -> green while the first track is active.
    const f4 = frame('rgb(0, 200, 0)', 750);
    assertPlanParity(f4.jsPlan, f4.out, 'transition retarget');
    assert.deepEqual(f4.out.plan[AIR_PLAN_TRANSITION_META], f4.jsPlan[AIR_PLAN_TRANSITION_META]);
    assert.equal(f4.out.plan[AIR_PLAN_TRANSITION_META].retargetedCount, 1);
    assert.equal(f4.out.plan[AIR_PLAN_TRANSITION_META].runningCount, 1);

    // Settle: t=1900 is past the retargeted 1s track (started 750).
    const f5 = frame('rgb(0, 200, 0)', 1900);
    assertPlanParity(f5.jsPlan, f5.out, 'transition settle');
    assert.deepEqual(f5.out.plan[AIR_PLAN_TRANSITION_META], f5.jsPlan[AIR_PLAN_TRANSITION_META]);
    assert.equal(f5.out.plan[AIR_PLAN_TRANSITION_META].settledCount, 1);
    assert.equal(f5.out.plan[AIR_PLAN_TRANSITION_META].runningCount, 0);
    assert.equal(f5.out.plan[AIR_PLAN_TRANSITION_META].trackCount, 0);
    const bgSettled = f5.out.items.find((item) => Math.round(item.nodeId) === f5.scene.card.nodeId && item.role === 'background');
    assert.ok(approxEqual(bgSettled.color[1], 200 / 255, 1e-4), `settled green ${bgSettled.color[1]}`);
    assert.equal(f5.hsa.transitionMeta.runningCount, 0);
    assert.equal(f5.hsa.transitionMeta.trackCount, 0);
  });
});

test('M345 transitions: transitions-only frame (no keyframes lookup) keeps animation meta null', () => {
  const nodes = createSceneNodes({});
  const scene = makeScene({
    nodes,
    rules: [
      { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
      { selector: '.card', declarations: { 'background-color': 'rgb(200, 0, 0)', transition: 'background-color 1s linear' } },
    ],
  });
  withAdapter(({ adapter, sampler }) => {
    const oracle = createTransitionRegistryOracle();
    // Baseline frame at t=0, then change at t=500 with no animation clock.
    const clock1 = { transitionTimeMs: 0, transitionStartMs: 0 };
    const input1 = jsInput(scene, { ...clock1, transitionRegistry: oracle });
    const hsa1 = sampleScene(scene, sampler, clock1);
    assert.equal(hsa1.active, true);
    assert.equal(hsa1.animationMeta, null);
    assert.deepEqual(hsa1.transitionMeta, {
      count: 2, runningCount: 0, trackCount: 0, startedCount: 0, retargetedCount: 0, settledCount: 0, timeMs: 0, originMs: 0,
    });
    assertPlanParity(buildRenderPlan(input1), adapter.buildPlan({ ...input1, hostSampledAnimation: hsa1 }), 'transitions-only baseline');

    const scene2 = makeScene({
      nodes,
      rules: [
        { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
        { selector: '.card', declarations: { 'background-color': 'rgb(0, 0, 200)', transition: 'background-color 1s linear' } },
      ],
    });
    const clock2 = { transitionTimeMs: 500, transitionStartMs: 0 };
    const input2 = jsInput(scene2, { ...clock2, transitionRegistry: oracle });
    const hsa2 = sampleScene(scene2, sampler, clock2);
    assert.equal(hsa2.animationMeta, null);
    assert.equal(hsa2.transitionMeta.startedCount, 1);
    assertPlanParity(buildRenderPlan(input2), adapter.buildPlan({ ...input2, hostSampledAnimation: hsa2 }), 'transitions-only start');
  });
});

// ---------------------------------------------------------------------------
// Paused / delay / fill + ANC1 pause entries
// ---------------------------------------------------------------------------

test('M345 paused/delay/fill: running-count parity and kernel sampled values', () => {
  withAdapter(({ adapter, sampler }) => {
    const delayScene = makeScene({
      rules: [
        { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
        { selector: '.card', declarations: { 'background-color': 'rgb(200, 100, 50)', opacity: '0.5', animation: 'fade 1s linear 0.5s infinite' } },
      ],
      keyframes: FADE_KEYFRAMES,
    });
    // Before the 0.5s delay: still running (frame driving), static fill.
    const beforeClock = { animationTimeMs: 250, animationStartMs: 0 };
    const beforeJs = buildRenderPlan(jsInput(delayScene, beforeClock));
    const beforeHsa = sampleScene(delayScene, sampler, beforeClock);
    assert.deepEqual(beforeHsa.animationMeta, { count: 1, runningCount: 1, timeMs: 250 });
    assert.deepEqual(beforeHsa.animationMeta, beforeJs[AIR_PLAN_ANIMATION_META]);
    const beforeOut = adapter.buildPlan({ ...jsInput(delayScene, beforeClock), hostSampledAnimation: beforeHsa });
    assertPlanParity(beforeJs, beforeOut, 'delay before');
    const beforeBg = beforeOut.items.find((item) => Math.round(item.nodeId) === delayScene.card.nodeId && item.role === 'background');
    assert.ok(approxEqual(beforeBg.opacity, 0.5, 1e-5), 'fill none before delay keeps static opacity');

    // Inside the active window: opacity 0.25.
    const activeClock = { animationTimeMs: 750, animationStartMs: 0 };
    const activeJs = buildRenderPlan(jsInput(delayScene, activeClock));
    const activeHsa = sampleScene(delayScene, sampler, activeClock);
    assert.deepEqual(activeHsa.animationMeta, { count: 1, runningCount: 1, timeMs: 750 });
    const activeOut = adapter.buildPlan({ ...jsInput(delayScene, activeClock), hostSampledAnimation: activeHsa });
    assertPlanParity(activeJs, activeOut, 'delay after');
    const activeBg = activeOut.items.find((item) => Math.round(item.nodeId) === delayScene.card.nodeId && item.role === 'background');
    assert.ok(approxEqual(activeBg.opacity, 0.25, 1e-5), 'fade at 250ms of active window');

    // Paused record: never counts as running; kernel samples paused at elapsed 0.
    const pausedScene = makeScene({
      rules: [
        { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
        {
          selector: '.card',
          declarations: {
            'background-color': 'rgb(200, 100, 50)',
            opacity: '0.5',
            'animation-name': 'fade',
            'animation-duration': '1s',
            'animation-iteration-count': 'infinite',
            'animation-play-state': 'paused',
          },
        },
      ],
      keyframes: FADE_KEYFRAMES,
    });
    const pausedClock = { animationTimeMs: 250, animationStartMs: 0 };
    const pausedJs = buildRenderPlan(jsInput(pausedScene, pausedClock));
    const pausedHsa = sampleScene(pausedScene, sampler, pausedClock);
    assert.deepEqual(pausedHsa.animationMeta, { count: 1, runningCount: 0, timeMs: 250 });
    assert.deepEqual(pausedHsa.animationMeta, pausedJs[AIR_PLAN_ANIMATION_META]);
    const pausedOut = adapter.buildPlan({ ...jsInput(pausedScene, pausedClock), hostSampledAnimation: pausedHsa });
    assertPlanParity(pausedJs, pausedOut, 'paused');
    const pausedBg = pausedOut.items.find((item) => Math.round(item.nodeId) === pausedScene.card.nodeId && item.role === 'background');
    assert.ok(approxEqual(pausedBg.opacity, 0, 1e-5), 'paused record samples at elapsed 0');

    // ANC1 pause entry: per-record elapsed freezes the sampled value at the
    // override time while runningCount keeps the paused rule.
    const pauseEntryOf = () => ({ recordElapsedMs: [700] });
    const overrideClock = { animationTimeMs: 250, animationStartMs: 0, animationPauseEntryOf: pauseEntryOf };
    const overrideHsa = sampleScene(pausedScene, sampler, overrideClock);
    assert.deepEqual(overrideHsa.animationMeta, { count: 1, runningCount: 0, timeMs: 250 });
    const overrideOut = adapter.buildPlan({ ...jsInput(pausedScene, overrideClock), hostSampledAnimation: overrideHsa });
    const overrideBg = overrideOut.items.find((item) => Math.round(item.nodeId) === pausedScene.card.nodeId && item.role === 'background');
    // Kernel animation opacity overrides replace the static opacity; the
    // paused row uses the default 'ease' timing function at progress 0.7.
    const expectedPaused = evaluateTimingFunction('ease', 0.7);
    assert.ok(approxEqual(overrideBg.opacity, expectedPaused, 1e-5), `pause entry elapsed 700ms -> ease(0.7) = ${expectedPaused}, got ${overrideBg.opacity}`);
  });
});

// ---------------------------------------------------------------------------
// No-animation path / inactive contract
// ---------------------------------------------------------------------------

test('M345 no-animation path: inactive sampler and active sampler without animated rows keep static paint', () => {
  const staticRules = [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { 'background-color': 'rgb(200, 100, 50)', opacity: '0.5' } },
  ];
  const animatedRules = [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { 'background-color': 'rgb(200, 100, 50)', opacity: '0.5', animation: 'fade 1s linear infinite' } },
  ];
  withAdapter(({ adapter, sampler }) => {
    // Active sampling with a keyframes lookup + clock but no animated rows:
    // animation meta stays null and the plan matches the static JS oracle.
    const staticScene = makeScene({ rules: staticRules });
    const staticClock = { animationTimeMs: 250, animationStartMs: 0 };
    const staticJs = buildRenderPlan(jsInput(staticScene));
    const staticHsa = sampleScene(staticScene, sampler, staticClock);
    assert.equal(staticHsa.active, true);
    assert.equal(staticHsa.animationMeta, null);
    assert.equal(staticHsa.transitionMeta, null);
    const staticOut = adapter.buildPlan({ ...jsInput(staticScene, staticClock), hostSampledAnimation: staticHsa });
    assertPlanParity(staticJs, staticOut, 'active sampler without animated rows');
    assert.equal(staticOut.stats.animationMetaPresent, 0);
    assert.equal(staticOut.plan[AIR_PLAN_ANIMATION_META], undefined);

    // No clock supplied: sampler returns the inactive contract and the core
    // strips word 116, matching the JS static path (no sampling inputs).
    const animatedScene = makeScene({ rules: animatedRules, keyframes: FADE_KEYFRAMES });
    const jsStatic = buildRenderPlan({
      root: animatedScene.root,
      styleOf: animatedScene.styleOf,
      layoutOf: animatedScene.layoutOf,
      viewport: VP,
      styleRecordV2Of: animatedScene.styleRecordV2Of,
      styleRecordV2SideTables: animatedScene.res.sideTablesV2,
    });
    const inactiveHsa = sampleScene(animatedScene, sampler, {});
    assert.equal(inactiveHsa.active, false);
    assert.equal(inactiveHsa.rowOf(animatedScene.card, null), null);
    assert.equal(inactiveHsa.sideTables, null);
    assert.equal(inactiveHsa.animationMeta, null);
    const inactiveOut = adapter.buildPlan({ ...jsInput(animatedScene, {}), hostSampledAnimation: inactiveHsa });
    assertPlanParity(jsStatic, inactiveOut, 'inactive sampler static strip');
    assert.equal(inactiveOut.stats.hostSampledRows, 0);

    // Manual active:false contract: rowOf must never be consulted, word 116
    // stripped, static paint identical to the JS static plan.
    const manualInactive = {
      active: false,
      rowOf: () => { throw new Error('rowOf must not be called when active is false'); },
    };
    const manualOut = adapter.buildPlan({ ...jsInput(animatedScene, {}), hostSampledAnimation: manualInactive });
    assertPlanParity(jsStatic, manualOut, 'manual inactive contract');
  });
});

// ---------------------------------------------------------------------------
// hostSampledAnimation contract gate negatives
// ---------------------------------------------------------------------------

test('M345 hostSampledAnimation contract: missing/invalid sampled rows and malformed contract fail closed', () => {
  const rules = [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { 'background-color': 'rgb(200, 100, 50)', opacity: '0.5', animation: 'fade 1s linear infinite' } },
  ];
  const scene = makeScene({ rules, keyframes: FADE_KEYFRAMES });
  const cardRow = scene.styleRecordV2Of(scene.card, null);
  const rootRow = scene.styleRecordV2Of(scene.root, null);
  assert.notEqual(cardRow[116], 0, 'resolver emits word 116 animations ref');
  assert.equal(rootRow[116], 0, 'static root row has no animations ref');
  const sampledCard = cardRow.slice();
  sampledCard[116] = 0;
  withAdapter(({ adapter, sampler }) => {
    const clock = { animationTimeMs: 250, animationStartMs: 0 };
    const input = jsInput(scene, clock);

    // (a) active true but rowOf returns null for a word 116 node -> typed fail-closed.
    expectCoreError(
      () => adapter.buildPlan({ ...input, hostSampledAnimation: { active: true, rowOf: () => null } }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_ANIMATION,
      (err) => err.nodeId === scene.card.nodeId && err.reason === 'no-host-sampled-row' && err.feature === 'animations',
    );

    // (b) sampled row still carrying word 116 -> typed fail-closed.
    expectCoreError(
      () => adapter.buildPlan({
        ...input,
        hostSampledAnimation: {
          active: true,
          rowOf: (node) => (node === scene.card ? { row: cardRow } : { row: rootRow }),
        },
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_ANIMATION,
      (err) => err.nodeId === scene.card.nodeId && err.reason === 'sampled-row-has-animations-ref',
    );

    // (c) malformed sampled row (not 128 words) -> typed fail-closed.
    expectCoreError(
      () => adapter.buildPlan({
        ...input,
        hostSampledAnimation: {
          active: true,
          rowOf: (node) => (node === scene.card ? { row: new Uint32Array(10) } : { row: rootRow }),
        },
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_ANIMATION,
      (err) => err.nodeId === scene.card.nodeId && err.reason === 'sampled-row-invalid',
    );

    // (d) null sampled row on a word 116 === 0 node stages the resolver row.
    const ok = adapter.buildPlan({
      ...input,
      hostSampledAnimation: {
        active: true,
        rowOf: (node) => (node === scene.card ? { row: sampledCard } : null),
      },
    });
    assert.equal(ok.stats.hostSampledRows, 1, 'only the animated node consumed a sampled row');
    assert.ok(ok.items.length >= 1);

    // (e) malformed contract fields -> INVALID_INPUT.
    expectCoreError(
      () => adapter.buildPlan({ ...input, hostSampledAnimation: { active: 'yes', rowOf: () => null } }),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      (err) => err.field === 'hostSampledAnimation.active',
    );
    expectCoreError(
      () => adapter.buildPlan({ ...input, hostSampledAnimation: { active: true } }),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      (err) => err.field === 'hostSampledAnimation.rowOf',
    );
    expectCoreError(
      () => adapter.buildPlan({ ...input, hostSampledAnimation: { active: false, rowOf: 42 } }),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      (err) => err.field === 'hostSampledAnimation.rowOf',
    );
    expectCoreError(
      () => adapter.buildPlan({
        ...input,
        hostSampledAnimation: { active: true, rowOf: () => null, animationMeta: { count: 1, runningCount: 0 } },
      }),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      (err) => err.field === 'hostSampledAnimation.animationMeta',
    );
    expectCoreError(
      () => adapter.buildPlan({
        ...input,
        hostSampledAnimation: { active: true, rowOf: () => null, transitionMeta: { count: -1 } },
      }),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      (err) => err.field === 'hostSampledAnimation.transitionMeta',
    );
    expectCoreError(
      () => adapter.buildPlan({ ...input, hostSampledAnimation: [] }),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      (err) => err.field === 'hostSampledAnimation',
    );
    expectCoreError(
      () => adapter.buildPlan({ ...input, hostSampledAnimation: { active: true, rowOf: () => null, stats: 5 } }),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      (err) => err.field === 'hostSampledAnimation.stats',
    );

    // (f) rowOf throwing propagates as a typed INVALID_INPUT with the node id.
    expectCoreError(
      () => adapter.buildPlan({
        ...input,
        hostSampledAnimation: {
          active: true,
          rowOf: (node) => {
            if (node === scene.card) throw new Error('sampler exploded');
            return null;
          },
        },
      }),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      (err) => err.nodeId === scene.card.nodeId && err.field === 'hostSampledAnimation.rowOf',
    );

    // (g) sampled rows with meta: symbols attached non-enumerable/frozen and
    // match the JS meta exactly.
    const hsa = sampleScene(scene, sampler, clock);
    const withMeta = adapter.buildPlan({ ...input, hostSampledAnimation: hsa });
    const jsPlan = buildRenderPlan(input);
    assert.deepEqual(withMeta.plan[AIR_PLAN_ANIMATION_META], jsPlan[AIR_PLAN_ANIMATION_META]);
    assert.equal(Object.prototype.propertyIsEnumerable.call(withMeta.plan, AIR_PLAN_ANIMATION_META), false);
    assert.equal(Object.isFrozen(withMeta.plan[AIR_PLAN_ANIMATION_META]), true);
    assert.deepEqual(withMeta.animationMeta, hsa.animationMeta);
    assert.equal(withMeta.plan[AIR_PLAN_TRANSITION_META], undefined);
  });
});

// ---------------------------------------------------------------------------
// Sampler module: typed errors, report, dispose
// ---------------------------------------------------------------------------

test('M345 host sampler: typed errors (clock mismatch / invalid visit / invalid row / disposed) and report', () => {
  const rules = [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { 'background-color': 'rgb(200, 100, 50)', opacity: '0.5', animation: 'fade 1s linear infinite' } },
  ];
  const scene = makeScene({ rules, keyframes: FADE_KEYFRAMES });
  const sampler = createHostAnimationSampler({ core: V3_CORE });
  try {
    const visits = collectVisits(scene);
    // Clock mismatch between animation and transition channels fails closed.
    expectSamplerError(
      () => sampler.sample({
        visits,
        tables: scene.res.sideTablesV2,
        keyframesOf: (name) => scene.resolver.getKeyframes(name),
        animationTimeMs: 250,
        animationStartMs: 0,
        transitionTimeMs: 300,
        transitionStartMs: 0,
      }),
      HOST_SAMPLER_ERROR.CLOCK_MISMATCH,
      (err) => err.animationTimeMs === 250 && err.transitionTimeMs === 300,
    );
    // Same clock/time on both channels is accepted.
    const both = sampler.sample({
      visits,
      tables: scene.res.sideTablesV2,
      keyframesOf: (name) => scene.resolver.getKeyframes(name),
      animationTimeMs: 250,
      animationStartMs: 0,
      transitionTimeMs: 250,
      transitionStartMs: 0,
    });
    assert.equal(both.active, true);
    assert.ok(both.animationMeta, 'animation meta present');
    assert.ok(both.transitionMeta, 'transition meta present');
    assert.equal(both.stats.flags, 15);

    // Invalid visit / row / input fail closed with typed sampler errors on an
    // active sampling frame (keyframes lookup + finite animation clock).
    const keyframesOf = (name) => scene.resolver.getKeyframes(name);
    expectSamplerError(
      () => sampler.sample({ visits: [{ node: scene.card }], tables: scene.res.sideTablesV2, keyframesOf, animationTimeMs: 0 }),
      HOST_SAMPLER_ERROR.INVALID_VISIT,
      (err) => err.visitIndex === 0,
    );
    expectSamplerError(
      () => sampler.sample({ visits: [{ node: scene.card, styleRecordV2: new Uint32Array(4) }], tables: scene.res.sideTablesV2, keyframesOf, animationTimeMs: 0 }),
      HOST_SAMPLER_ERROR.INVALID_ROW,
      (err) => err.visitIndex === 0,
    );
    expectSamplerError(
      () => sampler.sample(null),
      HOST_SAMPLER_ERROR.INVALID_INPUT,
    );
    expectSamplerError(
      () => sampler.sample({ visits: 'nope' }),
      HOST_SAMPLER_ERROR.INVALID_INPUT,
    );

    // Inactive frame (no clock): typed contract, session untouched.
    const inactive = sampler.sample({ visits, tables: scene.res.sideTablesV2 });
    assert.equal(inactive.active, false);
    assert.equal(inactive.stats.inactive, 1);

    const report = sampler.report();
    assert.equal(report.schema, 'host-animation-sampler/1');
    assert.equal(report.animV2Supported, true);
    assert.equal(report.disposed, false);
    assert.ok(report.stats.frames >= 2);
    assert.ok(report.stats.sampledRows >= visits.length);

    assert.equal(sampler.dispose(), true);
    assert.equal(sampler.disposed, true);
    expectSamplerError(() => sampler.sample({ visits, tables: scene.res.sideTablesV2, animationTimeMs: 0 }), HOST_SAMPLER_ERROR.DISPOSED);
    assert.equal(sampler.dispose(), false);
  } finally {
    if (!sampler.disposed) sampler.dispose();
  }
});
