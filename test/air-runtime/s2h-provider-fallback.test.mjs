// M366 S2h-6: provider / shorthand animation+transition row synthesis and
// ANC1 pause entries for paused / delay / fill + per-element creation origin.
//
// Covers:
//   - plain-style fixtures whose resolver rows carry no animations row
//     (word 116 === 0): `animation` / `transition` shorthand synthesis into a
//     UST1 animations side-table row;
//   - `animationStyleOf` / `transitionStyleOf` providers without v2 rows and
//     the JS-walker precedence (row word 116 > provider > style shorthand);
//   - paused / delay / fill parity and runtime `recordElapsedMs` mapped into
//     ANC1 pause entries (paused freeze, backwards/forwards fill, multi-record
//     recordIndex alignment, per-element creation origins);
//   - transition provider / shorthand synthesis with persistent kernel
//     registry parity against the JS transition oracle;
//   - `buildAnimationsRowEntries` unit encoding and malformed-input handling.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  AIR_PLAN_ANIMATION_META,
  AIR_PLAN_TRANSITION_META,
  buildRenderPlan,
  createTransitionRegistryOracle,
  sampleAnimatedStyle,
} from '../../src/air-runtime/render-plan.mjs';
import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';
import {
  HOST_SAMPLER_ERROR,
  HostAnimationSamplerError,
  createHostAnimationSampler,
} from '../../src/air-runtime/host-animation-sampler.mjs';
import {
  buildAnimationsRowEntries,
  createAnimKernelAdapter,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';

const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });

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

function close(actual, expected, eps = 1e-5, msg) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= eps,
    msg || `expected ${actual} ~= ${expected}`,
  );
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
const SLIDE_FRAMES = [
  { offset: 0, declarations: { transform: 'translateX(0px)' } },
  { offset: 1, declarations: { transform: 'translateX(100px)' } },
];
const FADE2_FRAMES = [
  { offset: 0, declarations: { opacity: '0.2' } },
  { offset: 1, declarations: { opacity: '0.6' } },
];
const KEYFRAMES = [
  { name: 'fade', frames: FADE_FRAMES },
  { name: 'slide', frames: SLIDE_FRAMES },
  { name: 'fade2', frames: FADE2_FRAMES },
];

const ROOT_BG = 'rgb(10, 20, 30)';
const CARD_BG = 'rgb(200, 100, 50)';
const ROOT_STYLE = Object.freeze({ bgColor: [10 / 255, 20 / 255, 30 / 255, 1], opacity: 1 });

function createNodes(count = 1) {
  const el = (nodeId, className) => ({
    nodeType: 1,
    nodeId,
    tagName: 'DIV',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className,
    attributes: {},
    style: {},
    flags: 0,
  });
  const root = el(1, 'root');
  const cards = [];
  for (let i = 0; i < count; i += 1) {
    const card = el(2 + i, `card${i + 1}`);
    card.parentNode = root;
    root.childNodes.push(card);
    cards.push(card);
  }
  return { root, cards };
}

function boxesFor(nodes) {
  const boxes = new Map([[nodes.root, { x: 0, y: 0, width: 400, height: 300 }]]);
  nodes.cards.forEach((card, i) => {
    boxes.set(card, { x: 10 + i * 110, y: 20, width: 100, height: 40 });
  });
  return boxes;
}

/**
 * Resolver-backed plain-style scene. `rules` normally declare only static
 * paint (no animation / transition), so every row's word 116 is 0; the plain
 * style objects carry the animation / transition shorthand or structured
 * fields and providers supply structured records. Pass `nodes` to reuse the
 * same node objects across frames (persistent transition registries).
 */
function makeScene(options = {}) {
  const { rules, styles, keyframes = KEYFRAMES } = options;
  const nodes = options.nodes || createNodes(options.cardCount || 1);
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  resolver.setKeyframes(keyframes);
  const res = resolver.resolveTree(nodes.root, { viewport: VP });
  const boxes = boxesFor(nodes);
  const styleOf = (node) => styles.get(node) || ROOT_STYLE;
  const layoutOf = (node) => boxes.get(node) || null;
  const styleRecordV2Of = (node, pseudo) => resolver.getStyleRecordV2(node, pseudo === undefined ? null : pseudo);
  const allNodes = [nodes.root, ...nodes.cards];
  const visits = allNodes.map((node) => ({
    node,
    styleRecordV2: styleRecordV2Of(node, null),
    tables: res.sideTablesV2,
    style: styleOf(node),
  }));
  return { nodes, root: nodes.root, cards: nodes.cards, resolver, res, styleOf, layoutOf, styleRecordV2Of, visits };
}

function sampleScene(scene, sampler, clock = {}, extra = {}) {
  return sampler.sample({
    visits: scene.visits,
    tables: scene.res.sideTablesV2,
    keyframesOf: (name) => scene.resolver.getKeyframes(name),
    viewport: { width: VP.width, height: VP.height },
    rootFontSize: 16,
    ...clock,
    ...extra,
  });
}

function planInput(scene, extra = {}) {
  return {
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    viewport: VP,
    styleRecordV2Of: scene.styleRecordV2Of,
    styleRecordV2SideTables: scene.res.sideTablesV2,
    ...extra,
  };
}

function bgItem(plan, nodeId) {
  return plan.items.find((item) => Math.round(item.nodeId) === nodeId && item.role === 'background');
}

function staticRules(extraCardDecls = {}) {
  return [
    { selector: '.root', declarations: { 'background-color': ROOT_BG } },
    { selector: '.card1', declarations: { 'background-color': CARD_BG, ...extraCardDecls } },
    { selector: '.card2', declarations: { 'background-color': CARD_BG, ...extraCardDecls } },
  ];
}

function cardStyle(extra = {}) {
  return { bgColor: [200 / 255, 100 / 255, 50 / 255, 1], opacity: 1, ...extra };
}

function rgbColor(css) {
  const parts = String(css).match(/[\d.]+/g) || [];
  return [Number(parts[0]) / 255, Number(parts[1]) / 255, Number(parts[2]) / 255, 1];
}

function stylesFor(sceneNodes, cardStyles) {
  const map = new Map();
  map.set(sceneNodes.root, ROOT_STYLE);
  sceneNodes.cards.forEach((card, i) => map.set(card, cardStyles[i]));
  return map;
}

// ---------------------------------------------------------------------------
// Plain-style shorthand synthesis without v2 rows
// ---------------------------------------------------------------------------

test('M366 plain-style shorthand: animation shorthand synthesizes an animations row without v2 rows', () => {
  withAdapter(({ adapter, sampler }) => {
    const nodes = createNodes(1);
    const card = nodes.cards[0];
    const scene = makeScene({
      nodes,
      rules: staticRules(),
      styles: stylesFor(nodes, [cardStyle({ animation: 'fade 1s linear infinite' })]),
    });
    assert.equal(scene.styleRecordV2Of(card, null)[116], 0, 'resolver row carries no animations ref');
    const keyframesOf = (name) => scene.resolver.getKeyframes(name);
    for (const t of [0, 250, 500, 750]) {
      const clock = { animationTimeMs: t, animationStartMs: 0 };
      const hsa = sampleScene(scene, sampler, clock);
      assert.equal(hsa.active, true);
      assert.equal(hsa.stats.synthesizedRows, 1);
      assert.equal(hsa.stats.flags, 13, 'animations + context + metadata flags');
      assert.deepEqual(hsa.animationMeta, { count: 1, runningCount: 1, timeMs: t });
      const out = adapter.buildPlan(planInput(scene, { ...clock, hostSampledAnimation: hsa }));
      const oracle = sampleAnimatedStyle({ style: scene.styleOf(card), keyframesOf, timeMs: t, startMs: 0 });
      const bg = bgItem(out, card.nodeId);
      close(bg.opacity, oracle.opacity, 1e-5, `t=${t}: kernel opacity ${bg.opacity} vs oracle ${oracle.opacity}`);
      assert.deepEqual(out.plan[AIR_PLAN_ANIMATION_META], { count: 1, runningCount: 1, timeMs: t });
    }
    // Transform shorthand through the same synthesis path.
    const slideNodes = createNodes(1);
    const slideCard = slideNodes.cards[0];
    const slideScene = makeScene({
      nodes: slideNodes,
      rules: staticRules(),
      styles: stylesFor(slideNodes, [cardStyle({ animation: 'slide 1s linear infinite' })]),
    });
    const slideClock = { animationTimeMs: 500, animationStartMs: 0 };
    const slideHsa = sampleScene(slideScene, sampler, slideClock);
    assert.equal(slideHsa.stats.synthesizedRows, 1);
    const slideOut = adapter.buildPlan(planInput(slideScene, { ...slideClock, hostSampledAnimation: slideHsa }));
    const slideOracle = sampleAnimatedStyle({ style: slideScene.styleOf(slideCard), keyframesOf: (n) => slideScene.resolver.getKeyframes(n), timeMs: 500 });
    const slideBg = bgItem(slideOut, slideCard.nodeId);
    close(slideBg.matrix[4], slideOracle.transform[4], 1e-5, 'animated translateX lands in the sampled row');
    close(slideBg.matrix[4], 50, 1e-4);
  });
});

// ---------------------------------------------------------------------------
// Provider precedence: row > provider > shorthand
// ---------------------------------------------------------------------------

test('M366 precedence: animationStyleOf provider wins over shorthand, row wins over provider', () => {
  withAdapter(({ adapter, sampler }) => {
    const fade2Records = [{
      name: 'fade2', duration: 1, delay: 0, timingFunction: 'linear',
      iterationCount: 'infinite', direction: 'normal', fillMode: 'none', playState: 'running',
    }];
    const provider = (node) => (node && node.className === 'card1' ? { animations: fade2Records } : null);

    // (a) row word 116 === 0: provider fade2 (0.2 -> 0.6) wins over shorthand fade (0 -> 1).
    const nodesA = createNodes(1);
    const cardA = nodesA.cards[0];
    const sceneA = makeScene({
      nodes: nodesA,
      rules: staticRules(),
      styles: stylesFor(nodesA, [cardStyle({ animation: 'fade 1s linear infinite' })]),
    });
    assert.equal(sceneA.styleRecordV2Of(cardA, null)[116], 0);
    const clock = { animationTimeMs: 500, animationStartMs: 0 };
    const hsaA = sampleScene(sceneA, sampler, clock, { animationStyleOf: provider });
    assert.equal(hsaA.stats.synthesizedRows, 1);
    assert.deepEqual(hsaA.animationMeta, { count: 1, runningCount: 1, timeMs: 500 });
    const outA = adapter.buildPlan(planInput(sceneA, { ...clock, hostSampledAnimation: hsaA }));
    const oracleA = sampleAnimatedStyle({
      style: { animations: fade2Records },
      keyframesOf: (n) => sceneA.resolver.getKeyframes(n),
      timeMs: 500,
    });
    close(bgItem(outA, cardA.nodeId).opacity, oracleA.opacity, 1e-5);
    close(bgItem(outA, cardA.nodeId).opacity, 0.4, 1e-4, 'provider fade2 at 50% = 0.4 (not shorthand fade 0.5)');

    // (b) row carries fade: row wins over the provider and the style shorthand.
    const nodesB = createNodes(1);
    const cardB = nodesB.cards[0];
    const sceneB = makeScene({
      nodes: nodesB,
      rules: staticRules({ animation: 'fade 1s linear infinite' }),
      styles: stylesFor(nodesB, [cardStyle({ animation: 'fade2 1s linear infinite' })]),
    });
    assert.notEqual(sceneB.styleRecordV2Of(cardB, null)[116], 0, 'resolver row carries an animations ref');
    const hsaB = sampleScene(sceneB, sampler, clock, { animationStyleOf: provider });
    assert.equal(hsaB.stats.synthesizedRows, 0, 'row-supplied records need no synthesis');
    assert.deepEqual(hsaB.animationMeta, { count: 1, runningCount: 1, timeMs: 500 });
    const outB = adapter.buildPlan(planInput(sceneB, { ...clock, hostSampledAnimation: hsaB }));
    close(bgItem(outB, cardB.nodeId).opacity, 0.5, 1e-4, 'row fade at 50% = 0.5 (row wins over provider fade2 0.4)');

    // (c) provider-only fixture without shorthand still synthesizes.
    const nodesC = createNodes(1);
    const cardC = nodesC.cards[0];
    const sceneC = makeScene({
      nodes: nodesC,
      rules: staticRules(),
      styles: stylesFor(nodesC, [cardStyle()]),
    });
    const hsaC = sampleScene(sceneC, sampler, clock, { animationStyleOf: provider });
    assert.equal(hsaC.stats.synthesizedRows, 1);
    const outC = adapter.buildPlan(planInput(sceneC, { ...clock, hostSampledAnimation: hsaC }));
    close(bgItem(outC, cardC.nodeId).opacity, 0.4, 1e-4, 'provider-only fixture animates');
    assert.deepEqual(hsaC.animationMeta, { count: 1, runningCount: 1, timeMs: 500 });

    // (d) throwing provider is swallowed; shorthand still samples.
    const nodesD = createNodes(1);
    const cardD = nodesD.cards[0];
    const sceneD = makeScene({
      nodes: nodesD,
      rules: staticRules(),
      styles: stylesFor(nodesD, [cardStyle({ animation: 'fade 1s linear infinite' })]),
    });
    const hsaD = sampleScene(sceneD, sampler, clock, {
      animationStyleOf: () => { throw new Error('provider boom'); },
    });
    assert.equal(hsaD.stats.synthesizedRows, 1);
    const outD = adapter.buildPlan(planInput(sceneD, { ...clock, hostSampledAnimation: hsaD }));
    close(bgItem(outD, cardD.nodeId).opacity, 0.5, 1e-4, 'throwing provider falls back to shorthand');
  });
});

// ---------------------------------------------------------------------------
// Paused / delay / fill + ANC1 pause entries
// ---------------------------------------------------------------------------

test('M366 paused/delay/fill: kernel parity with the JS oracle and pause entries', () => {
  withAdapter(({ adapter, sampler }) => {
    const nodes = createNodes(1);
    const card = nodes.cards[0];
    const keyframesOf = (name) => KEYFRAMES.find((block) => block.name === name)?.frames || null;

    // (a) paused + delay + fill both: elapsed 0 -> backwards fill -> first keyframe.
    const pausedBoth = cardStyle({ animation: 'fade 1s linear 0.5s both', animationPlayState: 'paused' });
    const scenePaused = makeScene({ nodes, rules: staticRules(), styles: stylesFor(nodes, [pausedBoth]) });
    const pausedClock = { animationTimeMs: 250, animationStartMs: 0 };
    const hsaPaused = sampleScene(scenePaused, sampler, pausedClock);
    assert.deepEqual(hsaPaused.animationMeta, { count: 1, runningCount: 0, timeMs: 250 });
    const outPaused = adapter.buildPlan(planInput(scenePaused, { ...pausedClock, hostSampledAnimation: hsaPaused }));
    const oraclePaused = sampleAnimatedStyle({ style: pausedBoth, keyframesOf, timeMs: 250 });
    close(bgItem(outPaused, card.nodeId).opacity, oraclePaused.opacity, 1e-5);
    close(bgItem(outPaused, card.nodeId).opacity, 0, 1e-5, 'paused + delay + fill both holds the first keyframe');

    // (b) paused + delay + fill none: no override, static opacity paints.
    const pausedNone = cardStyle({ opacity: 0.5, animation: 'fade 1s linear 0.5s none', animationPlayState: 'paused' });
    const sceneNone = makeScene({
      nodes,
      rules: staticRules({ opacity: '0.5' }),
      styles: stylesFor(nodes, [pausedNone]),
    });
    const hsaNone = sampleScene(sceneNone, sampler, pausedClock);
    const outNone = adapter.buildPlan(planInput(sceneNone, { ...pausedClock, hostSampledAnimation: hsaNone }));
    assert.equal(sampleAnimatedStyle({ style: pausedNone, keyframesOf, timeMs: 250 }), null, 'oracle yields no override');
    close(bgItem(outNone, card.nodeId).opacity, 0.5, 1e-5, 'fill none before delay keeps static opacity');
    assert.deepEqual(hsaNone.animationMeta, { count: 1, runningCount: 0, timeMs: 250 });

    // (c) running delay + fill both: backwards during delay, active, forwards after.
    const runningBoth = cardStyle({ animation: 'fade 1s linear 0.5s both' });
    const sceneRun = makeScene({ nodes, rules: staticRules(), styles: stylesFor(nodes, [runningBoth]) });
    for (const [t, expected, running] of [[250, 0, 1], [750, 0.25, 1], [1750, 1, 0]]) {
      const clock = { animationTimeMs: t, animationStartMs: 0 };
      const hsa = sampleScene(sceneRun, sampler, clock);
      assert.deepEqual(hsa.animationMeta, { count: 1, runningCount: running, timeMs: t });
      const out = adapter.buildPlan(planInput(sceneRun, { ...clock, hostSampledAnimation: hsa }));
      const oracle = sampleAnimatedStyle({ style: runningBoth, keyframesOf, timeMs: t });
      close(bgItem(out, card.nodeId).opacity, oracle.opacity, 1e-5, `t=${t} delay/fill parity`);
      close(bgItem(out, card.nodeId).opacity, expected, 1e-4, `t=${t} expected ${expected}`);
    }

    // (d) runtime recordElapsedMs maps into an ANC1 pause entry: paused record
    // frozen at 700ms (local 200ms past the 0.5s delay) -> linear 0.2.
    const pauseEntryOf = (node) => (node === card ? { recordElapsedMs: [700] } : null);
    const clockPause = { animationTimeMs: 250, animationStartMs: 0, animationPauseEntryOf: pauseEntryOf };
    const hsaPause = sampleScene(scenePaused, sampler, clockPause);
    assert.deepEqual(hsaPause.animationMeta, { count: 1, runningCount: 0, timeMs: 250 });
    const outPause = adapter.buildPlan(planInput(scenePaused, { ...clockPause, hostSampledAnimation: hsaPause }));
    const oraclePause = sampleAnimatedStyle({ style: pausedBoth, keyframesOf, timeMs: 250, recordElapsedMs: [700] });
    close(bgItem(outPause, card.nodeId).opacity, oraclePause.opacity, 1e-5);
    close(bgItem(outPause, card.nodeId).opacity, 0.2, 1e-4, 'pause entry elapsed 700ms -> local 200ms -> 0.2');
  });
});

test('M366 creation origin: per-element recordElapsedMs and multi-record pause entries', () => {
  withAdapter(({ adapter, sampler }) => {
    const nodes = createNodes(2);
    const [cardA, cardB] = nodes.cards;
    const keyframesOf = (name) => KEYFRAMES.find((block) => block.name === name)?.frames || null;
    const style = cardStyle({ animation: 'fade 1s linear both' });
    const scene = makeScene({
      nodes,
      rules: staticRules(),
      styles: stylesFor(nodes, [style, style]),
    });
    const seen = new Map();
    const pauseEntryOf = (node) => {
      if (node === cardA) return { recordElapsedMs: [100] };
      if (node === cardB) return { recordElapsedMs: [600] };
      return null;
    };
    const clock = { animationTimeMs: 1000, animationStartMs: 0, animationPauseEntryOf: pauseEntryOf };
    const hsa = sampleScene(scene, sampler, clock);
    assert.deepEqual(hsa.animationMeta, { count: 2, runningCount: 2, timeMs: 1000 });
    const out = adapter.buildPlan(planInput(scene, { ...clock, hostSampledAnimation: hsa }));
    const oracleA = sampleAnimatedStyle({ style, keyframesOf, timeMs: 1000, recordElapsedMs: [100] });
    const oracleB = sampleAnimatedStyle({ style, keyframesOf, timeMs: 1000, recordElapsedMs: [600] });
    close(bgItem(out, cardA.nodeId).opacity, oracleA.opacity, 1e-5);
    close(bgItem(out, cardA.nodeId).opacity, 0.1, 1e-4, 'cardA created 100ms ago');
    close(bgItem(out, cardB.nodeId).opacity, oracleB.opacity, 1e-5);
    close(bgItem(out, cardB.nodeId).opacity, 0.6, 1e-4, 'cardB created 600ms ago');

    // Effective style handed to the pause callback carries the resolved
    // structured records when the provider/row supplied them (matching the
    // JS walker's call shape).
    const effectiveSeen = [];
    const provider = (node) => (node === cardA || node === cardB
      ? {
        animations: [{
          name: 'fade', duration: 1, delay: 0, timingFunction: 'linear',
          iterationCount: 1, direction: 'normal', fillMode: 'both', playState: 'running',
        }],
      }
      : null);
    const probeClock = {
      animationTimeMs: 1000,
      animationStartMs: 0,
      animationStyleOf: provider,
      animationPauseEntryOf: (node, pseudo, effectiveStyle) => {
        effectiveSeen.push({ node, pseudo, records: effectiveStyle && effectiveStyle.animations });
        return node === cardA ? { recordElapsedMs: [100] } : { recordElapsedMs: [600] };
      },
    };
    sampleScene(scene, sampler, probeClock);
    const cardCalls = effectiveSeen.filter((entry) => entry.node !== nodes.root);
    assert.equal(cardCalls.length, 2, 'pause callback called for each animated card');
    for (const entry of cardCalls) {
      assert.ok(Array.isArray(entry.records) && entry.records.length === 1, 'effectiveStyle.animations carries resolved records');
    }

    // Multi-record recordIndex alignment: [200, 800] drives fade (opacity 0.2)
    // and slide (translateX 80px) independently.
    const multiStyle = cardStyle({ animation: 'fade 1s linear both, slide 1s linear both' });
    const nodesMulti = createNodes(1);
    const multiCard = nodesMulti.cards[0];
    const multiScene = makeScene({
      nodes: nodesMulti,
      rules: staticRules(),
      styles: stylesFor(nodesMulti, [multiStyle]),
    });
    const multiClock = {
      animationTimeMs: 1000,
      animationStartMs: 0,
      animationPauseEntryOf: (node) => (node === multiCard ? { recordElapsedMs: [200, 800] } : null),
    };
    const multiHsa = sampleScene(multiScene, sampler, multiClock);
    const multiOut = adapter.buildPlan(planInput(multiScene, { ...multiClock, hostSampledAnimation: multiHsa }));
    const multiOracle = sampleAnimatedStyle({
      style: multiStyle,
      keyframesOf: (name) => multiScene.resolver.getKeyframes(name),
      timeMs: 1000,
      recordElapsedMs: [200, 800],
    });
    const multiBg = bgItem(multiOut, multiCard.nodeId);
    close(multiBg.opacity, multiOracle.opacity, 1e-5);
    close(multiBg.opacity, 0.2, 1e-4, 'record 0 fade elapsed 200ms -> opacity 0.2');
    close(multiBg.matrix[4], multiOracle.transform[4], 1e-5);
    close(multiBg.matrix[4], 80, 1e-3, 'record 1 slide elapsed 800ms -> translateX 80px');
  });
});

// ---------------------------------------------------------------------------
// Transition provider / shorthand synthesis
// ---------------------------------------------------------------------------

function transitionFrame(options) {
  const { nodes, bgCss, cardStyleExtra, rulesExtra = {}, clock, provider, plainShorthandOracle = false } = options;
  const scene = makeScene({
    nodes,
    rules: [
      { selector: '.root', declarations: { 'background-color': ROOT_BG } },
      { selector: '.card1', declarations: { 'background-color': bgCss, ...rulesExtra } },
      { selector: '.card2', declarations: { 'background-color': bgCss, ...rulesExtra } },
    ],
    styles: stylesFor(nodes, [cardStyle({ bgColor: rgbColor(bgCss), ...cardStyleExtra })]),
  });
  return { scene, clock, provider, plainShorthandOracle };
}

function runTransitionFrames(frames, adapter, sampler) {
  const oracle = createTransitionRegistryOracle();
  const results = [];
  for (const frame of frames) {
    const { scene, clock, provider } = frame;
    const hsa = sampleScene(scene, sampler, clock, provider ? { transitionStyleOf: provider } : {});
    const out = adapter.buildPlan(planInput(scene, {
      ...clock,
      ...(provider ? { transitionStyleOf: provider } : {}),
      hostSampledAnimation: hsa,
    }));
    const jsPlan = buildRenderPlan(planInput(scene, {
      ...clock,
      styleOf: frame.jsStyleOf || scene.styleOf,
      ...(frame.plainShorthandOracle ? { styleRecordV2Of: () => null } : {}),
      transitionRegistry: oracle,
      ...(provider ? { transitionStyleOf: provider } : {}),
    }));
    results.push({ scene, clock, hsa, out, jsPlan });
  }
  return results;
}

test('M366 transition synthesis: provider and shorthand parity with the JS transition oracle', () => {
  withAdapter(({ adapter, sampler }) => {
    const provider = (node) => (node && node.className === 'card1'
      ? { transitions: [{ property: 'background-color', duration: 1, delay: 0, timingFunction: 'linear' }] }
      : null);
    // (a) transitionStyleOf provider on a plain style without v2 rows.
    const nodes = createNodes(1);
    const frames = [
      { bg: 'rgb(200, 0, 0)', t: 0 },
      { bg: 'rgb(0, 0, 200)', t: 500 },
      { bg: 'rgb(0, 0, 200)', t: 1000 },
      { bg: 'rgb(0, 0, 200)', t: 1900 },
    ].map(({ bg, t }) => transitionFrame({
      nodes,
      bgCss: bg,
      cardStyleExtra: {},
      clock: { transitionTimeMs: t, transitionStartMs: 0 },
      provider,
    }));
    const results = runTransitionFrames(frames, adapter, sampler);
    const card = nodes.cards[0];
    assert.equal(results[0].scene.styleRecordV2Of(card, null)[116], 0, 'no row transitions on plain-style fixture');
    for (const [i, r] of results.entries()) {
      assert.equal(r.hsa.stats.synthesizedRows, 1, `frame ${i} synthesized transitions row`);
      assert.equal(r.hsa.stats.flags, 14, 'transitions + context + metadata flags');
      const kernelBg = bgItem(r.out, card.nodeId);
      const jsBg = bgItem(r.jsPlan, card.nodeId);
      for (let c = 0; c < 4; c += 1) close(kernelBg.color[c], jsBg.color[c], 1e-5, `frame ${i} color[${c}]`);
      assert.deepEqual(r.out.plan[AIR_PLAN_TRANSITION_META], r.jsPlan[AIR_PLAN_TRANSITION_META], `frame ${i} transition meta`);
      assert.deepEqual(r.hsa.transitionMeta, r.jsPlan[AIR_PLAN_TRANSITION_META]);
    }
    assert.equal(results[0].out.plan[AIR_PLAN_TRANSITION_META].startedCount, 0);
    assert.equal(results[1].out.plan[AIR_PLAN_TRANSITION_META].startedCount, 1);
    assert.equal(results[2].out.plan[AIR_PLAN_TRANSITION_META].runningCount, 1);
    close(bgItem(results[2].out, card.nodeId).color[0], 200 / 255 / 2, 1e-4, 'half-way red -> blue');
    assert.equal(results[3].out.plan[AIR_PLAN_TRANSITION_META].settledCount, 1);
    assert.equal(results[3].out.plan[AIR_PLAN_TRANSITION_META].runningCount, 0);

    // (b) style.transition shorthand without a provider. Fresh sampler: the
    // kernel transition registry is keyed by (nodeId, pseudo) and case (a)
    // left node 2 settled on its last frame.
    const samplerS = createHostAnimationSampler({ core: V3_CORE });
    try {
      const nodesS = createNodes(1);
      const framesS = [
        { bg: 'rgb(200, 0, 0)', t: 0 },
        { bg: 'rgb(0, 0, 200)', t: 500 },
        { bg: 'rgb(0, 0, 200)', t: 1000 },
      ].map(({ bg, t }) => transitionFrame({
        nodes: nodesS,
        bgCss: bg,
        cardStyleExtra: { transition: 'background-color 1s linear' },
        plainShorthandOracle: true,
        clock: { transitionTimeMs: t, transitionStartMs: 0 },
      }));
      const resultsS = runTransitionFrames(framesS, adapter, samplerS);
      const cardS = nodesS.cards[0];
      for (const [i, r] of resultsS.entries()) {
        assert.equal(r.hsa.stats.synthesizedRows, 1, `shorthand frame ${i} synthesized`);
        const kernelBg = bgItem(r.out, cardS.nodeId);
        const jsBg = bgItem(r.jsPlan, cardS.nodeId);
        for (let c = 0; c < 4; c += 1) close(kernelBg.color[c], jsBg.color[c], 1e-5, `shorthand frame ${i} color[${c}]`);
        assert.deepEqual(r.out.plan[AIR_PLAN_TRANSITION_META], r.jsPlan[AIR_PLAN_TRANSITION_META]);
      }
      close(bgItem(resultsS[2].out, cardS.nodeId).color[0], 200 / 255 / 2, 1e-4);
      close(bgItem(resultsS[2].out, cardS.nodeId).color[2], 200 / 255 / 2, 1e-4);
    } finally {
      samplerS.dispose();
    }
  });
});

test('M366 transition precedence: row transitions > provider > shorthand', () => {
  withAdapter(({ adapter, sampler }) => {
    const slowProvider = (node) => (node && node.className === 'card1'
      ? { transitions: [{ property: 'background-color', duration: 5, delay: 0, timingFunction: 'linear' }] }
      : null);

    // (a) provider (5s) wins over shorthand (1s): at t=1000 after a change at
    // t=500 the track is 10% along, not 50%.
    const nodesA = createNodes(1);
    const framesA = [
      { bg: 'rgb(200, 0, 0)', t: 0 },
      { bg: 'rgb(0, 0, 200)', t: 500 },
      { bg: 'rgb(0, 0, 200)', t: 1000 },
    ].map(({ bg, t }) => transitionFrame({
      nodes: nodesA,
      bgCss: bg,
      cardStyleExtra: { transition: 'background-color 1s linear' },
      clock: { transitionTimeMs: t, transitionStartMs: 0 },
      provider: slowProvider,
    }));
    const resultsA = runTransitionFrames(framesA, adapter, sampler);
    const cardA = nodesA.cards[0];
    const midA = resultsA[2];
    const kernelBgA = bgItem(midA.out, cardA.nodeId);
    const jsBgA = bgItem(midA.jsPlan, cardA.nodeId);
    for (let c = 0; c < 4; c += 1) close(kernelBgA.color[c], jsBgA.color[c], 1e-5, `provider-wins color[${c}]`);
    close(kernelBgA.color[0], 200 / 255 * 0.9, 1e-3, 'provider 5s: 10% along (not shorthand 50%)');
    assert.deepEqual(midA.out.plan[AIR_PLAN_TRANSITION_META], midA.jsPlan[AIR_PLAN_TRANSITION_META]);

    // (b) row transitions (1s) win over provider (5s) and shorthand (5s).
    // Fresh sampler: case (a) left node 2 settled in the kernel registry.
    const samplerB = createHostAnimationSampler({ core: V3_CORE });
    try {
      const nodesB = createNodes(1);
      const framesB = [
        { bg: 'rgb(200, 0, 0)', t: 0 },
        { bg: 'rgb(0, 0, 200)', t: 500 },
        { bg: 'rgb(0, 0, 200)', t: 1000 },
      ].map(({ bg, t }) => {
        const frame = transitionFrame({
          nodes: nodesB,
          bgCss: bg,
          rulesExtra: { transition: 'background-color 1s linear' },
          cardStyleExtra: { transition: 'background-color 1s linear' },
          clock: { transitionTimeMs: t, transitionStartMs: 0 },
          provider: slowProvider,
        });
        // The JS walker only sees row transitions through the v2 meta that
        // normalizeStyle attaches to a StyleRecord raw style; give the JS
        // oracle the resolver's StyleRecord so it resolves the same row
        // precedence as the kernel.
        frame.jsStyleOf = (node) => frame.scene.res.styles.get(node) || frame.scene.styleOf(node);
        return frame;
      });
      const resultsB = runTransitionFrames(framesB, adapter, samplerB);
      const cardB = nodesB.cards[0];
      assert.notEqual(resultsB[0].scene.styleRecordV2Of(cardB, null)[116], 0, 'resolver row carries transitions');
      const midB = resultsB[2];
      const kernelBgB = bgItem(midB.out, cardB.nodeId);
      const jsBgB = bgItem(midB.jsPlan, cardB.nodeId);
      for (let c = 0; c < 4; c += 1) close(kernelBgB.color[c], jsBgB.color[c], 1e-5, `row-wins color[${c}]`);
      close(kernelBgB.color[0], 200 / 255 / 2, 1e-4, 'row 1s: 50% along (not provider 5s)');
      assert.deepEqual(midB.out.plan[AIR_PLAN_TRANSITION_META], midB.jsPlan[AIR_PLAN_TRANSITION_META]);
    } finally {
      samplerB.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// Combined row animation + synthesized transition row
// ---------------------------------------------------------------------------

test('M366 combined: row animation is re-encoded alongside synthesized transitions', () => {
  withAdapter(({ adapter, sampler }) => {
    const nodes = createNodes(1);
    const card = nodes.cards[0];
    const provider = (node) => (node === card
      ? { transitions: [{ property: 'background-color', duration: 1, delay: 0, timingFunction: 'linear' }] }
      : null);
    const buildFrame = (bg, t) => {
      const scene = makeScene({
        nodes,
        rules: [
          { selector: '.root', declarations: { 'background-color': ROOT_BG } },
          { selector: '.card1', declarations: { 'background-color': bg, animation: 'fade 2s linear infinite' } },
        ],
        styles: stylesFor(nodes, [cardStyle({ bgColor: rgbColor(bg), animation: 'fade 2s linear infinite' })]),
      });
      return { scene, clock: { animationTimeMs: t, animationStartMs: 0, transitionTimeMs: t, transitionStartMs: 0 } };
    };
    const oracle = createTransitionRegistryOracle();
    const frames = [buildFrame('rgb(200, 0, 0)', 0), buildFrame('rgb(0, 0, 200)', 500), buildFrame('rgb(0, 0, 200)', 1000)];
    let sawSynthesis = false;
    for (const [i, frame] of frames.entries()) {
      const hsa = sampleScene(frame.scene, sampler, frame.clock, { transitionStyleOf: provider });
      const out = adapter.buildPlan(planInput(frame.scene, {
        ...frame.clock,
        transitionStyleOf: provider,
        hostSampledAnimation: hsa,
      }));
      const jsPlan = buildRenderPlan(planInput(frame.scene, {
        ...frame.clock,
        keyframesOf: (name) => frame.scene.resolver.getKeyframes(name),
        animKernel: animAdapter(),
        transitionRegistry: oracle,
        transitionStyleOf: provider,
      }));
      if (hsa.stats.synthesizedRows === 1) sawSynthesis = true;
      const kernelBg = bgItem(out, card.nodeId);
      const jsBg = bgItem(jsPlan, card.nodeId);
      // Animation opacity (row records, 2s linear infinite) at 0/500/1000.
      close(kernelBg.opacity, jsBg.opacity, 1e-5, `frame ${i} animated opacity`);
      close(kernelBg.opacity, i === 0 ? 0 : (i === 1 ? 0.25 : 0.5), 1e-4, `frame ${i} opacity value`);
      // Transition color parity with the JS oracle registry.
      for (let c = 0; c < 4; c += 1) close(kernelBg.color[c], jsBg.color[c], 1e-5, `frame ${i} color[${c}]`);
      assert.deepEqual(out.plan[AIR_PLAN_ANIMATION_META], jsPlan[AIR_PLAN_ANIMATION_META], `frame ${i} animation meta`);
      assert.deepEqual(out.plan[AIR_PLAN_TRANSITION_META], jsPlan[AIR_PLAN_TRANSITION_META], `frame ${i} transition meta`);
    }
    assert.equal(sawSynthesis, true, 'combined row with animation + synthesized transition entries');
  });
});

// ---------------------------------------------------------------------------
// buildAnimationsRowEntries unit encoding
// ---------------------------------------------------------------------------

test('M366 buildAnimationsRowEntries: entry encoding, defaults and malformed input', () => {
  const strings = [];
  const ids = new Map();
  const intern = (text) => {
    if (!ids.has(text)) {
      strings.push(text);
      ids.set(text, strings.length);
    }
    return ids.get(text);
  };

  const row = buildAnimationsRowEntries({
    animations: [
      {
        name: 'fade', duration: 1.5, delay: 0.25, timingFunction: 'linear',
        iterationCount: 'infinite', direction: 'alternate-reverse', fillMode: 'both', playState: 'paused',
      },
      { name: null, duration: 2, delay: 0, timingFunction: 'cubic-bezier(0.1, 0.2, 0.3, 0.4)' },
      { name: 'steps', duration: 0.5, timingFunction: 'steps(4, jump-start)', iterationCount: 3 },
      { name: 'bad', duration: -1 },
      null,
    ],
    transitions: [
      { property: 'Background-Color', duration: 1, delay: 0.1, timingFunction: 'ease-in' },
      { property: 'none', duration: 1 },
      { property: 'opacity', duration: 0.5, timingFunction: 'steps(2, end)' },
    ],
  }, intern);
  assert.ok(row && Array.isArray(row.entries));
  assert.equal(row.entries.length, 5, 'two animations + unnamed + steps + two transitions; malformed skipped');
  const [a0, a1, a2, t0, t1] = row.entries;

  assert.equal(a0.entryKind, 1);
  assert.equal(a0.keyframesRef, 1);
  assert.equal(strings[0], 'fade');
  close(a0.duration, 1.5, 1e-6);
  close(a0.delay, 0.25, 1e-6);
  assert.equal(a0.easingKind, 1);
  assert.equal(a0.easingKeyword, 1, 'linear keyword');
  assert.equal(a0.iterationKind, 2, 'infinite');
  assert.equal(a0.iterationCount, 0);
  assert.equal(a0.direction, 4, 'alternate-reverse');
  assert.equal(a0.fillMode, 4, 'both');
  assert.equal(a0.playState, 2, 'paused');
  assert.equal(a0.propertyId, 0);

  assert.equal(a1.keyframesRef, 0, 'unnamed animation -> keyframesRef 0');
  assert.equal(a1.easingKind, 2, 'cubic-bezier');
  close(a1.bezierX1, 0.1, 1e-6);
  assert.equal(a1.direction, 1, 'default normal');
  assert.equal(a1.fillMode, 1, 'default none');
  assert.equal(a1.playState, 1, 'default running');
  assert.equal(a1.iterationKind, 1);
  assert.equal(a1.iterationCount, 1, 'default iteration count 1');

  assert.equal(a2.easingKind, 3, 'steps');
  assert.equal(a2.stepsCount, 4);
  assert.equal(a2.stepsPosition, 1, 'jump-start');
  assert.equal(a2.iterationCount, 3);

  assert.equal(t0.entryKind, 2);
  assert.equal(t0.keyframesRef, 0);
  assert.equal(strings[t0.propertyId - 1], 'background-color', 'transition property interned lowercased');
  assert.equal(t0.iterationKind, 0);
  assert.equal(t0.direction, 0);
  assert.equal(t0.fillMode, 0);
  assert.equal(t0.playState, 0);
  assert.equal(t0.easingKind, 1);
  assert.equal(t0.easingKeyword, 3, 'ease-in');
  assert.equal(t1.stepsCount, 2);
  assert.equal(t1.stepsPosition, 6, 'end');

  assert.equal(buildAnimationsRowEntries({ animations: [{ name: 'x', duration: -1 }] }, intern), null);
  assert.equal(buildAnimationsRowEntries({ transitions: [{ property: 'none', duration: 1 }] }, intern), null);
  assert.equal(buildAnimationsRowEntries(null, intern), null);
  assert.throws(
    () => buildAnimationsRowEntries({ animations: [] }, null),
    (err) => err instanceof HostAnimationSamplerError || err.code === 'ANIM_KERNEL_ADAPTER_INVALID_INPUT',
  );
});

test('M366 host sampler: malformed provider output and missing animation inputs stay static', () => {
  withAdapter(({ adapter, sampler }) => {
    const nodes = createNodes(1);
    const card = nodes.cards[0];
    const scene = makeScene({ nodes, rules: staticRules(), styles: stylesFor(nodes, [cardStyle()]) });
    const clock = { animationTimeMs: 500, animationStartMs: 0 };
    // Provider returning a non-object yields no animation input at all.
    const nonObject = sampleScene(scene, sampler, clock, { animationStyleOf: () => 42 });
    assert.equal(nonObject.stats.synthesizedRows, 0);
    assert.equal(nonObject.animationMeta, null);
    const nonObjectOut = adapter.buildPlan(planInput(scene, { ...clock, hostSampledAnimation: nonObject }));
    close(bgItem(nonObjectOut, card.nodeId).opacity, 1, 1e-6, 'static paint unchanged');
    assert.equal(nonObjectOut.plan[AIR_PLAN_ANIMATION_META], undefined);

    // Structured provider objects with no valid records still mirror the JS
    // walker's animation-block count (hasShorthand || structured) while
    // painting static values (an unnamed record produces no override).
    for (const provider of [
      (node) => (node === card ? {} : null),
      (node) => (node === card ? { animations: [], transitions: [] } : null),
    ]) {
      const hsa = sampleScene(scene, sampler, clock, { animationStyleOf: provider });
      assert.equal(hsa.active, true);
      assert.deepEqual(hsa.animationMeta, { count: 1, runningCount: 0, timeMs: 500 });
      const out = adapter.buildPlan(planInput(scene, { ...clock, hostSampledAnimation: hsa }));
      close(bgItem(out, card.nodeId).opacity, 1, 1e-6, 'static paint unchanged');
    }

    // `transitions: false` disables transition synthesis even with a provider.
    const hsaNoTransitions = sampleScene(scene, sampler, clock, {
      transitionStyleOf: () => ({ transitions: [{ property: 'background-color', duration: 1 }] }),
      transitions: false,
    });
    assert.equal(hsaNoTransitions.stats.synthesizedRows, 0);
    assert.equal(hsaNoTransitions.transitionMeta, null);

    // Sanity: the sampler still raises typed errors for invalid inputs.
    assert.throws(
      () => sampler.sample(null),
      (err) => err instanceof HostAnimationSamplerError && err.code === HOST_SAMPLER_ERROR.INVALID_INPUT,
    );
  });
});
