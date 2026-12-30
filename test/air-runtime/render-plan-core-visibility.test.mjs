// M399 AD-vis: render-plan core adapter visibility parity (M346 KG-vis).
//
// Covers:
//   - hidden subtree pre-scan: visibility hidden/collapse elements skip
//     paint-only pre-scan/staging (boxExtras filter / outline /
//     background-clip:text layers / legacy mix-blend-mode / formControl) and
//     still walk children, matching the JS oracle; display:none likewise skips
//     paint-only pre-scan;
//   - hidden text nodes skip the text provider / run staging / pre-scan;
//   - hidden pseudo rows skip pre-scan, providers, subcase flags and
//     reattachment meta (mirrors JS visitPseudo / kernel visit_pseudo);
//   - clip-path-descendants gate is visibility-aware: hidden descendants do
//     not trip it, visible grandchildren still do, visible painted
//     descendants keep failing closed;
//   - inheritedTextGradient hidden gating: a hidden background-clip:text
//     element does not publish its gradient frame to descendants while a
//     visible element does;
//   - visible negative controls keep the pre-scan fail-closed behavior.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  buildRenderPlan,
  preparePseudoElements,
} from '../../src/air-runtime/render-plan.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';

const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)));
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
const V5_CORE = instantiate(V5_WASM);

function makeAdapter() {
  return createRenderPlanCoreAdapter(V3_CORE);
}

function makeV5Adapter() {
  return createRenderPlanCoreAdapter(V5_CORE);
}

function expectCoreError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RenderPlanCoreError, `expected RenderPlanCoreError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

let nextNodeId = 1;
function resetIds() {
  nextNodeId = 1;
}
function el(tag, cls) {
  return {
    nodeType: 1,
    nodeId: nextNodeId++,
    tagName: tag.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  };
}
function textNode(text) {
  return {
    nodeType: 3,
    nodeId: nextNodeId++,
    tagName: '#TEXT',
    parentNode: null,
    childNodes: [],
    textContent: text,
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function projectItem(item) {
  return {
    kind: Math.round(item.kind),
    role: item.role,
    nodeId: Math.round(item.nodeId),
    rect: item.rect.map(F32),
    color: item.color.map(F32),
    borderColor: item.borderColor.map(F32),
    borderWidth: F32(item.borderWidth),
    clipRect: item.clipRect ? item.clipRect.map(F32) : null,
    opacity: F32(item.opacity),
    flags: (item.flags || 0) & ~128,
    hasTextGradient: Boolean(item.textGradient),
    pseudo: item.pseudo || null,
  };
}

function arraysApprox(a, b, eps = 1e-6) {
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (Math.abs(a[i] - b[i]) > eps) return false;
  return true;
}

function assertItemParity(adapter, input, label) {
  const jsPlan = buildRenderPlan(input);
  const out = adapter.buildPlan(input);
  assert.equal(out.itemCount, jsPlan.items.length, `${label}: item count`);
  assert.equal(out.items.length, jsPlan.items.length, `${label}: item rows length`);
  for (let i = 0; i < jsPlan.items.length; i += 1) {
    const got = projectItem(out.items[i]);
    const want = projectItem(jsPlan.items[i]);
    assert.equal(got.kind, want.kind, `${label}: item ${i} kind`);
    assert.equal(got.role, want.role, `${label}: item ${i} role`);
    assert.equal(got.nodeId, want.nodeId, `${label}: item ${i} nodeId`);
    assert.ok(arraysApprox(got.rect, want.rect), `${label}: item ${i} rect`);
    assert.ok(arraysApprox(got.color, want.color), `${label}: item ${i} color`);
    assert.ok(arraysApprox(got.clipRect, want.clipRect), `${label}: item ${i} clipRect`);
    assert.ok(Math.abs(got.opacity - want.opacity) <= 1e-6, `${label}: item ${i} opacity`);
    assert.equal(got.flags, want.flags, `${label}: item ${i} flags`);
    assert.equal(got.hasTextGradient, want.hasTextGradient, `${label}: item ${i} textGradient presence`);
    assert.equal(got.pseudo, want.pseudo, `${label}: item ${i} pseudo`);
  }
  return { out, jsPlan };
}

function resolveScene(rules, build, options = {}) {
  resetIds();
  const root = el('div', 'root');
  const nodes = build(root) || {};
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(root, { viewport: VP });
  const layoutBoxes = options.boxes
    ? options.boxes(root, nodes)
    : new Map([[root, { x: 0, y: 0, width: 300, height: 200 }]]);
  const input = {
    root,
    styleOf: (node) => (options.styleOf ? options.styleOf(node, res) : (res.styles.get(node) || null)),
    layoutOf: (node) => layoutBoxes.get(node) || null,
    viewport: VP,
    styleRecordV2Of: (node, pseudo) => {
      if (options.rowOf) return options.rowOf(node, pseudo, res);
      const key = pseudo === undefined || pseudo === null ? null : pseudo;
      return resolver.getStyleRecordV2(node, key);
    },
    styleRecordV2SideTables: res.sideTablesV2,
  };
  if (options.extrasOf) input.boxExtrasOf = options.extrasOf;
  if (options.provider) input.textRunsProvider = options.provider;
  if (options.pseudoElements) input.pseudoElements = options.pseudoElements;
  if (options.pseudoBoxExtrasOf) input.pseudoBoxExtrasOf = options.pseudoBoxExtrasOf;
  return { root, nodes, resolver, res, boxes: layoutBoxes, input };
}

const SIMPLE_TEXT_PROVIDER = () => ({
  runs: [{
    text: 'Hi',
    rect: [0, 0, 50, 20],
    color: [1, 1, 1, 1],
    glyphs: [{ rect: [0, 0, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [1, 1, 1, 1], textureRef: 2 }],
  }],
});

// ---------------------------------------------------------------------------
// 1. Hidden subtree pre-scan
// ---------------------------------------------------------------------------

test('M399 AD-vis: hidden element skips paint-only pre-scan (boxExtras filter/outline/bg-clip layers/mix-blend/formControl) and matches JS oracle', () => {
  const adapter = makeAdapter();
  try {
    const extraCases = [
      ['filter', { filter: [{ type: 'blur', value: 2 }] }],
      ['outline', { outline: '2px solid rgb(255, 0, 0)' }],
      ['background-clip-text layers', { backgroundClip: 'text', backgroundLayers: [{ type: 'gradient', gradient: { kind: 'linear', stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] } }] }],
      ['mix-blend-mode', { mixBlendMode: 'multiply' }],
      ['formControl', { formControlKind: 'checkbox' }],
    ];
    for (const visibility of ['hidden', 'collapse']) {
      for (const [name, extras] of extraCases) {
        const scene = resolveScene(
          [{ selector: '.hidden', declarations: { visibility, 'background-color': 'rgb(1, 2, 3)' } }],
          (root) => {
            const hidden = el('div', 'hidden');
            root.childNodes.push(hidden);
            hidden.parentNode = root;
            return { hidden };
          },
          {
            boxes: (root, { hidden }) => new Map([
              [root, { x: 0, y: 0, width: 300, height: 200 }],
              [hidden, { x: 0, y: 0, width: 100, height: 100 }],
            ]),
            extrasOf: (node) => (node.className === 'hidden' ? extras : null),
          },
        );
        const label = `hidden ${visibility} + ${name}`;
        const { out, jsPlan } = assertItemParity(adapter, scene.input, label);
        assert.equal(jsPlan.items.length, 0, `${label}: JS oracle emits nothing`);
        assert.equal(out.itemCount, 0, `${label}: kernel emits nothing`);
      }
    }

    // display:none element also skips paint-only pre-scan (kernel returns before
    // side-ref checks, JS visit returns at the top).
    const displayNone = resolveScene(
      [{ selector: '.dn', declarations: { display: 'none', 'background-color': 'rgb(1, 2, 3)' } }],
      (root) => {
        const dn = el('div', 'dn');
        root.childNodes.push(dn);
        dn.parentNode = root;
        return { dn };
      },
      {
        boxes: (root, { dn }) => new Map([
          [root, { x: 0, y: 0, width: 300, height: 200 }],
          [dn, { x: 0, y: 0, width: 100, height: 100 }],
        ]),
        extrasOf: (node) => (node.className === 'dn' ? { filter: [{ type: 'blur', value: 2 }] } : null),
      },
    );
    const dnParity = assertItemParity(adapter, displayNone.input, 'display:none + filter');
    assert.equal(dnParity.out.itemCount, 0);
  } finally {
    adapter.dispose();
  }
});

test('M399 AD-vis: hidden ancestor still walks explicit visible descendants with clip/opacity parity', () => {
  const adapter = makeAdapter();
  try {
    const scene = resolveScene(
      [
        { selector: '.root', declarations: { overflow: 'hidden', opacity: '0.5', visibility: 'hidden', 'background-color': 'rgb(1, 0, 0)' } },
        { selector: '.plain', declarations: { 'background-color': 'rgb(0, 1, 0)' } },
        { selector: '.visible', declarations: { 'background-color': 'rgb(0, 0, 1)', visibility: 'visible' } },
      ],
      (root) => {
        const plain = el('div', 'plain');
        const visible = el('div', 'visible');
        const grand = el('div', 'visible');
        root.childNodes.push(plain, visible);
        plain.parentNode = root;
        visible.parentNode = root;
        plain.childNodes.push(grand);
        grand.parentNode = plain;
        return { plain, visible, grand };
      },
      {
        boxes: (root, { plain, visible, grand }) => new Map([
          [root, { x: 0, y: 0, width: 100, height: 80 }],
          [plain, { x: 10, y: 10, width: 30, height: 20 }],
          [visible, { x: 40, y: 10, width: 30, height: 20 }],
          [grand, { x: 15, y: 15, width: 10, height: 10 }],
        ]),
      },
    );
    const { out, jsPlan } = assertItemParity(adapter, scene.input, 'hidden ancestor + visible descendants');
    assert.deepEqual(jsPlan.items.map((item) => item.nodeId), [scene.nodes.grand.nodeId, scene.nodes.visible.nodeId]);
    assert.deepEqual(out.items.map((item) => item.nodeId), [scene.nodes.grand.nodeId, scene.nodes.visible.nodeId]);
    for (const item of out.items) {
      assert.ok(Math.abs(item.opacity - 0.5) <= 1e-6, 'hidden ancestor opacity multiplies descendants');
      assert.ok(arraysApprox(item.clipRect, [0, 0, 100, 80]), 'hidden ancestor clip still applies');
    }
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. Hidden text / pseudo staging
// ---------------------------------------------------------------------------

test('M399 AD-vis: hidden text node skips provider/pre-scan (run-text-fill no longer fails closed)', () => {
  const adapter = makeAdapter();
  try {
    let providerCalls = 0;
    const scene = resolveScene(
      [{ selector: '.hidden', declarations: { visibility: 'hidden' } }],
      (root) => {
        const hidden = el('div', 'hidden');
        const text = textNode('Hi');
        root.childNodes.push(hidden);
        hidden.parentNode = root;
        hidden.childNodes.push(text);
        text.parentNode = hidden;
        return { hidden, text };
      },
      {
        boxes: (root, { hidden, text }) => new Map([
          [root, { x: 0, y: 0, width: 300, height: 200 }],
          [hidden, { x: 0, y: 0, width: 100, height: 100 }],
          [text, { x: 0, y: 0, width: 50, height: 20 }],
        ]),
        // Give the text node its own row (computed hidden word 87 = 1) and its
        // own raw style object so the shared-row inheritance path is not used.
        styleOf: (node, res) => (node.nodeType === 3
          ? { color: [1, 1, 1, 1], bgColor: [0, 0, 0, 0], fontSize: 16, visibility: 'hidden', visibilityExplicit: true }
          : (res.styles.get(node) || null)),
        rowOf: (node, pseudo, res) => {
          if (node.nodeType === 3) {
            const row = res.stylesV2.get(node.parentNode).slice();
            row[87] = 1;
            return row;
          }
          return res.stylesV2.get(node) || null;
        },
        provider: () => {
          providerCalls += 1;
          return {
            runs: [{
              text: 'Hi',
              rect: [0, 0, 50, 20],
              textFillColor: [1, 0, 0, 1],
              glyphs: [{ rect: [0, 0, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [1, 1, 1, 1], textureRef: 2 }],
            }],
          };
        },
      },
    );
    const { out, jsPlan } = assertItemParity(adapter, scene.input, 'hidden text node');
    assert.equal(jsPlan.items.length, 0, 'JS oracle emits no hidden text glyphs');
    assert.equal(out.itemCount, 0, 'kernel emits no hidden text glyphs');
    assert.equal(providerCalls, 0, 'hidden text node never calls the text provider');
  } finally {
    adapter.dispose();
  }
});

test('M399 AD-vis: hidden pseudo skips pre-scan, providers, flags and reattachment meta', () => {
  const adapter = makeAdapter();
  try {
    resetIds();
    const root = el('div', 'root');
    const card = el('div', 'card');
    root.childNodes.push(card);
    card.parentNode = root;
    const resolver = new StyleResolver();
    resolver.setRules([
      { selector: '.card', declarations: { visibility: 'hidden', 'background-color': 'rgb(1, 2, 3)' } },
      { selector: '.card::before', declarations: { content: '"X"', color: 'rgb(255, 255, 255)' } },
    ]);
    const res = resolver.resolveTree(root, { viewport: VP });
    const boxes = new Map([
      [root, { x: 0, y: 0, width: 300, height: 200 }],
      [card, { x: 10, y: 20, width: 100, height: 40 }],
    ]);
    const descriptors = preparePseudoElements(root, {
      getPseudoStyle: (node, pseudo) => resolver.resolvePseudo(node, pseudo, { viewport: VP }),
      getPseudoContent: () => 'X',
      layoutPseudoBox: () => ({ x: 12, y: 22, width: 20, height: 20 }),
    });
    let providerCalls = 0;
    const input = {
      root,
      styleOf: (node) => res.styles.get(node) || null,
      layoutOf: (node) => boxes.get(node) || null,
      viewport: VP,
      styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo === undefined || pseudo === null ? null : pseudo),
      styleRecordV2SideTables: res.sideTablesV2,
      pseudoElements: descriptors,
      // textFill+stroke would fail closed (`pseudo-text-fill-stroke`) on a
      // visible pseudo; a hidden pseudo returns before pseudo subcase flags.
      pseudoBoxExtrasOf: (node, pseudo) => (pseudo === '::before'
        ? { textFillColor: [1, 0, 0, 1], textStroke: { width: 1, color: [0, 0, 0, 1] } }
        : null),
      textRunsProvider: () => {
        providerCalls += 1;
        return SIMPLE_TEXT_PROVIDER();
      },
    };
    const jsPlan = buildRenderPlan(input);
    assert.equal(jsPlan.items.length, 0, 'JS oracle suppresses the hidden pseudo');
    const out = adapter.buildPlan(input);
    assert.equal(out.itemCount, 0, 'kernel suppresses the hidden pseudo');
    assert.equal(out.stats.pseudoNodes, 1, 'hidden pseudo row is still staged for kernel style decode');
    assert.equal(providerCalls, 0, 'hidden pseudo never calls the text provider');
    assert.equal(out.items.filter((item) => item.pseudo).length, 0);
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. clip-path-descendants visibility-aware
// ---------------------------------------------------------------------------

test('M399 AD-vis: clip-path-descendants gate ignores hidden descendants but keeps visible grandchildren fail-closed', () => {
  const adapter = makeAdapter();
  try {
    const baseRules = [
      { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', 'clip-path': 'polygon(0px 0px, 100px 0px, 100px 40px, 0px 40px)' } },
      { selector: '.kid', declarations: { 'background-color': 'rgb(0, 200, 0)' } },
    ];

    // Hidden painted kid: no descendant items -> gate passes, JS parity (card only).
    const hiddenKid = resolveScene(
      [...baseRules, { selector: '.kid.hidden', declarations: { visibility: 'hidden' } }],
      (root) => {
        const card = el('div', 'card');
        const kid = el('div', 'kid hidden');
        root.childNodes.push(card);
        card.parentNode = root;
        card.childNodes.push(kid);
        kid.parentNode = card;
        return { card, kid };
      },
      {
        boxes: (root, { card, kid }) => new Map([
          [root, { x: 0, y: 0, width: 300, height: 200 }],
          [card, { x: 0, y: 0, width: 100, height: 40 }],
          [kid, { x: 0, y: 0, width: 20, height: 20 }],
        ]),
      },
    );
    const { out, jsPlan } = assertItemParity(adapter, hiddenKid.input, 'clipped card + hidden painted kid');
    assert.equal(jsPlan.items.length, 1, 'JS oracle paints only the clipped card');
    assert.equal(out.itemCount, 1, 'kernel paints only the clipped card');

    // Hidden kid with an explicit visible painted grandchild: the grandchild
    // inherits the clip-path and would emit items -> gate stays fail-closed.
    const visibleGrandchild = resolveScene(
      [
        ...baseRules,
        { selector: '.kid.hidden', declarations: { visibility: 'hidden' } },
        { selector: '.grand', declarations: { visibility: 'visible', 'background-color': 'rgb(0, 0, 200)' } },
      ],
      (root) => {
        const card = el('div', 'card');
        const kid = el('div', 'kid hidden');
        const grand = el('div', 'grand');
        root.childNodes.push(card);
        card.parentNode = root;
        card.childNodes.push(kid);
        kid.parentNode = card;
        kid.childNodes.push(grand);
        grand.parentNode = kid;
        return { card, kid, grand };
      },
      {
        boxes: (root, { card, kid, grand }) => new Map([
          [root, { x: 0, y: 0, width: 300, height: 200 }],
          [card, { x: 0, y: 0, width: 100, height: 40 }],
          [kid, { x: 0, y: 0, width: 20, height: 20 }],
          [grand, { x: 2, y: 2, width: 10, height: 10 }],
        ]),
      },
    );
    expectCoreError(
      () => adapter.buildPlan(visibleGrandchild.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'clip-path-descendants'
        && err.clippedNodeId === visibleGrandchild.nodes.card.nodeId
        && err.descendantNodeId === visibleGrandchild.nodes.grand.nodeId
        && err.descendantKind === 'element',
    );

    // Negative control: a visible painted kid still fails closed.
    const visibleKid = resolveScene(
      baseRules,
      (root) => {
        const card = el('div', 'card');
        const kid = el('div', 'kid');
        root.childNodes.push(card);
        card.parentNode = root;
        card.childNodes.push(kid);
        kid.parentNode = card;
        return { card, kid };
      },
      {
        boxes: (root, { card, kid }) => new Map([
          [root, { x: 0, y: 0, width: 300, height: 200 }],
          [card, { x: 0, y: 0, width: 100, height: 40 }],
          [kid, { x: 0, y: 0, width: 20, height: 20 }],
        ]),
      },
    );
    expectCoreError(
      () => adapter.buildPlan(visibleKid.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'clip-path-descendants'
        && err.descendantNodeId === visibleKid.nodes.kid.nodeId,
    );
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. inheritedTextGradient hidden gating
// ---------------------------------------------------------------------------

function gradientScene(visibility) {
  const textClipDecl = {
    'background-clip': 'text',
    'text-gradient': 'linear-gradient(90deg, rgb(255, 0, 0) 0%, rgb(0, 0, 255) 100%)',
  };
  const rules = visibility === null
    ? [{ selector: '.root', declarations: { color: 'rgb(255, 255, 255)', ...textClipDecl } }]
    : [{ selector: '.root', declarations: { color: 'rgb(255, 255, 255)', visibility, ...textClipDecl } }];
  return resolveScene(
    rules,
    (root) => {
      const text = textNode('Hi');
      root.childNodes.push(text);
      text.parentNode = root;
      return { text };
    },
    {
      boxes: (root, { text }) => new Map([
        [root, { x: 0, y: 0, width: 100, height: 100 }],
        [text, { x: 0, y: 0, width: 50, height: 20 }],
      ]),
      extrasOf: () => null,
      provider: SIMPLE_TEXT_PROVIDER,
    },
  );
}

test('M399 AD-vis: hidden element does not publish inheritedTextGradient to visible text descendants', () => {
  const adapter = makeAdapter();
  try {
    // Hidden element with background-clip:text + textGradient; the text child
    // gets an explicit visible own row (word 87 = 0) so it paints.
    resetIds();
    const root = el('div', 'root');
    const hidden = el('div', 'hidden');
    const text = textNode('Hi');
    root.childNodes.push(hidden);
    hidden.parentNode = root;
    hidden.childNodes.push(text);
    text.parentNode = hidden;
    const resolver = new StyleResolver();
    resolver.setRules([
      { selector: '.root', declarations: { color: 'rgb(255, 255, 255)' } },
      { selector: '.hidden', declarations: { visibility: 'hidden', 'background-color': 'rgb(1, 2, 3)' } },
    ]);
    const res = resolver.resolveTree(root, { viewport: VP });
    const hiddenRow = res.stylesV2.get(hidden);
    const textRow = hiddenRow.slice();
    textRow[87] = 0;
    const textStyle = {
      color: [1, 1, 1, 1],
      bgColor: [0, 0, 0, 0],
      fontSize: 16,
      visibility: 'visible',
      visibilityExplicit: true,
    };
    const boxes = new Map([
      [root, { x: 0, y: 0, width: 100, height: 100 }],
      [hidden, { x: 0, y: 0, width: 100, height: 100 }],
      [text, { x: 0, y: 0, width: 50, height: 20 }],
    ]);
    const input = {
      root,
      styleOf: (node) => (node === text ? textStyle : (res.styles.get(node) || null)),
      layoutOf: (node) => boxes.get(node) || null,
      viewport: VP,
      styleRecordV2Of: (node) => (node === text ? textRow : (res.stylesV2.get(node) || null)),
      styleRecordV2SideTables: res.sideTablesV2,
      boxExtrasOf: (node) => (node === hidden
        ? {
          backgroundClip: 'text',
          textGradient: {
            kind: 'linear',
            stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }],
          },
        }
        : null),
      textRunsProvider: SIMPLE_TEXT_PROVIDER,
    };
    const { out, jsPlan } = assertItemParity(adapter, input, 'hidden textGradient gating');
    const jsGlyph = jsPlan.items.find((item) => item.role === 'glyph');
    const kernelGlyph = out.items.find((item) => item.role === 'glyph');
    assert.ok(jsGlyph && kernelGlyph, 'visible text child paints a glyph');
    assert.equal(Boolean(jsGlyph.textGradient), false, 'JS oracle publishes no hidden gradient frame');
    assert.equal(Boolean(kernelGlyph.textGradient), false, 'kernel publishes no hidden gradient frame');
    assert.ok(arraysApprox(kernelGlyph.color, [1, 1, 1, 1]), 'glyph keeps its solid color');
    assert.ok(arraysApprox(jsGlyph.color, [1, 1, 1, 1]), 'JS glyph keeps its solid color');
  } finally {
    adapter.dispose();
  }
});

test('M399 AD-vis: visible background-clip:text element still publishes its text gradient (positive control)', () => {
  const adapter = makeV5Adapter();
  try {
    const scene = gradientScene(null);
    const { out, jsPlan } = assertItemParity(adapter, scene.input, 'visible textGradient');
    const jsGlyph = jsPlan.items.find((item) => item.role === 'glyph');
    const kernelGlyph = out.items.find((item) => item.role === 'glyph');
    assert.ok(jsGlyph && kernelGlyph, 'glyph emitted');
    assert.equal(Boolean(jsGlyph.textGradient), true, 'JS oracle publishes the gradient frame');
    assert.equal(Boolean(kernelGlyph.textGradient), true, 'kernel publishes the gradient frame');
    assert.ok(arraysApprox(kernelGlyph.color, jsGlyph.color), 'gradient-sampled glyph color matches JS');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Visible negative controls (pre-scan stays fail-closed)
// ---------------------------------------------------------------------------

test('M399 AD-vis: visible negative controls keep paint-only pre-scan fail-closed', () => {
  const adapter = makeAdapter();
  try {
    const baseRules = [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)' } }];
    const buildCard = (root) => {
      const card = el('div', 'card');
      root.childNodes.push(card);
      card.parentNode = root;
      return { card };
    };
    const boxes = (root, { card }) => new Map([
      [root, { x: 0, y: 0, width: 300, height: 200 }],
      [card, { x: 10, y: 20, width: 100, height: 40 }],
    ]);

    const filterScene = resolveScene(baseRules, buildCard, {
      boxes,
      extrasOf: (node) => (node.className === 'card' ? { filter: [{ type: 'blur', value: 2 }] } : null),
    });
    const filterOut = adapter.buildPlan(filterScene.input);
    assert.equal(filterOut.ok, true, 'S6-4a: extras-only filter is ignored on v2-only staging (v2 row has no filter)');
    assert.equal(filterOut.plan.filters.length, 0);

    const outlineScene = resolveScene(baseRules, buildCard, {
      boxes,
      extrasOf: (node) => (node.className === 'card' ? { outline: '2px solid rgb(255, 0, 0)' } : null),
    });
    expectCoreError(
      () => adapter.buildPlan(outlineScene.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_LEGACY_EXTRAS,
      (err) => err.field === 'outline',
    );

    const blendScene = resolveScene(baseRules, buildCard, {
      boxes,
      extrasOf: (node) => (node.className === 'card' ? { mixBlendMode: 'multiply' } : null),
    });
    expectCoreError(
      () => adapter.buildPlan(blendScene.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_LEGACY_EXTRAS,
      (err) => err.field === 'mix-blend-mode',
    );

    const clipLayersScene = resolveScene(
      [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', 'background-image': 'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255)), linear-gradient(0deg, rgb(0, 255, 0), rgb(255, 255, 255))', 'background-clip': 'text' } }],
      buildCard,
      { boxes },
    );
    expectCoreError(
      () => adapter.buildPlan(clipLayersScene.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT,
      (err) => err.reason === 'background-clip-text-layers',
    );
  } finally {
    adapter.dispose();
  }
});
