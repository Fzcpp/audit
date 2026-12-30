// M315 S2b: render-plan core pseudo-element staging parity + fail-closed tests.
//
// Covers:
//   - JS-oracle parity (buildRenderPlan) for staged kernel node kind 2 pseudo
//     elements: before/after box paint, z-index paint order, opacity,
//     placeholder content box / radius / color, content glyph runs with
//     pseudo local matrix, glyph/run stroke, text-shadow reattachment,
//     descriptor clipRect extra clip, layoutBox fallback, display:none
//     pseudo/origin skips, legacy gradient + box shadow, per-glyph selection
//     highlights, zero-glyph run placeholder and all-clipped glyph runs;
//   - textExtras fill gating (masked without background-clip:text, applied with
//     clip:text, stroke+fill without clip:text fails closed), kernel feature
//     codes 25..28 (decoration / selection / clip:text gradient / non-px
//     padding unit) and adapter pre-scan fail-closed codes;
//   - pseudo input container shapes: descriptor array/Set, Map (object and
//     numeric nodeId keys), pseudo-keyed record, resolver function pre-pass
//     (visited elements only, display:none origin skipped, dedupe first wins),
//     unknown pseudo names / out-of-tree origins ignored, descriptor ordering
//     by (order, sequence).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  buildRenderPlan,
  packRenderPlan,
  preparePseudoElements,
  renderPlanItemToInstanceFields,
} from '../../src/air-runtime/render-plan.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RENDER_PLAN_CORE_FEATURE,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import { groupInstances } from '../../src/air-render/batch.mjs';

const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const V2_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url)));

const VP = Object.freeze({ width: 300, height: 200 });
const F32 = Math.fround;

const scratchF32 = new Float32Array(1);
const scratchU32 = new Uint32Array(scratchF32.buffer);
function f32Bits(value) {
  scratchF32[0] = F32(value);
  return scratchU32[0] >>> 0;
}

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
const V2_CORE = instantiate(V2_WASM);

function makeAdapter(core = V3_CORE) {
  return createRenderPlanCoreAdapter(core);
}

function withAdapters(fn) {
  const v3 = makeAdapter(V3_CORE);
  const v2 = makeAdapter(V2_CORE);
  try {
    return fn({ v3, v2 });
  } finally {
    v3.dispose();
    v2.dispose();
  }
}

function expectCoreError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RenderPlanCoreError, `expected RenderPlanCoreError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

function approxEqual(a, b, eps = 1e-5) {
  return Math.abs(a - b) <= eps;
}

function normalizeBatch(batch) {
  return {
    firstInstance: batch.firstInstance,
    instanceCount: batch.instanceCount,
    kind: batch.kind,
    texturePage: batch.texturePage,
    hasGradient: Boolean(batch.hasGradient),
    hasClipPath: Boolean(batch.hasClipPath),
    byteOffset: batch.byteOffset,
    byteLength: batch.byteLength,
  };
}

function projectItem(item) {
  const kind = Math.round(item.kind);
  const isGlyph = kind === RENDER_KIND.GLYPH;
  const projected = {
    kind,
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
    textStroke: item.textStroke
      ? { width: F32(item.textStroke.width), color: item.textStroke.color.map(F32) }
      : null,
    pseudo: item.pseudo === '::before' ? 1 : (item.pseudo === '::after' ? 2 : 0),
    placeholder: item.placeholder === true ? 1 : 0,
    selected: item.selected === true,
    textShadow: Array.isArray(item.textShadow)
      ? item.textShadow.map((layer) => ({
        x: F32(layer.x),
        y: F32(layer.y),
        blur: F32(layer.blur),
        color: layer.color.map(F32),
      }))
      : null,
  };
  if (item.role === 'pseudo-content') {
    projected.text = item.text === undefined ? null : item.text;
    projected.fontSize = item.fontSize === undefined ? null : F32(item.fontSize);
    projected.letterSpacing = item.letterSpacing === undefined ? null : F32(item.letterSpacing);
  } else {
    projected.text = null;
    projected.fontSize = null;
    projected.letterSpacing = null;
  }
  return projected;
}

function projectBox(box) {
  const projected = {
    nodeId: Math.round(box.nodeId),
    itemIndex: box.itemIndex,
    role: box.role,
    rect: box.rect.map(F32),
    radius: box.radius.map(F32),
    color: box.color.map(F32),
    borderColor: box.borderColor.map(F32),
    borderWidth: F32(box.borderWidth),
  };
  if (box.radiusY) projected.radiusY = box.radiusY.map(F32);
  if (box.pseudo) projected.pseudo = box.pseudo;
  if (box.placeholder === true) projected.placeholder = true;
  if (box.text !== undefined) projected.text = box.text;
  return projected;
}

function projectTextRun(entry) {
  const projected = {
    text: entry.text,
    rect: entry.rect.map(F32),
    glyphCount: entry.glyphCount,
    source: entry.source,
    instanceIndex: entry.instanceIndex,
    nodeId: entry.nodeId,
  };
  if (entry.pseudo) projected.pseudo = entry.pseudo;
  return projected;
}

function assertCoreParity(adapter, input, label) {
  const jsPlan = buildRenderPlan(input);
  const jsPacked = packRenderPlan(jsPlan);
  const jsBatches = groupInstances(jsPacked.buffer, jsPacked.instanceCount).batches.map(normalizeBatch);
  const out = adapter.buildPlan(input);
  assert.equal(out.itemCount, jsPlan.items.length, `${label}: item count`);
  assert.deepEqual(out.items.map(projectItem), jsPlan.items.map(projectItem), `${label}: item rows`);
  assert.equal(out.itemMatrices.length, jsPlan.items.length, `${label}: item matrices length`);
  for (let i = 0; i < jsPlan.items.length; i += 1) {
    const fields = renderPlanItemToInstanceFields(jsPlan.items[i]);
    const expectedMatrix = [...fields.aMatLoc1, ...fields.aMatLoc2.slice(0, 2)].map(F32);
    const actualMatrix = out.itemMatrices[i].matrix;
    for (let k = 0; k < 6; k += 1) {
      assert.ok(approxEqual(actualMatrix[k], expectedMatrix[k]), `${label}: item ${i} matrix[${k}] ${actualMatrix[k]} != ${expectedMatrix[k]}`);
    }
    const expectedOrigin = fields.aMatLoc2.slice(2, 4).map(F32);
    const actualOrigin = out.itemMatrices[i].origin;
    if (actualOrigin[0] !== 0 || actualOrigin[1] !== 0 || expectedOrigin[0] !== 0 || expectedOrigin[1] !== 0) {
      assert.ok(approxEqual(actualOrigin[0], expectedOrigin[0]) && approxEqual(actualOrigin[1], expectedOrigin[1]),
        `${label}: item ${i} origin ${actualOrigin} != ${expectedOrigin}`);
    }
  }
  assert.equal(out.instanceCount, jsPacked.instanceCount, `${label}: instance count`);
  assert.equal(out.instances.length, jsPacked.buffer.length, `${label}: instance buffer length`);
  for (let i = 0; i < out.instances.length; i += 1) {
    assert.ok(approxEqual(out.instances[i], jsPacked.buffer[i], 1e-5),
      `${label}: instance float ${i} ${out.instances[i]} != ${jsPacked.buffer[i]}`);
  }
  assert.deepEqual(out.batches, jsBatches, `${label}: batches`);
  if (jsPlan.gradTable === null) {
    assert.equal(out.gradTable, null, `${label}: gradTable null`);
  } else {
    assert.ok(out.gradTable, `${label}: gradTable present`);
    assert.equal(out.gradTable.width, jsPlan.gradTable.width, `${label}: gradTable width`);
    assert.equal(out.gradTable.stopCount, jsPlan.gradTable.stopCount, `${label}: gradTable stopCount`);
    assert.equal(out.gradTable.usedTexels, jsPlan.gradTable.usedTexels, `${label}: gradTable usedTexels`);
    assert.equal(out.gradTable.data.length, jsPlan.gradTable.data.length, `${label}: gradTable data length`);
    for (let i = 0; i < out.gradTable.data.length; i += 1) {
      assert.ok(approxEqual(out.gradTable.data[i], jsPlan.gradTable.data[i], 1e-5), `${label}: gradTable float ${i}`);
    }
  }
  assert.deepEqual(out.plan.boxes.map(projectBox), jsPlan.boxes.map(projectBox), `${label}: boxes mirror`);
  assert.deepEqual(out.plan.textRuns.map(projectTextRun), jsPlan.textRuns.map(projectTextRun), `${label}: textRuns mirror`);
  assert.equal(out.plan.itemCount, out.items.length, `${label}: plan itemCount`);
  assert.equal(out.drawPlan.itemCount, out.drawItemCount, `${label}: drawPlan itemCount`);
  return { out, jsPlan, jsPacked };
}

/**
 * Build a resolver-backed pseudo fixture. `rules` must include `.card::before`
 * / `.card::after` rules as needed; pseudo descriptors are produced through
 * `preparePseudoElements` with the resolver's `resolvePseudo` / extras, or
 * supplied verbatim via `options.pseudoElements`.
 */
function makeFixture(rules, options = {}) {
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
  let kid = null;
  if (options.child) {
    kid = el('div', 'kid');
    card.childNodes.push(kid);
    kid.parentNode = card;
  }
  let hidden = null;
  if (options.hiddenOrigin) {
    hidden = el('div', 'hidden');
    card.childNodes.push(hidden);
    hidden.parentNode = card;
  }
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(root, { viewport: VP });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 300, height: 200 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
  ]);
  if (kid) boxes.set(kid, { x: 20, y: 30, width: 10, height: 10 });
  if (hidden) boxes.set(hidden, { x: 0, y: 0, width: 5, height: 5 });
  const pseudoBoxes = options.pseudoBoxes || {};
  const layoutPseudoBox = (node, pseudo) => {
    const byPseudo = pseudoBoxes[`${node.nodeId}:${pseudo}`];
    return byPseudo === undefined ? null : byPseudo;
  };
  const contents = options.contents || {};
  const getPseudoContent = (node, pseudo) => contents[`${node.nodeId}:${pseudo}`] || '';
  let descriptors = null;
  if (options.pseudoElements === undefined) {
    descriptors = preparePseudoElements(root, {
      getPseudoStyle: (node, pseudo) => {
        const clipRect = options.pseudoClip && options.pseudoClip[`${node.nodeId}:${pseudo}`];
        const record = resolver.resolvePseudo(node, pseudo, { viewport: VP });
        if (!record) return null;
        if (clipRect !== undefined) return { style: record, clipRect };
        return record;
      },
      getPseudoContent,
      layoutPseudoBox,
    });
    if (options.patchDescriptors) options.patchDescriptors(descriptors, { root, card, kid, hidden, resolver });
  }
  const pseudoBoxExtrasOf = (node, pseudo) => {
    if (options.pseudoExtras) {
      const value = options.pseudoExtras(node, pseudo);
      if (value !== undefined) return value;
    }
    return typeof resolver.getBoxExtras === 'function' ? resolver.getBoxExtras(node, pseudo) : null;
  };
  const styleRecordV2Of = (node, pseudo) => {
    const key = pseudo === undefined ? null : pseudo;
    const row = resolver.getStyleRecordV2(node, key);
    if (!row) return row;
    if (key !== null && options.rowWrap) {
      const wrapped = options.rowWrap(node, key, row);
      if (wrapped) return wrapped;
    }
    return row;
  };
  const input = {
    root,
    styleOf: (node) => res.styles.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    textRunsProvider: options.provider,
    sideTables: res.sideTables,
    viewport: VP,
    styleRecordV2Of,
    styleRecordV2SideTables: res.sideTablesV2,
    pseudoElements: options.pseudoElements !== undefined ? options.pseudoElements : descriptors,
    pseudoBoxExtrasOf,
  };
  return { root, card, kid, hidden, resolver, res, boxes, descriptors, input, pseudoBoxExtrasOf, styleRecordV2Of };
}

function glyphRunProvider(node, ctx) {
  const q = ctx.rect;
  return {
    runs: [{
      text: node.textContent,
      rect: [q.x, q.y, q.w, q.h],
      glyphs: [
        { rect: [q.x + 2, q.y + 2, 8, 12], uvs: [0, 0, 0.5, 1], textureRef: 3 },
        { rect: [q.x + 10, q.y + 2, 8, 12], uvs: [0.5, 0, 1, 1], textureRef: 3, color: [1, 0.5, 0.25, 1] },
      ],
    }],
  };
}

// ---------------------------------------------------------------------------
// Parity vs JS buildRenderPlan
// ---------------------------------------------------------------------------

test('M315 pseudo parity: before/after box paint, z-index order, opacity and placeholder content box', () => {
  const fixture = makeFixture([
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { 'background-color': 'rgb(40, 50, 60)', width: '100px', height: '40px' } },
    { selector: '.kid', declarations: { 'background-color': 'rgb(0, 255, 0)', width: '10px', height: '10px' } },
    {
      selector: '.card::before',
      declarations: {
        content: '"x"',
        'background-color': 'rgb(255, 0, 0)',
        border: '2px solid rgb(0, 255, 0)',
        'border-radius': '6px',
        padding: '3px 4px 5px 6px',
        color: 'rgb(51, 102, 153)',
        opacity: '0.5',
        position: 'absolute',
        'z-index': '2',
      },
    },
    {
      selector: '.card::after',
      declarations: {
        content: '"none"',
        'background-color': 'rgb(0, 0, 255)',
        position: 'absolute',
        'z-index': '-1',
      },
    },
  ], {
    child: true,
    contents: {
      [`${2}:::before`]: '"x"',
    },
    pseudoBoxes: {
      '2:::before': { x: 12, y: 22, width: 30, height: 20 },
      '2:::after': { x: 50, y: 25, width: 30, height: 10 },
    },
  });
  // node ids: root 1, card 2, kid 3.
  assert.equal(fixture.card.nodeId, 2);
  assert.equal(fixture.descriptors.length, 2, 'two pseudo descriptors prepared');
  withAdapters(({ v3 }) => {
    const { out } = assertCoreParity(v3, fixture.input, 'pseudo box ordering');
    // z-index order: ::after (z=-1), real kid (z=0), ::before (z=2).
    assert.deepEqual(
      out.items.map((item) => [item.role, item.pseudo || null]),
      [
        ['background', null],
        ['background', null],
        ['background', '::after'],
        ['background', null],
        ['background', '::before'],
        ['pseudo-content', '::before'],
      ],
    );
    const beforeBox = out.items.find((item) => item.role === 'background' && item.pseudo === '::before');
    assert.equal(beforeBox.opacity, 0.5);
    assert.equal(beforeBox.color[3], 0.5);
    const placeholder = out.items.find((item) => item.role === 'pseudo-content');
    assert.equal(placeholder.placeholder, true);
    assert.equal(placeholder.text, 'x');
    // Content box = border box inset by border (2) + padding (top 3/left 6).
    assert.deepEqual(placeholder.rect, [20, 27, 16, 8]);
    assert.deepEqual(placeholder.radius, [6, 6, 6, 6]);
    assert.equal(placeholder.color[3], 0.5);
    assert.equal(placeholder.fontSize, 16);
  });
});

test('M315 pseudo parity: glyph runs, pseudo matrix, stroke, text-shadow and descriptor clipRect', () => {
  const fixture = makeFixture([
    { selector: '.card', declarations: { 'background-color': 'rgb(10, 20, 30)', width: '100px', height: '40px' } },
    {
      selector: '.card::before',
      declarations: {
        content: '"none"',
        'background-color': 'rgb(255, 0, 0)',
        transform: 'translate(10%, 5%)',
        'transform-origin': 'center',
        'box-shadow': '2px 3px 4px 1px rgba(0, 0, 0, 0.5)',
      },
    },
    {
      selector: '.card::after',
      declarations: {
        content: '"AB"',
        color: 'rgb(64, 128, 192)',
        'font-size': '16px',
        opacity: '0.8',
        'transform': 'translate(10%, 0)',
        'transform-origin': 'right 50%',
        '-webkit-text-stroke': '1px rgb(0, 0, 0)',
        'text-shadow': '1px 2px 3px rgba(255, 0, 0, 0.5)',
      },
    },
  ], {
    pseudoBoxes: {
      '2:::before': { x: 12, y: 22, width: 20, height: 10 },
      '2:::after': { x: 40, y: 40, width: 80, height: 20 },
    },
    contents: { '2:::after': '"AB"' },
    pseudoClip: {
      '2:::before': { x: 0, y: 0, width: 50, height: 50 },
    },
    provider: (node, ctx) => {
      if (node.nodeType !== 3 || node.pseudo !== '::after') return null;
      const q = ctx.rect;
      return {
        runs: [{
          text: node.textContent,
          rect: [q.x, q.y, q.w, q.h],
          glyphs: [
            { rect: [q.x + 2, q.y + 2, 8, 12], uvs: [0, 0, 0.5, 1], textureRef: 3 },
            {
              rect: [q.x + 10, q.y + 2, 8, 12],
              uvs: [0.5, 0, 1, 1],
              color: [1, 0.5, 0.25, 1],
              stroke: { width: 1, color: [0, 0, 0, 1] },
            },
          ],
        }],
      };
    },
  });
  withAdapters(({ v3, v2 }) => {
    const { out } = assertCoreParity(v3, fixture.input, 'pseudo glyph runs v3');
    assertCoreParity(v2, fixture.input, 'pseudo glyph runs v2');
    const glyphs = out.items.filter((item) => item.role === 'glyph');
    assert.equal(glyphs.length, 2);
    assert.deepEqual(glyphs.map((item) => item.pseudo), ['::after', '::after']);
    assert.equal(glyphs[0].nodeId, fixture.card.nodeId);
    assert.equal(glyphs[0].opacity, F32(0.8));
    assert.deepEqual(glyphs[1].textStroke, { width: 1, color: [0, 0, 0, F32(0.8)] });
    assert.ok(Array.isArray(glyphs[0].textShadow), 'pseudo text-shadow reattached');
    assert.deepEqual(glyphs[0].textShadow.map((layer) => [layer.x, layer.y, layer.blur, layer.color[3]]), [[1, 2, 3, F32(0.4)]]);
    // Pseudo local matrix: tx = 10% of 80 = 8; GLYPH items never carry an
    // origin (JS emitItem drops transformOrigin for GLYPH kind).
    const pseudoAfterIndex = out.items.findIndex((item) => item.role === 'glyph');
    assert.deepEqual(out.itemMatrices[pseudoAfterIndex].matrix, [1, 0, 0, 1, 8, 0]);
    assert.deepEqual(out.itemMatrices[pseudoAfterIndex].origin, [0, 0]);
    // The ::before box carries the descriptor clipRect and its % transform matrix
    // (tx = 10% * 20 = 2, ty = 5% * 10 = 0.5).
    const beforeBox = out.items.find((item) => item.role === 'background' && item.pseudo === '::before');
    assert.deepEqual(beforeBox.clipRect, [0, 0, 50, 50]);
    const beforeIndex = out.items.indexOf(beforeBox);
    assert.deepEqual(out.itemMatrices[beforeIndex].matrix, [1, 0, 0, 1, 2, 0.5]);
    assert.deepEqual(out.itemMatrices[beforeIndex].origin, [10, 5]);
  });
});

test('M315 pseudo parity: gradient box, layoutBox fallback, display:none skip and placeholder culling', () => {
  const fixture = makeFixture([
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { 'background-color': 'rgb(40, 50, 60)', width: '100px', height: '40px' } },
    { selector: '.hidden', declarations: { display: 'none', width: '5px', height: '5px' } },
    { selector: '.hidden::before', declarations: { content: '"z"', 'background-color': 'rgb(0, 255, 0)' } },
    {
      selector: '.card::before',
      declarations: {
        content: '"x"',
        background: 'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255))',
        'box-shadow': '1px 2px 3px rgb(0, 0, 0)',
      },
    },
    {
      selector: '.card::after',
      declarations: { content: '"y"', display: 'none', 'background-color': 'rgb(0, 0, 255)' },
    },
  ], {
    hiddenOrigin: true,
    contents: { '2:::before': '"x"', '2:::after': '"y"', '3:::before': '"z"' },
    pseudoBoxes: {
      // ::before has no layoutBox -> falls back to the origin card rect (10, 20, 100, 40).
      '2:::after': { x: 50, y: 25, width: 30, height: 10 },
      '3:::before': { x: 0, y: 0, width: 5, height: 5 },
    },
  });
  assert.equal(fixture.hidden.nodeId, 3);
  withAdapters(({ v3 }) => {
    const { out } = assertCoreParity(v3, fixture.input, 'pseudo gradient/fallback');
    const pseudoItems = out.items.filter((item) => item.pseudo);
    assert.ok(pseudoItems.length >= 1, 'pseudo items present');
    assert.ok(pseudoItems.every((item) => item.pseudo === '::before'), 'display:none pseudo and hidden origin pseudo skipped');
    const gradientItem = out.items.find((item) => item.role === 'gradient');
    assert.ok(gradientItem, 'legacy gradient item emitted');
    assert.equal(gradientItem.pseudo, '::before');
    assert.deepEqual(gradientItem.rect, [10, 20, 100, 40], 'layoutBox fallback to origin rect');
    const placeholder = out.items.find((item) => item.role === 'pseudo-content');
    assert.equal(placeholder.pseudo, '::before');
    assert.equal(placeholder.text, 'x');

    // Descriptor clipRect fully culling the pseudo box/placeholder emits nothing.
    const culled = makeFixture([
      { selector: '.card', declarations: { 'background-color': 'rgb(10, 20, 30)', width: '100px', height: '40px' } },
      { selector: '.card::before', declarations: { content: '"x"', 'background-color': 'rgb(255, 0, 0)' } },
    ], {
      pseudoBoxes: { '2:::before': { x: 0, y: 0, width: 20, height: 10 } },
      pseudoClip: { '2:::before': { x: 200, y: 200, width: 10, height: 10 } },
      contents: { '2:::before': '"x"' },
    });
    const culledResult = assertCoreParity(v3, culled.input, 'pseudo extra clip cull');
    assert.equal(culledResult.out.items.some((item) => item.pseudo), false, 'culled pseudo emits no items');
  });
});

test('M315 pseudo parity: per-glyph selection highlights, zero-glyph run placeholder and all-clipped glyphs', () => {
  const selectionProvider = (node, ctx) => {
    if (node.nodeType !== 3 || node.pseudo !== '::after') return null;
    const q = ctx.rect;
    return {
      runs: [{
        text: node.textContent,
        rect: [q.x, q.y, q.w, q.h],
        glyphs: [
          { rect: [q.x + 2, q.y + 2, 8, 12], uvs: [0, 0, 0.5, 1], textureRef: 3, selected: true },
          { rect: [q.x + 10, q.y + 2, 8, 12], uvs: [0.5, 0, 1, 1], textureRef: 3 },
        ],
      }],
    };
  };
  const fixture = makeFixture([
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { 'background-color': 'rgb(40, 50, 60)', width: '100px', height: '40px' } },
    { selector: '.card::after', declarations: { content: '"AB"', color: 'rgb(200, 200, 200)', 'font-size': '16px' } },
    { selector: '.card::before', declarations: { content: '"L"', color: 'rgb(255, 255, 255)' } },
  ], {
    pseudoBoxes: {
      '2:::after': { x: 40, y: 40, width: 60, height: 20 },
      '2:::before': { x: 12, y: 22, width: 20, height: 10 },
    },
    contents: { '2:::after': '"AB"', '2:::before': '"L"' },
    provider: (node, ctx) => {
      if (node.pseudo === '::before') {
        return { runs: [{ text: node.textContent, rect: [ctx.rect.x, ctx.rect.y, 20, 10], glyphs: [] }] };
      }
      return selectionProvider(node, ctx);
    },
  });
  withAdapters(({ v3 }) => {
    const { out } = assertCoreParity(v3, fixture.input, 'pseudo selection/zero-glyph');
    const selectionItems = out.items.filter((item) => item.role === 'selection');
    assert.equal(selectionItems.length, 1, 'one selection highlight for the selected glyph');
    assert.equal(selectionItems[0].pseudo, '::after');
    assert.deepEqual(selectionItems[0].color, [F32(0.2), F32(0.45), F32(0.85), F32(0.45)]);
    assert.deepEqual(out.plan.selectionHighlights.map((entry) => [entry.pseudo, entry.nodeId]), [['::after', 2]]);
    const placeholder = out.items.find((item) => item.role === 'pseudo-content');
    assert.equal(placeholder.pseudo, '::before');
    assert.equal(placeholder.text, 'L', 'zero-glyph run falls back to placeholder');

    // All glyphs clipped: JS counts run glyphs (>0) so enters the glyph branch
    // and paints nothing (no placeholder); parity keeps both arms identical.
    const clipped = makeFixture([
      { selector: '.card', declarations: { 'background-color': 'rgb(10, 20, 30)', width: '100px', height: '40px', overflow: 'hidden' } },
      { selector: '.card::before', declarations: { content: '"x"', color: 'rgb(255, 255, 255)' } },
    ], {
      pseudoBoxes: { '2:::before': { x: 0, y: 0, width: 10, height: 10 } },
      contents: { '2:::before': '"x"' },
      provider: (node) => {
        if (node.pseudo !== '::before') return null;
        return {
          runs: [{
            text: node.textContent,
            rect: [100, 100, 20, 20],
            glyphs: [{ rect: [100, 100, 20, 20], uvs: [0, 0, 1, 1], textureRef: 1 }],
          }],
        };
      },
    });
    const clippedResult = assertCoreParity(v3, clipped.input, 'pseudo clipped glyphs');
    assert.equal(clippedResult.out.items.some((item) => item.pseudo), false, 'all-clipped glyphs emit no placeholder');
  });
});

// ---------------------------------------------------------------------------
// textExtras fill gating
// ---------------------------------------------------------------------------

test('M315 pseudo textExtras: fill masked without clip:text, applied with clip:text, stroke+fill fails closed', () => {
  const makeRules = (pseudoDecls) => [
    { selector: '.card', declarations: { 'background-color': 'rgb(10, 20, 30)', width: '100px', height: '40px' } },
    { selector: '.card::before', declarations: pseudoDecls },
  ];
  const layout = { pseudoBoxes: { '2:::before': { x: 12, y: 22, width: 40, height: 20 } }, contents: { '2:::before': '"x"' } };
  withAdapters(({ v3 }) => {
    // No background-clip:text: JS ignores -webkit-text-fill-color for pseudo
    // content, so the adapter masks the textExtras fill (staged word 117 = 0).
    const masked = makeFixture(makeRules({
      content: '"x"',
      'color': 'rgb(200, 200, 200)',
      '-webkit-text-fill-color': 'rgb(1, 2, 3)',
    }), layout);
    const maskedResult = assertCoreParity(v3, masked.input, 'pseudo fill masked');
    const maskedPlaceholder = maskedResult.out.items.find((item) => item.role === 'pseudo-content');
    assert.deepEqual(maskedPlaceholder.color.map(F32), [F32(200 / 255), F32(200 / 255), F32(200 / 255), 1]);

    // With background-clip:text the JS pseudo path consumes the solid fill, so
    // the textExtras row passes through and the fill color is applied.
    const clipFill = makeFixture(makeRules({
      content: '"x"',
      'background-clip': 'text',
      '-webkit-text-fill-color': 'rgb(1, 2, 3)',
    }), layout);
    const clipResult = assertCoreParity(v3, clipFill.input, 'pseudo clip:text fill');
    const clipPlaceholder = clipResult.out.items.find((item) => item.role === 'pseudo-content');
    assert.deepEqual(clipPlaceholder.color.map(F32), [F32(1 / 255), F32(2 / 255), F32(3 / 255), 1]);

    // Stroke-only textExtras passes through and supplies the pseudo glyph stroke.
    const strokeFixture = makeFixture(makeRules({
      content: '"A"',
      'color': 'rgb(64, 128, 192)',
      'font-size': '16px',
      '-webkit-text-stroke': '2px rgb(10, 20, 30)',
    }), {
      pseudoBoxes: { '2:::before': { x: 12, y: 22, width: 40, height: 20 } },
      contents: { '2:::before': '"A"' },
      provider: (node, ctx) => {
        if (node.pseudo !== '::before') return null;
        return {
          runs: [{
            text: node.textContent,
            rect: [ctx.rect.x, ctx.rect.y, 40, 20],
            glyphs: [{ rect: [ctx.rect.x + 2, ctx.rect.y + 2, 8, 12], uvs: [0, 0, 1, 1], textureRef: 2 }],
          }],
        };
      },
    });
    const strokeResult = assertCoreParity(v3, strokeFixture.input, 'pseudo glyph stroke');
    const strokeGlyph = strokeResult.out.items.find((item) => item.role === 'glyph');
    assert.equal(strokeGlyph.pseudo, '::before');
    assert.deepEqual(strokeGlyph.textStroke, { width: 2, color: [F32(10 / 255), F32(20 / 255), F32(30 / 255), 1] });

    // Stroke + fill without clip:text cannot be split in the shared UST1
    // textExtras row -> adapter pre-scan fails closed.
    const both = makeFixture(makeRules({
      content: '"x"',
      '-webkit-text-fill-color': 'rgb(1, 2, 3)',
      '-webkit-text-stroke': '1px rgb(0, 0, 0)',
    }), layout);
    expectCoreError(
      () => v3.buildPlan(both.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT,
      (err) => err.reason === 'pseudo-text-fill-stroke' && err.nodeId === 2 && err.pseudo === '::before',
    );
  });
});

// ---------------------------------------------------------------------------
// Kernel feature codes 25..28 and adapter pre-scan fail-closed matrix
// ---------------------------------------------------------------------------

test('M315 pseudo fail-closed: kernel features 25..28 (decoration, selection, clip:text gradient, content-box unit)', () => {
  const baseRules = (extra) => [
    { selector: '.card', declarations: { 'background-color': 'rgb(10, 20, 30)', width: '100px', height: '40px' } },
    { selector: '.card::before', declarations: { content: '"x"', 'background-color': 'rgb(255, 0, 0)', ...extra } },
  ];
  const layout = { pseudoBoxes: { '2:::before': { x: 12, y: 22, width: 40, height: 20 } }, contents: { '2:::before': '"x"' } };
  withAdapters(({ v3 }) => {
    // Feature 25: pseudo content text-decoration declared (extras channel).
    const deco = makeFixture(baseRules({}), {
      ...layout,
      pseudoExtras: (node, pseudo) => (node.nodeId === 2 && pseudo === '::before'
        ? { textDecoration: { lines: ['underline'], style: 'solid' } }
        : undefined),
    });
    expectCoreError(
      () => v3.buildPlan(deco.input),
      RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
      (err) => err.feature === RENDER_PLAN_CORE_FEATURE.PSEUDO_DECORATION
        && err.featureName === 'pseudo-decoration'
        && err.nodeId === 2
        && err.stage === 'build',
    );
    // Feature 26: pseudo content selectionStyle declared (extras channel).
    const sel = makeFixture(baseRules({}), {
      ...layout,
      pseudoExtras: (node, pseudo) => (node.nodeId === 2 && pseudo === '::before'
        ? { selectionStyle: { backgroundColor: [0.2, 0.4, 0.8, 0.5], color: [1, 1, 1, 1] } }
        : undefined),
    });
    expectCoreError(
      () => v3.buildPlan(sel.input),
      RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
      (err) => err.feature === RENDER_PLAN_CORE_FEATURE.PSEUDO_SELECTION
        && err.featureName === 'pseudo-selection'
        && err.nodeId === 2,
    );
    // Feature 27: background-clip:text gradient fill for pseudo content.
    const grad = makeFixture(baseRules({
      'background-clip': 'text',
      'background-image': 'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255))',
    }), layout);
    expectCoreError(
      () => v3.buildPlan(grad.input),
      RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
      (err) => err.feature === RENDER_PLAN_CORE_FEATURE.PSEUDO_TEXT_GRADIENT
        && err.featureName === 'pseudo-text-gradient'
        && err.nodeId === 2,
    );
    // Feature 28: non-px padding unit on the pseudo style row while the
    // content box is needed.
    const padUnit = makeFixture(baseRules({}), {
      ...layout,
      rowWrap: (node, pseudo, row) => {
        if (node.nodeId !== 2 || pseudo !== '::before') return null;
        const copy = row.slice();
        copy[27] = 2; // percent padding unit
        copy[28] = f32Bits(10);
        return copy;
      },
    });
    expectCoreError(
      () => v3.buildPlan(padUnit.input),
      RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
      (err) => err.feature === RENDER_PLAN_CORE_FEATURE.PSEUDO_CONTENT_BOX_UNIT
        && err.featureName === 'pseudo-content-box-unit'
        && err.nodeId === 2,
    );
  });
});

test('M315 pseudo fail-closed: adapter pre-scan rejects unsupported pseudo styles and inputs', () => {
  const baseRules = (extra) => [
    { selector: '.card', declarations: { 'background-color': 'rgb(10, 20, 30)', width: '100px', height: '40px' } },
    { selector: '.card::before', declarations: { content: '"x"', 'background-color': 'rgb(255, 0, 0)', ...extra } },
  ];
  const layout = { pseudoBoxes: { '2:::before': { x: 12, y: 22, width: 40, height: 20 } }, contents: { '2:::before': '"x"' } };
  withAdapters(({ v3 }) => {
    // Missing pseudo StyleRecord v2 row.
    const missing = makeFixture(baseRules({}), layout);
    expectCoreError(
      () => v3.buildPlan({ ...missing.input, styleRecordV2Of: (node, pseudo) => (pseudo ? null : missing.resolver.getStyleRecordV2(node, null)) }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'missing-style-record-v2' && err.nodeId === 2 && err.pseudo === '::before',
    );
    // Outline legacy paint extras fail closed.
    const outline = makeFixture(baseRules({}), {
      ...layout,
      pseudoExtras: (node, pseudo) => (node.nodeId === 2 && pseudo === '::before' ? { outline: '1px solid rgb(255, 0, 0)' } : undefined),
    });
    expectCoreError(
      () => v3.buildPlan(outline.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_LEGACY_EXTRAS,
      (err) => err.field === 'outline' && err.nodeId === 2 && err.pseudo === '::before',
    );
    // Background image resource fails closed.
    const bgImage = makeFixture([
      { selector: '.card', declarations: { width: '100px', height: '40px' } },
      { selector: '.card::before', declarations: { content: '"x"', 'background-image': 'url(https://example.com/a.png)' } },
    ], layout);
    expectCoreError(
      () => v3.buildPlan(bgImage.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_RESOURCE,
      (err) => err.reason === 'background-image' && err.nodeId === 2,
    );
    // Animation/transition side row (word 116) with active sampling fails closed.
    const animated = makeFixture([
      { selector: '.card', declarations: { width: '100px', height: '40px' } },
      { selector: '.card::before', declarations: { content: '"x"', animation: 'spin 1s linear infinite' } },
    ], layout);
    assert.notEqual(animated.resolver.getStyleRecordV2(animated.card, '::before')[116], 0, 'pseudo row carries word 116');
    expectCoreError(
      () => v3.buildPlan({ ...animated.input, keyframesOf: () => null, animationTimeMs: 100 }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_ANIMATION,
      (err) => err.nodeId === 2 && err.pseudo === '::before' && err.feature === 'animations',
    );
    // Descriptor backgroundLayers cannot be represented when the pseudo row has word 114 = 0.
    const layers = makeFixture(baseRules({}), layout);
    const layerDescriptor = { ...layers.descriptors[0], backgroundLayers: [{ type: 'gradient', gradient: { stops: [] } }] };
    expectCoreError(
      () => v3.buildPlan({ ...layers.input, pseudoElements: [layerDescriptor] }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'background-layers-not-in-row' && err.nodeId === 2 && err.pseudo === '::before',
    );
    // Pseudo content run/glyph features without kernel row slots fail closed.
    const badRun = makeFixture(baseRules({}), {
      ...layout,
      provider: (node, ctx) => (node.pseudo === '::before'
        ? {
          runs: [{
            text: node.textContent,
            rect: [ctx.rect.x, ctx.rect.y, 40, 20],
            glyphs: [{ rect: [ctx.rect.x + 2, ctx.rect.y + 2, 8, 12], uvs: [0, 0, 1, 1], textureRef: 2, textFillColor: [1, 0, 0, 1] }],
          }],
        }
        : null),
    });
    expectCoreError(
      () => v3.buildPlan(badRun.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT,
      (err) => err.reason === 'glyph-text-fill' && err.nodeId === 2,
    );
  });
});

// ---------------------------------------------------------------------------
// Input container shapes and descriptor ordering
// ---------------------------------------------------------------------------

test('M315 pseudo input shapes: Map / pseudo-keyed record / numeric nodeId origin / ignored entries', () => {
  const rules = [
    { selector: '.card', declarations: { 'background-color': 'rgb(10, 20, 30)', width: '100px', height: '40px' } },
    { selector: '.card::before', declarations: { content: '"none"', 'background-color': 'rgb(255, 0, 0)' } },
    { selector: '.card::after', declarations: { content: '"none"', 'background-color': 'rgb(0, 0, 255)' } },
    { selector: '.kid', declarations: { 'background-color': 'rgb(0, 255, 0)', width: '10px', height: '10px' } },
  ];
  const base = makeFixture(rules, { child: true, pseudoBoxes: { '2:::before': { x: 12, y: 22, width: 20, height: 10 } } });
  const recBefore = base.resolver.resolvePseudo(base.card, '::before', { viewport: VP });
  const recAfter = base.resolver.resolvePseudo(base.card, '::after', { viewport: VP });
  withAdapters(({ v3 }) => {
    // Map keyed by origin object -> pseudo-keyed record (unknown ::marker skipped).
    const mapByNode = new Map([[base.card, {
      '::before': { style: recBefore, layoutBox: { x: 12, y: 22, width: 20, height: 10 }, content: '"x"' },
      '::after': { style: recAfter, layoutBox: { x: 50, y: 25, width: 30, height: 10 }, content: 'none' },
      '::marker': { style: recBefore, layoutBox: { x: 0, y: 0, width: 5, height: 5 }, content: '"ignored"' },
    }]]);
    const mapResult = assertCoreParity(v3, { ...base.input, pseudoElements: mapByNode }, 'pseudo Map object key');
    assert.deepEqual(
      mapResult.out.items.filter((item) => item.pseudo).map((item) => [item.role, item.pseudo]),
      [
        ['background', '::before'],
        ['pseudo-content', '::before'],
        ['background', '::after'],
      ],
    );

    // Map keyed by integer nodeId -> pseudo-keyed record.
    const mapById = new Map([[base.card.nodeId, {
      '::before': { style: recBefore, layoutBox: { x: 12, y: 22, width: 20, height: 10 }, content: '"x"' },
    }]]);
    const mapIdResult = assertCoreParity(v3, { ...base.input, pseudoElements: mapById }, 'pseudo Map nodeId key');
    assert.equal(mapIdResult.out.items.filter((item) => item.pseudo).length, 2);

    // Unknown pseudo name and out-of-tree origins are ignored like JS.
    const ignored = base.descriptors.concat([
      { originNode: base.card, pseudo: '::marker', style: recBefore, layoutBox: { x: 0, y: 0, width: 5, height: 5 }, content: '"ignored"' },
      { originNode: 9999, pseudo: '::before', style: recBefore, layoutBox: { x: 0, y: 0, width: 5, height: 5 }, content: '"ignored"' },
    ]);
    const ignoredResult = assertCoreParity(v3, { ...base.input, pseudoElements: ignored }, 'pseudo ignored descriptors');
    assert.equal(ignoredResult.out.items.filter((item) => item.pseudo).length, 2);
    assert.ok(ignoredResult.out.items
      .filter((item) => item.pseudo)
      .every((item) => item.role === 'background'), 'unknown pseudo and out-of-tree origin paint nothing');

    // Multiple descriptors per origin+pseudo sort by (order, sequence).
    const ordered = [
      { originNode: base.card, pseudo: '::before', style: recBefore, layoutBox: { x: 30, y: 30, width: 10, height: 10 }, content: '"b"', order: 5 },
      { originNode: base.card, pseudo: '::before', style: recBefore, layoutBox: { x: 12, y: 22, width: 10, height: 10 }, content: '"a"', order: 1 },
    ];
    const orderedResult = assertCoreParity(v3, { ...base.input, pseudoElements: ordered }, 'pseudo descriptor order');
    const pseudoBoxesOrdered = orderedResult.out.items.filter((item) => item.role === 'background' && item.pseudo === '::before');
    assert.deepEqual(pseudoBoxesOrdered.map((item) => item.rect), [[12, 22, 10, 10], [30, 30, 10, 10]]);
  });
});

test('M315 pseudo input shapes: resolver function pre-pass visits elements once, skips display:none, dedupes first wins', () => {
  const rules = [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { 'background-color': 'rgb(40, 50, 60)', width: '100px', height: '40px' } },
    { selector: '.kid', declarations: { 'background-color': 'rgb(0, 255, 0)', width: '10px', height: '10px' } },
    { selector: '.hidden', declarations: { display: 'none', width: '5px', height: '5px' } },
    { selector: '.card::before', declarations: { content: '"x"', 'background-color': 'rgb(255, 0, 0)' } },
    { selector: '.kid::before', declarations: { content: '"k"', 'background-color': 'rgb(0, 0, 255)' } },
  ];
  const base = makeFixture(rules, { child: true, hiddenOrigin: true });
  const recCard = base.resolver.resolvePseudo(base.card, '::before', { viewport: VP });
  const recKid = base.resolver.resolvePseudo(base.kid, '::before', { viewport: VP });
  const sharedBatch = [
    { originNode: base.card, pseudo: '::before', style: recCard, layoutBox: { x: 12, y: 22, width: 20, height: 10 }, content: '"x"' },
    { originNode: base.kid, pseudo: '::before', style: recKid, layoutBox: { x: 22, y: 32, width: 6, height: 6 }, content: '"k"' },
    // Duplicate origin+pseudo later wins nothing: first descriptor wins in JS dedupe.
    { originNode: base.card, pseudo: '::before', style: recCard, layoutBox: { x: 60, y: 60, width: 4, height: 4 }, content: '"ignored"' },
  ];
  const calls = [];
  const resolverFn = (node) => {
    calls.push(node.nodeId);
    return sharedBatch;
  };
  withAdapters(({ v3 }) => {
    const { out } = assertCoreParity(v3, { ...base.input, pseudoElements: resolverFn }, 'pseudo resolver function');
    // Visited tree elements per arm: root, card, kid (hidden display:none
    // origin is skipped, as are text nodes); each queried once. The shared
    // helper runs the JS oracle plan and the kernel plan, hence two passes.
    assert.deepEqual(calls.slice().sort((a, b) => a - b), [1, 1, 2, 2, 3, 3]);
    const beforeBoxes = out.items.filter((item) => item.role === 'background' && item.pseudo === '::before');
    assert.deepEqual(beforeBoxes.map((item) => [item.nodeId, item.rect]), [
      [2, [12, 22, 20, 10]],
      [3, [22, 32, 6, 6]],
    ]);
  });
});

test('M315 pseudo background-clip:text: non-transparent background color fails closed; gradient sources fail feature 27 regardless of fill (P1-1)', () => {
  const makeRules = (pseudoDecls) => [
    { selector: '.card', declarations: { 'background-color': 'rgb(10, 20, 30)', width: '100px', height: '40px' } },
    { selector: '.card::before', declarations: { content: '"x"', ...pseudoDecls } },
  ];
  const layout = { pseudoBoxes: { '2:::before': { x: 12, y: 22, width: 40, height: 20 } }, contents: { '2:::before': '"x"' } };
  withAdapters(({ v3 }) => {
    // JS suppresses every background paint under clip:text (background color
    // becomes a transparent border box, gradient layers are metadata-only);
    // the kernel box path cannot reproduce JS's transparent border box, so a
    // non-transparent background color fails closed (solid fill and no fill).
    for (const decls of [
      { 'background-color': 'rgb(255, 0, 0)', 'background-clip': 'text', '-webkit-text-fill-color': 'rgb(1, 2, 3)' },
      { 'background-color': 'rgb(255, 0, 0)', 'background-clip': 'text' },
    ]) {
      const fixture = makeFixture(makeRules(decls), layout);
      const jsPlan = buildRenderPlan(fixture.input);
      const jsPseudo = jsPlan.items.filter((item) => item.pseudo);
      assert.ok(jsPseudo.filter((item) => item.role !== 'pseudo-content')
        .every((item) => item.role !== 'background' && item.role !== 'gradient' && item.color[3] === 0 && item.borderWidth === 0),
      'JS emits no visible pseudo background under clip:text');
      assert.ok(jsPseudo.some((item) => item.role === 'pseudo-content'), 'JS placeholder present');
      expectCoreError(
        () => v3.buildPlan(fixture.input),
        RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT,
        (err) => err.reason === 'background-clip-text-background-color' && err.nodeId === 2 && err.pseudo === '::before',
      );
    }
    // Any gradient source under clip:text sets pseudo bit 7 (feature 27)
    // regardless of a solid or transparent text fill.
    for (const decls of [
      {
        'background-image': 'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255))',
        'background-clip': 'text',
        '-webkit-text-fill-color': 'rgb(1, 2, 3)',
      },
      {
        'background-image': 'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255))',
        'background-clip': 'text',
        '-webkit-text-fill-color': 'transparent',
      },
    ]) {
      const fixture = makeFixture(makeRules(decls), layout);
      const jsPlan = buildRenderPlan(fixture.input);
      assert.ok(jsPlan.items.filter((item) => item.pseudo)
        .every((item) => item.role !== 'gradient' && item.role !== 'background'),
      'JS emits no pseudo gradient/background item under clip:text');
      expectCoreError(
        () => v3.buildPlan(fixture.input),
        RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
        (err) => err.feature === RENDER_PLAN_CORE_FEATURE.PSEUDO_TEXT_GRADIENT
          && err.featureName === 'pseudo-text-gradient'
          && err.nodeId === 2,
      );
    }
    // Transparent background color + clip:text + solid fill stays representable.
    const transparentBg = makeFixture(makeRules({
      'background-color': 'transparent',
      'background-clip': 'text',
      '-webkit-text-fill-color': 'rgb(1, 2, 3)',
    }), layout);
    const transparentResult = assertCoreParity(v3, transparentBg.input, 'pseudo clip:text transparent bg');
    assert.equal(transparentResult.out.items.filter((item) => item.role === 'background' && item.pseudo).length, 0);
  });
});

test('M315 pseudo display:none rows skip pre-scan, providers, run staging and reattachment meta (P2-1)', () => {
  const providerCalls = [];
  const extrasCalls = [];
  const fixture = makeFixture([
    { selector: '.card', declarations: { 'background-color': 'rgb(10, 20, 30)', width: '100px', height: '40px' } },
    {
      selector: '.card::before',
      declarations: {
        content: '"x"',
        display: 'none',
        'background-image': 'url(https://example.com/a.png)',
        animation: 'spin 1s linear infinite',
      },
    },
  ], {
    pseudoBoxes: { '2:::before': { x: 12, y: 22, width: 40, height: 20 } },
    contents: { '2:::before': '"x"' },
    provider: (node) => {
      providerCalls.push(node.pseudo);
      return null;
    },
    pseudoExtras: (node, pseudo) => {
      if (node.nodeId === 2 && pseudo === '::before') {
        extrasCalls.push(pseudo);
        return { outline: '1px solid rgb(255, 0, 0)' };
      }
      return undefined;
    },
  });
  assert.notEqual(fixture.resolver.getStyleRecordV2(fixture.card, '::before')[116], 0, 'hidden pseudo row carries word 116');
  withAdapters(({ v3, v2 }) => {
    for (const adapter of [v3, v2]) {
      const input = { ...fixture.input, keyframesOf: () => null, animationTimeMs: 100 };
      providerCalls.length = 0;
      extrasCalls.length = 0;
      const out = adapter.buildPlan(input);
      assert.deepEqual(providerCalls, [], 'hidden pseudo text provider not called');
      assert.deepEqual(extrasCalls, [], 'hidden pseudo box-extras provider not called');
      const jsPlan = buildRenderPlan(input);
      assert.equal(out.items.filter((item) => item.pseudo).length, 0, 'hidden pseudo stages no items');
      assert.equal(jsPlan.items.filter((item) => item.pseudo).length, 0, 'JS skips display:none pseudo');
      assert.equal(out.itemCount, jsPlan.items.length, 'element-only item parity');
      assert.equal(out.stats.pseudoNodes, 1, 'hidden pseudo node row still staged for kernel style decode');
    }
  });
});

test('M315 pseudo duplicate same-origin+pseudo descriptors keep per-descriptor placeholder text (P2-2)', () => {
  const fixture = makeFixture([
    { selector: '.card', declarations: { 'background-color': 'rgb(10, 20, 30)', width: '100px', height: '40px' } },
    { selector: '.card::before', declarations: { content: '"none"', 'background-color': 'rgb(255, 0, 0)' } },
  ], { pseudoBoxes: {} });
  const record = fixture.resolver.resolvePseudo(fixture.card, '::before', { viewport: VP });
  const descriptors = [
    { originNode: fixture.card, pseudo: '::before', style: record, layoutBox: { x: 12, y: 22, width: 20, height: 10 }, content: '"first"', order: 0 },
    { originNode: fixture.card, pseudo: '::before', style: record, layoutBox: { x: 12, y: 22, width: 20, height: 10 }, content: '"second"', order: 1 },
  ];
  withAdapters(({ v3 }) => {
    const { out } = assertCoreParity(v3, { ...fixture.input, pseudoElements: descriptors }, 'pseudo duplicate meta');
    assert.deepEqual(out.items.filter((item) => item.role === 'pseudo-content').map((item) => item.text), ['first', 'second']);
    assert.deepEqual(out.plan.boxes.filter((box) => box.role === 'pseudo-content').map((box) => box.text), ['first', 'second']);
  });
});

test('M315 pseudo clip:text row-word guard: row 114 gradient layers and row 108 gradient refs fail closed (r2 P1-1)', () => {
  withAdapters(({ v3 }) => {
    // Multi-layer gradient background-image: v2 row carries word 114 (layers)
    // only (word 108 = 0); no pseudoBackgroundLayersOf provider wired.
    const multi = makeFixture([
      { selector: '.card', declarations: { 'background-color': 'rgb(10, 20, 30)', width: '100px', height: '40px' } },
      {
        selector: '.card::before',
        declarations: {
          content: '"x"',
          'background-image': 'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255)), linear-gradient(0deg, rgb(0, 255, 0), rgb(255, 255, 0))',
          'background-clip': 'text',
          '-webkit-text-fill-color': 'rgb(1, 2, 3)',
        },
      },
    ], {
      pseudoBoxes: { '2:::before': { x: 12, y: 22, width: 40, height: 20 } },
      contents: { '2:::before': '"x"' },
    });
    const row = multi.resolver.getStyleRecordV2(multi.card, '::before');
    assert.equal(row[108] >>> 0, 0, 'multi-layer row has word 108 = 0');
    assert.notEqual(row[114] >>> 0, 0, 'multi-layer row carries word 114 layers ref');
    assert.equal(multi.input.pseudoBackgroundLayersOf, undefined, 'provider not wired');
    const jsMulti = buildRenderPlan(multi.input);
    assert.deepEqual(jsMulti.items.filter((item) => item.pseudo).map((item) => item.role), ['pseudo-content']);
    expectCoreError(
      () => v3.buildPlan(multi.input),
      RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
      (err) => err.feature === RENDER_PLAN_CORE_FEATURE.PSEUDO_TEXT_GRADIENT
        && err.featureName === 'pseudo-text-gradient'
        && err.nodeId === 2,
    );
    // Same fixture with the provider wired also fails closed feature 27.
    expectCoreError(
      () => v3.buildPlan({
        ...multi.input,
        pseudoBackgroundLayersOf: (node, pseudo) => multi.resolver.getBackgroundLayers(node, pseudo),
      }),
      RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
      (err) => err.feature === RENDER_PLAN_CORE_FEATURE.PSEUDO_TEXT_GRADIENT && err.nodeId === 2,
    );

    // Plain-style descriptor whose resolver row carries a gradient ref: JS
    // ignores the v2 row for plain styles and emits only the placeholder.
    const plain = makeFixture([
      { selector: '.card', declarations: { width: '100px', height: '40px' } },
      {
        selector: '.card::before',
        declarations: {
          content: '"x"',
          'background-image': 'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255))',
          'background-clip': 'text',
        },
      },
    ], { pseudoBoxes: {} });
    plain.resolver.resolvePseudo(plain.card, '::before', { viewport: VP });
    const plainRow = plain.resolver.getStyleRecordV2(plain.card, '::before');
    assert.ok((plainRow[108] >>> 0) !== 0 || (plainRow[114] >>> 0) !== 0, 'plain descriptor resolver row carries a gradient ref');
    const plainInput = {
      ...plain.input,
      pseudoElements: [{
        originNode: plain.card,
        pseudo: '::before',
        style: { backgroundClip: 'text', color: [0, 0, 0, 1] },
        layoutBox: { x: 12, y: 22, width: 40, height: 20 },
        content: '"x"',
        order: 0,
      }],
    };
    const jsPlain = buildRenderPlan(plainInput);
    assert.deepEqual(jsPlain.items.filter((item) => item.pseudo).map((item) => item.role), ['pseudo-content']);
    expectCoreError(
      () => v3.buildPlan(plainInput),
      RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
      (err) => err.feature === RENDER_PLAN_CORE_FEATURE.PSEUDO_TEXT_GRADIENT && err.nodeId === 2,
    );
  });
});

test('M315 pseudo duplicate descriptors: glyph-run and clip-culled siblings do not shift placeholder text reattach (r2 P2-1)', () => {
  const base = makeFixture([
    { selector: '.card', declarations: { 'background-color': 'rgb(10, 20, 30)', width: '100px', height: '40px' } },
    { selector: '.card::before', declarations: { content: '"none"', 'background-color': 'rgb(255, 0, 0)' } },
  ], { pseudoBoxes: {} });
  const record = base.resolver.resolvePseudo(base.card, '::before', { viewport: VP });
  const box = { x: 12, y: 22, width: 20, height: 10 };
  withAdapters(({ v3 }) => {
    // First descriptor emits a glyph run (no placeholder); second emits the
    // placeholder: reattach must pick the second descriptor's text.
    const mixed = [
      {
        originNode: base.card,
        pseudo: '::before',
        style: record,
        layoutBox: box,
        content: '"first"',
        order: 0,
        runs: [{
          text: 'f',
          rect: [14, 24, 8, 12],
          glyphs: [{ rect: [14, 24, 8, 12], uvs: [0, 0, 1, 1], textureRef: 2 }],
        }],
      },
      {
        originNode: base.card,
        pseudo: '::before',
        style: record,
        layoutBox: box,
        content: '"second"',
        order: 1,
      },
    ];
    const mixedResult = assertCoreParity(v3, { ...base.input, pseudoElements: mixed }, 'pseudo duplicate mixed glyph');
    assert.equal(mixedResult.out.items.filter((item) => item.role === 'glyph').length, 1, 'first descriptor emits glyph only');
    assert.deepEqual(mixedResult.out.items.filter((item) => item.role === 'pseudo-content').map((item) => item.text), ['second']);
    assert.deepEqual(mixedResult.out.plan.boxes.filter((entry) => entry.role === 'pseudo-content').map((entry) => entry.text), ['second']);

    // First descriptor's placeholder is culled by its clipRect; the second
    // visible placeholder keeps its own text.
    const clipped = [
      {
        originNode: base.card,
        pseudo: '::before',
        style: record,
        layoutBox: box,
        content: '"first"',
        order: 0,
        clipRect: { x: 200, y: 200, width: 5, height: 5 },
      },
      {
        originNode: base.card,
        pseudo: '::before',
        style: record,
        layoutBox: box,
        content: '"second"',
        order: 1,
      },
    ];
    const clippedResult = assertCoreParity(v3, { ...base.input, pseudoElements: clipped }, 'pseudo duplicate clipped');
    assert.deepEqual(clippedResult.out.items.filter((item) => item.role === 'pseudo-content').map((item) => item.text), ['second']);
    assert.deepEqual(clippedResult.out.plan.boxes.filter((entry) => entry.role === 'pseudo-content').map((entry) => entry.text), ['second']);
  });
});

test('M315 pseudo one-axis-degenerate clipRect keeps placeholder text (r3 P2-1)', () => {
  const base = makeFixture([
    { selector: '.card', declarations: { 'background-color': 'rgb(10, 20, 30)', width: '100px', height: '40px' } },
    { selector: '.card::before', declarations: { content: '"none"', 'background-color': 'rgb(255, 0, 0)' } },
  ], { pseudoBoxes: {} });
  const record = base.resolver.resolvePseudo(base.card, '::before', { viewport: VP });
  const box = { x: 12, y: 22, width: 20, height: 10 };
  withAdapters(({ v3 }) => {
    // A clipRect collapsed on one axis (w=5,h=0) is non-culling in JS M710:
    // the placeholder paints and keeps its reattached text.
    const single = [{
      originNode: base.card,
      pseudo: '::before',
      style: record,
      layoutBox: box,
      content: '"only"',
      order: 0,
      clipRect: { x: 12, y: 22, width: 5, height: 0 },
    }];
    const singleResult = assertCoreParity(v3, { ...base.input, pseudoElements: single }, 'pseudo one-axis degenerate clip');
    assert.deepEqual(singleResult.out.items.filter((item) => item.role === 'pseudo-content').map((item) => item.text), ['only']);
    assert.deepEqual(singleResult.out.plan.boxes.filter((entry) => entry.role === 'pseudo-content').map((entry) => entry.text), ['only']);

    // Duplicate same-origin+pseudo descriptors: descriptor 1 carries the
    // one-axis-degenerate clipRect and descriptor 2 is unclipped; both
    // placeholders reattach their own text (no FIFO shift).
    const duplicate = [
      {
        originNode: base.card,
        pseudo: '::before',
        style: record,
        layoutBox: box,
        content: '"first"',
        order: 0,
        clipRect: { x: 12, y: 22, width: 5, height: 0 },
      },
      {
        originNode: base.card,
        pseudo: '::before',
        style: record,
        layoutBox: box,
        content: '"second"',
        order: 1,
      },
    ];
    const duplicateResult = assertCoreParity(v3, { ...base.input, pseudoElements: duplicate }, 'pseudo one-axis degenerate duplicate');
    assert.deepEqual(duplicateResult.out.items.filter((item) => item.role === 'pseudo-content').map((item) => item.text), ['first', 'second']);
    assert.deepEqual(duplicateResult.out.plan.boxes.filter((entry) => entry.role === 'pseudo-content').map((entry) => entry.text), ['first', 'second']);
  });
});
