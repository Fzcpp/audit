// M397 BGCLIP: the Rust render-plan kernel must suppress the full-box
// background surface (background color box, background gradient layers, legacy
// gradient fill, background image layers) for an element whose decoded style
// carries `background-clip: text`, mirroring the JS oracle `paintBoxSurface`
// (test/air-render-plan-kernel/helpers.mjs): the gradient stays metadata on
// the glyph items (`textGradient`), the border / inset shadow paint, and the
// bgGeometry metadata keeps `clip = 4` (text) with the clipText flag.
//
// Pure Node: reads the committed unified core wasm, drives the real style
// kernel + render-plan core adapter, no browser / external games needed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));

const VP = Object.freeze({ width: 300, height: 200, dpr: 1 });
const CARD_BOX = Object.freeze({ x: 10, y: 20, width: 100, height: 30 });
const SIBLING_BOX = Object.freeze({ x: 10, y: 60, width: 50, height: 20 });
const GRADIENT_CSS = 'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255))';
const SIBLING_GRADIENT_CSS = 'linear-gradient(180deg, rgb(0, 255, 0), rgb(0, 0, 0))';

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const V5_CORE = instantiate(V5_WASM);
const valueCoreAdapter = createValueCoreAdapter({ exports: V5_CORE.exports, memory: V5_CORE.memory });
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

let nextNodeId = 1;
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

function textNode(parent, content) {
  return {
    nodeType: 3,
    nodeId: nextNodeId++,
    tagName: '#TEXT',
    parentNode: parent,
    childNodes: [],
    textContent: content,
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

// `.card` carries `background-clip: text`; an optional `.sib` sibling keeps an
// ordinary background gradient so over-suppression is caught.
function buildFixture(cardDeclarations, { withSibling = false } = {}) {
  nextNodeId = 1;
  const root = el('div', 'root');
  const card = el('div', 'card');
  const text = textNode(card, 'Aa');
  root.childNodes.push(card);
  card.parentNode = root;
  card.childNodes.push(text);
  let sibling = null;
  let siblingText = null;
  if (withSibling) {
    sibling = el('div', 'sib');
    siblingText = textNode(sibling, 'Bb');
    root.childNodes.push(sibling);
    sibling.parentNode = root;
    sibling.childNodes.push(siblingText);
  }
  const rules = [
    {
      selector: '.card',
      declarations: {
        width: '100px',
        height: '30px',
        color: 'transparent',
        'background-clip': 'text',
        '-webkit-background-clip': 'text',
        ...cardDeclarations,
      },
    },
  ];
  if (withSibling) {
    rules.push({
      selector: '.sib',
      declarations: {
        width: '50px',
        height: '20px',
        'background-image': SIBLING_GRADIENT_CSS,
      },
    });
  }
  const resolver = createKernelTestHarness({ rules, core: V5_CORE });
  const res = resolver.resolveTree(root, { viewport: VP });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: VP.width, height: VP.height }],
    [card, CARD_BOX],
    [text, CARD_BOX],
  ]);
  if (sibling) {
    boxes.set(sibling, SIBLING_BOX);
    boxes.set(siblingText, SIBLING_BOX);
  }
  const textRunsProvider = (node) => {
    if (!node || node.nodeType !== 3) return null;
    const box = node === text ? CARD_BOX : SIBLING_BOX;
    return {
      runs: [{
        text: node.textContent,
        rect: [box.x, box.y, box.width, box.height],
        color: [0, 0, 0, 0],
        glyphs: [
          { rect: [box.x, box.y, 12, 16], uvs: [0, 0, 0.5, 0.5], textureRef: 1 },
        ],
      }],
    };
  };
  const input = {
    root,
    styleOf: (node) => res.stylesV2.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    boxExtrasOf: (node) => resolver.getComputedBox(node),
    viewport: VP,
    styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo === undefined ? null : pseudo),
    styleRecordV2SideTables: res.sideTablesV2,
    textRunsProvider,
  };
  return { root, card, text, sibling, siblingText, resolver, res, input };
}

function buildPlan(fixture) {
  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    return adapter.buildPlan(fixture.input);
  } finally {
    adapter.dispose();
  }
}

function boxBackgroundItems(out, nodeId) {
  return out.items.filter(
    (item) => item.nodeId === nodeId
      && (item.role === 'background' || item.role === 'gradient' || item.role === 'background-image'),
  );
}

test('M397 BGCLIP: linear-gradient + background-clip:text emits no background surface and keeps glyph textGradient', () => {
  const fixture = buildFixture({ 'background-image': GRADIENT_CSS });
  const out = buildPlan(fixture);
  assert.ok(out.items.length > 0, 'kernel emitted items');
  assert.equal(boxBackgroundItems(out, fixture.card.nodeId).length, 0, 'no full-box background surface for the clipped element');
  assert.equal(out.items.filter((item) => item.role === 'gradient').length, 0, 'no background gradient item anywhere');
  assert.equal(out.items.filter((item) => item.role === 'background').length, 0, 'no background box item anywhere');

  const glyphs = out.items.filter((item) => item.role === 'glyph' && item.nodeId === fixture.text.nodeId);
  assert.ok(glyphs.length > 0, 'glyph items still emitted for the clipped text');
  assert.ok(glyphs.some((item) => item.textGradient), 'glyph item keeps the decoded textGradient');
  const gradient = glyphs.find((item) => item.textGradient).textGradient;
  assert.equal(gradient.kind, 'linear', 'text gradient kind is linear');
  assert.equal(gradient.angle, 90, 'text gradient angle is 90deg');
  assert.equal(gradient.stops.length, 2, 'both gradient stops preserved');
  assert.deepEqual(gradient.stops[0].color, [1, 0, 0, 1], 'first stop color is red');
  assert.deepEqual(gradient.stops[1].color, [0, 0, 1, 1], 'second stop color is blue');

  const geom = (out.bgGeometryRows || []).filter((row) => row.nodeId === fixture.card.nodeId);
  assert.equal(geom.length, 1, 'bgGeometry metadata row still emitted for the clipped element');
  assert.equal(geom[0].clip, 4, 'bgGeometry clip stays background-clip:text (code 4)');
  assert.equal(geom[0].clipText, true, 'bgGeometry clipText flag stays true');
});

test('M397 BGCLIP: sibling with an ordinary background gradient still emits its background surface', () => {
  const fixture = buildFixture({ 'background-image': GRADIENT_CSS }, { withSibling: true });
  const out = buildPlan(fixture);
  assert.equal(boxBackgroundItems(out, fixture.card.nodeId).length, 0, 'clipped element background surface suppressed');
  const siblingItems = boxBackgroundItems(out, fixture.sibling.nodeId);
  assert.equal(siblingItems.length, 1, 'sibling keeps exactly its background gradient surface');
  assert.equal(siblingItems[0].role, 'gradient', 'sibling background item is the gradient surface');
  assert.deepEqual(siblingItems[0].color, [0, 1, 0, 1], 'sibling gradient keeps its own first stop color');
  const siblingGlyphs = out.items.filter((item) => item.role === 'glyph' && item.nodeId === fixture.siblingText.nodeId);
  assert.ok(siblingGlyphs.length > 0, 'sibling glyphs emitted');
  assert.ok(siblingGlyphs.every((item) => !item.textGradient), 'sibling glyphs carry no textGradient');
  const siblingGeom = (out.bgGeometryRows || []).filter((row) => row.nodeId === fixture.sibling.nodeId);
  assert.equal(siblingGeom.length, 1, 'sibling bgGeometry row emitted');
  assert.equal(siblingGeom[0].clipText, false, 'sibling is not background-clip:text');
});

test('M397 BGCLIP: solid background-color + background-clip:text emits no background box fill hiding the text', () => {
  const fixture = buildFixture({ 'background-color': 'rgb(255, 0, 0)' });
  const out = buildPlan(fixture);
  const cardBoxes = boxBackgroundItems(out, fixture.card.nodeId);
  assert.equal(cardBoxes.length, 0, 'no background box fill for the clipped element');
  const solidBackgrounds = out.items.filter((item) => item.role === 'background' && item.nodeId === fixture.card.nodeId);
  assert.equal(solidBackgrounds.length, 0, 'no solid background item hides the transparent glyphs');
  const glyphs = out.items.filter((item) => item.role === 'glyph' && item.nodeId === fixture.text.nodeId);
  assert.ok(glyphs.length > 0, 'glyph items still emitted');
});

test('M397 BGCLIP: border and inset shadow paint stay intact under background-clip:text', () => {
  const fixture = buildFixture({
    'background-image': GRADIENT_CSS,
    border: '2px solid rgb(0, 255, 0)',
    'box-shadow': 'inset 0 0 4px rgb(0, 0, 0)',
  });
  const out = buildPlan(fixture);
  assert.equal(boxBackgroundItems(out, fixture.card.nodeId).length, 0, 'background surface still suppressed');
  const borderItem = out.items.find((item) => item.role === 'border' && item.nodeId === fixture.card.nodeId);
  assert.ok(borderItem, 'border item still emitted for the clipped element');
  assert.equal(borderItem.borderWidth, 2, 'border width preserved');
  assert.deepEqual(borderItem.borderColor, [0, 1, 0, 1], 'border color preserved');
  const shadowItem = out.items.find((item) => item.role === 'shadow' && item.nodeId === fixture.card.nodeId);
  assert.ok(shadowItem, 'inset shadow item still emitted for the clipped element');
});
