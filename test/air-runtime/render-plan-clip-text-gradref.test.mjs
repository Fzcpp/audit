// M268 (B): background-clip:text gradient sources from StyleRecord v2 side
// tables.
//
// sheep-sheep's main menu logo declares `-webkit-background-clip: text;
// background-clip: text; color: transparent` with a linear-gradient
// background. The render-plan pre-scan used to accept only an explicit
// `normalized.textGradient` object and failed closed whenever the gradient
// arrived through the gradient side table (word 108) or a backgroundLayers row
// (word 114). These pins drive the real style-kernel resolver + committed
// audit core through the kernel build:
//   - a single linear-gradient background under `background-clip: text`
//     (word 108 gradient row + word 114 single gradient layer) stages a
//     clipTextGradient text-meta row and the kernel build succeeds;
//   - glyph items carry the decoded textGradient (kind linear, 90deg, the two
//     gradient stops) instead of a faked solid color;
//   - the background surface is suppressed: no background gradient item and
//     no background box is emitted for the clipped element (JS
//     `paintBoxSurface` paints the gradient through the glyphs only), while
//     the bgGeometry metadata still records clip=text;
//   - multi-layer background lists (2 gradients), url layers, and non-gradient
//     layers stay fail-closed with `background-clip-text-layers`;
//   - an undecodable gradient side-table ref stays fail-closed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  createRenderPlanCoreAdapter,
  preparePlanInput,
} from '../../src/air-runtime/render-plan-core.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));

const VP = Object.freeze({ width: 300, height: 200, dpr: 1 });
const CARD_BOX = Object.freeze({ x: 10, y: 20, width: 100, height: 30 });
const GRADIENT_CSS = 'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255))';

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

// Real style-kernel resolution of a `.card` element with the given declarations
// plus a text node child so the clipped-text gradient is staged into the plan.
function buildClipTextFixture(cardDeclarations) {
  nextNodeId = 1;
  const root = el('div', 'root');
  const card = el('div', 'card');
  const text = {
    nodeType: 3,
    nodeId: nextNodeId++,
    tagName: '#TEXT',
    parentNode: card,
    childNodes: [],
    textContent: 'Aa',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  root.childNodes.push(card);
  card.parentNode = root;
  card.childNodes.push(text);
  const resolver = createKernelTestHarness({
    rules: [
      { selector: '.root', declarations: { 'background-color': 'rgb(0, 0, 0)' } },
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
    ],
    core: V5_CORE,
  });
  const res = resolver.resolveTree(root, { viewport: VP });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: VP.width, height: VP.height }],
    [card, CARD_BOX],
    [text, { x: CARD_BOX.x, y: CARD_BOX.y, width: CARD_BOX.width, height: CARD_BOX.height }],
  ]);
  const textRunsProvider = (node) => {
    if (!node || node.nodeType !== 3) return null;
    return {
      runs: [{
        text: 'Aa',
        rect: [CARD_BOX.x, CARD_BOX.y, CARD_BOX.width, CARD_BOX.height],
        color: [0, 0, 0, 0],
        glyphs: [
          { rect: [CARD_BOX.x, CARD_BOX.y, 12, 16], uvs: [0, 0, 0.5, 0.5], textureRef: 1 },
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
  return { root, card, text, resolver, res, input };
}

function stageError(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return null;
}

test('M268 clip:text gradRef: single linear-gradient background stages a text gradient and the build succeeds', () => {
  const fixture = buildClipTextFixture({ 'background-image': GRADIENT_CSS });
  const cardRow = fixture.res.stylesV2.get(fixture.card);
  assert.notEqual(cardRow[108] >>> 0, 0, 'kernel emitted the word 108 gradient side-table ref');
  assert.notEqual(cardRow[114] >>> 0, 0, 'kernel emitted the word 114 backgroundLayers row');

  const prepared = preparePlanInput(fixture.input, { coreAbiVersion: 5 });
  assert.ok(prepared.styleWords.length > 0, 'style rows staged');

  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    const out = adapter.buildPlan(fixture.input);
    assert.ok(out.items.length > 0, 'kernel emitted items');
    const cardId = fixture.card.nodeId;
    const gradientItems = out.items.filter((item) => item.role === 'gradient');
    assert.equal(gradientItems.length, 0, 'background-clip:text suppresses the background gradient surface');
    const backgroundItems = out.items.filter((item) => item.role === 'background');
    assert.equal(
      backgroundItems.filter((item) => item.nodeId === cardId).length,
      0,
      'no background box surface for the clipped element',
    );
    const cardBoxItems = out.items.filter(
      (item) => item.nodeId === cardId && (item.role === 'background' || item.role === 'gradient' || item.role === 'background-image'),
    );
    assert.equal(cardBoxItems.length, 0, 'clipped element emits no full-box background item');
    const textItems = out.items.filter((item) => item.role === 'glyph' || item.role === 'text');
    assert.ok(textItems.length > 0, 'text paint items emitted');
    const withGradient = out.items.filter((item) => item.textGradient);
    assert.ok(withGradient.length > 0, 'clipped text carries the decoded textGradient');
    const gradient = withGradient[0].textGradient;
    assert.equal(gradient.kind, 'linear', 'text gradient kind is linear');
    assert.equal(gradient.angle, 90, 'text gradient angle is 90deg');
    assert.equal(gradient.stops.length, 2, 'both gradient stops staged');
    assert.deepEqual(gradient.stops[0].color, [1, 0, 0, 1], 'first stop color is red (never a faked solid color)');
    assert.deepEqual(gradient.stops[1].color, [0, 0, 1, 1], 'second stop color is blue');
    const geomRows = (out.bgGeometryRows || []).filter((row) => row.nodeId === cardId);
    assert.equal(geomRows.length, 1, 'bgGeometry metadata row still emitted for the clipped element');
    assert.equal(geomRows[0].clip, 4, 'bgGeometry clip stays background-clip:text (code 4)');
    assert.equal(geomRows[0].clipText, true, 'bgGeometry clipText flag stays true');
    assert.notEqual(geomRows[0].flags & 8, 0, 'BG_GEOMETRY_FLAG_CLIP_TEXT bit stays set');
  } finally {
    adapter.dispose();
  }
});

test('M268 clip:text gradRef: single gradient backgroundLayers layer (word 114) is accepted', () => {
  // A single gradient background layer under background-clip:text must pass the
  // pre-scan (background-clip-text-layers no longer rejects a 1-layer gradient).
  const fixture = buildClipTextFixture({ 'background-image': GRADIENT_CSS });
  const cardRow = fixture.res.stylesV2.get(fixture.card);
  const layersRow = fixture.res.sideTablesV2.backgroundLayers[(cardRow[114] >>> 0) - 1];
  assert.equal(layersRow.layers.length, 1, 'exactly one background layer');
  assert.equal(layersRow.layers[0].kind >>> 0, 2, 'that layer is a gradient layer');
  const prepared = preparePlanInput(fixture.input, { coreAbiVersion: 5 });
  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    const out = adapter.buildPlan(fixture.input);
    assert.ok(out.items.length > 0, 'single-layer clip:text build succeeds');
    assert.ok(prepared.styleWords.length > 0, 'style rows staged');
  } finally {
    adapter.dispose();
  }
});

test('M268 clip:text gradRef: multi-layer and url background lists stay fail-closed', () => {
  const multi = buildClipTextFixture({
    'background-image': `${GRADIENT_CSS}, linear-gradient(180deg, rgb(0, 255, 0), rgb(0, 0, 0))`,
  });
  const multiRow = multi.res.stylesV2.get(multi.card);
  assert.ok((multiRow[114] >>> 0) !== 0, 'multi-layer backgroundLayers row staged');
  const multiErr = stageError(() => preparePlanInput(multi.input, { coreAbiVersion: 5 }));
  assert.ok(multiErr, 'multi-layer background-clip:text fails closed');
  assert.equal(multiErr.code, RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT);
  assert.equal(multiErr.reason, 'background-clip-text-layers');
  assert.equal(multiErr.stage, 'pre-scan');

  const url = buildClipTextFixture({
    'background-image': `url(https://example.invalid/logo.png), ${GRADIENT_CSS}`,
  });
  const urlErr = stageError(() => preparePlanInput(url.input, { coreAbiVersion: 5 }));
  assert.ok(urlErr, 'url background-clip:text fails closed');
  assert.equal(urlErr.code, RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT);
  assert.equal(urlErr.reason, 'background-clip-text-layers');
  assert.equal(urlErr.stage, 'pre-scan');
});

test('M268 clip:text gradRef: non-gradient single layer and undecodable gradient refs stay fail-closed', () => {
  // A url-only background list under background-clip:text has no gradient source.
  const urlOnly = buildClipTextFixture({
    'background-image': 'url(https://example.invalid/logo.png)',
  });
  const urlErr = stageError(() => preparePlanInput(urlOnly.input, { coreAbiVersion: 5 }));
  assert.ok(urlErr, 'url-only background-clip:text fails closed');
  assert.equal(urlErr.code, RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT);
  assert.equal(urlErr.reason, 'background-clip-text-layers');

  // A word 108 gradient ref with no gradient side tables cannot be decoded and
  // must fail closed (never a faked solid fill, never a dropped background).
  const fixture = buildClipTextFixture({ 'background-image': GRADIENT_CSS });
  const brokenInput = {
    ...fixture.input,
    styleRecordV2SideTables: { ...fixture.res.sideTablesV2, gradients: [] },
  };
  const brokenErr = stageError(() => preparePlanInput(brokenInput, { coreAbiVersion: 5 }));
  assert.ok(brokenErr, 'undecodable gradient side-table ref fails closed');
  assert.equal(brokenErr.stage, 'pre-scan');
  assert.ok(
    brokenErr.code === RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT
      || brokenErr.code === RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
    `undecodable ref fails closed with a staging code, got ${brokenErr.code}`,
  );
});
