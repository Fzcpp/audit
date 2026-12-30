// M368 S2d: render-plan core adapter images / inline SVG / object-fit /
// background url layer slice (kernel Cargo feature `abi-v5`, export
// feature-detection).
//
// Covers:
//   - feature detection on Core ABI 2/3 cores without the abi-v5 exports
//     (dist-v2 / dist-v3 keep `s2dAvailable: false`, IMG / SVG / background
//     resources keep failing closed with STAGING_UNSUPPORTED_RESOURCE);
//   - partial S2d export surfaces stay off; stride probes are validated
//     (resource 16 u32 / image-item 12 f32) and wrong strides fail closed
//     with STRIDE_MISMATCH;
//   - JS-oracle parity (`buildRenderPlan` + `packRenderPlan` +
//     `groupInstances` + `createDrawRenderPlan`) for the staged resource
//     table + image-item descriptor decode: IMG object-fit / object-position
//     geometry matrix (borders, node natural readback, legacy quad, missing
//     resource), inline SVG quads (subtree suppression, no-bridge /
//     missing-resource legacy walk), background url layers (single-url
//     legacy path, multi-url reverse order, mixed gradient + url, unresolved
//     metadata-only layers, all-unresolved box fallback), legacy
//     background-image resolved / placeholder / gradient precedence,
//     pseudo-element background images, resourceMap shapes, multi-node
//     ordering, packed instances / batches and drawPlan remap;
//   - resource absence fail-closed: stale resource rows are cleared across
//     builds in the persistent session, and a word-119 row without staged
//     UST1 side tables keeps kernel feature 12.
//
// The parity suite binds the committed unified core `dist-v5` (M446 default
// flip; `crates/audit-core/dist-v5/audit_core.wasm`: Core ABI 5 / caps
// 0x3fffffe, 242 exports) end-to-end; that core profile aggregates the render abi-v5
// surface (S2d 5 exports + S2e 13), so the adapter detects `s2dAvailable`
// from the real `air_core_abi_version` / `air_core_capabilities` probes.
// When dist-v5 is absent the suite falls back to the optional standalone
// abi-v5 render kernel wasm (`cargo build --offline --locked --release
// --target wasm32-unknown-unknown --features abi-v5 --manifest-path
// crates/audit-render-plan-kernel/Cargo.toml` copied to
// `out/abi-v5/audit_render_plan_kernel.wasm`, or `AUDIT_RENDER_ABI_V5_WASM`)
// behind synthetic unified-core probes (`air_core_abi_version = 3`,
// `air_core_capabilities = 0x1ffe`). Parity tests skip only when neither
// source is available.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  buildRenderPlan,
  createDrawRenderPlan,
  packRenderPlan,
  preparePseudoElements,
} from '../../src/air-runtime/render-plan.mjs';
import {
  IMAGE_ITEM_FLAG,
  IMAGE_ITEM_STRIDE_FLOATS,
  KERNEL_EXPANDED_INSTANCE_STREAM,
  RENDER_PLAN_CORE_ERROR,
  RENDER_PLAN_CORE_FEATURE,
  RENDER_PLAN_CORE_S2D_EXPORTS,
  RESOURCE_STRIDE_U32,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import {
  GradientTableBuilder,
  expandShadowSpecs,
  groupInstances,
  writeRenderInstance,
} from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const V5_WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const V5_WASM = existsSync(V5_WASM_URL) ? new Uint8Array(readFileSync(V5_WASM_URL)) : null;
const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const V2_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url)));
const ABI_V5_WASM_PATH = process.env.AUDIT_RENDER_ABI_V5_WASM
  || path.join(REPO_ROOT, 'out', 'abi-v5', 'audit_render_plan_kernel.wasm');
const S2D_SKIP = V5_WASM !== null || existsSync(ABI_V5_WASM_PATH)
  ? false
  : `no S2d-capable core wasm: committed dist-v5 missing at ${fileURLToPath(V5_WASM_URL)} and standalone abi-v5 render kernel wasm not built at ${ABI_V5_WASM_PATH} (cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v5 --manifest-path crates/audit-render-plan-kernel/Cargo.toml, copy to out/abi-v5/audit_render_plan_kernel.wasm)`;
const DIST_V5_SKIP = V5_WASM === null
  ? `committed core dist-v5 wasm not found at ${fileURLToPath(V5_WASM_URL)}`
  : false;

const VP = Object.freeze({ width: 300, height: 200 });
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
const V2_CORE = instantiate(V2_WASM);

let s2dCore = null;
function getS2dCore() {
  if (s2dCore === null) {
    if (V5_WASM !== null) {
      s2dCore = instantiate(V5_WASM);
    } else {
      const core = instantiate(new Uint8Array(readFileSync(ABI_V5_WASM_PATH)));
      s2dCore = {
        exports: {
          ...core.exports,
          air_core_abi_version: () => 3,
          air_core_capabilities: () => 0x1ffe,
        },
        memory: core.memory,
      };
    }
  }
  return s2dCore;
}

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
function link(parent, child) {
  parent.childNodes.push(child);
  child.parentNode = parent;
  return child;
}

function expectCoreError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RenderPlanCoreError, `expected RenderPlanCoreError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.name, 'RenderPlanCoreError');
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

/**
 * Resolver-backed fixture: `rules` apply to `.root` / `.card` / `.kid` and any
 * tag-based node created by `buildTree(root)`.
 */
function makeFixture(rules, options = {}) {
  nextNodeId = 1;
  const root = el('div', 'root');
  const card = el('div', options.className || 'card');
  link(root, card);
  if (options.name) card.attributes.name = options.name;
  const extra = buildNamedTree(card, options);
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(root, { viewport: VP });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: VP.width, height: VP.height }],
    [card, options.cardRect || { x: 10, y: 20, width: 100, height: 60 }],
  ]);
  if (extra.boxes) for (const [node, rect] of extra.boxes) boxes.set(node, rect);
  const layoutOf = (node) => boxes.get(node) || null;
  const input = {
    root,
    styleOf: (node) => res.styles.get(node) || null,
    layoutOf,
    viewport: VP,
    styleRecordV2Of: (node, pseudo) => {
      const key = pseudo === undefined ? null : pseudo;
      return resolver.getStyleRecordV2(node, key);
    },
    styleRecordV2SideTables: res.sideTablesV2,
  };
  if (options.sideTables !== false) input.sideTables = res.sideTables;
  if (options.pseudoElements) input.pseudoElements = options.pseudoElements;
  if (options.pseudoBoxExtrasOf) input.pseudoBoxExtrasOf = options.pseudoBoxExtrasOf;
  return { root, card, extra, resolver, res, boxes, input };
}

function buildNamedTree(card, options) {
  const extra = { boxes: null };
  if (options.buildTree) {
    const built = options.buildTree(card);
    if (built && built.boxes) extra.boxes = built.boxes;
    if (built) for (const key of Object.keys(built)) if (!(key in extra)) extra[key] = built[key];
  }
  return extra;
}

// ---------------------------------------------------------------------------
// Projections (mirror the M259 parity helpers; f32-rounded floats)
// ---------------------------------------------------------------------------

function projectItem(item) {
  const out = {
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
    textStroke: item.textStroke
      ? { width: F32(item.textStroke.width), color: item.textStroke.color.map(F32) }
      : null,
    pseudo: item.pseudo || null,
    placeholder: item.placeholder === true,
    layerIndex: item.layerIndex === undefined ? null : item.layerIndex,
    layerCount: item.layerCount === undefined ? null : item.layerCount,
    objectFit: item.objectFit === undefined ? null : item.objectFit,
    objectPosition: item.objectPosition === undefined ? null : item.objectPosition,
    contentRect: item.contentRect === undefined || item.contentRect === null ? null : item.contentRect.map(F32),
    resourceId: item.resourceId === undefined ? null : item.resourceId,
    src: item.src === undefined ? null : item.src,
  };
  return out;
}

function projectImages(images) {
  return images.map((image) => {
    const out = {
      nodeId: image.nodeId,
      itemIndex: image.itemIndex,
      rect: image.rect.map(F32),
      resourceId: image.resourceId === undefined ? null : image.resourceId,
      textureRef: image.textureRef === undefined || image.textureRef === null ? null : F32(image.textureRef),
      src: image.src === undefined ? null : image.src,
      uvRect: image.uvRect ? image.uvRect.map(F32) : null,
    };
    if (image.pseudo) out.pseudo = image.pseudo;
    if (image.objectFit !== undefined) out.objectFit = image.objectFit;
    if (image.objectPosition !== undefined) out.objectPosition = image.objectPosition;
    return out;
  });
}

function projectBackgroundLayers(entries) {
  return entries.map((entry) => {
    const out = { nodeId: entry.nodeId };
    if (entry.pseudo) out.pseudo = entry.pseudo;
    out.layerCount = entry.layerCount;
    out.layers = entry.layers.map((layer) => {
      const projected = { index: layer.index, type: layer.type, paint: layer.paint };
      if (layer.repeat !== undefined) projected.repeat = layer.repeat;
      if (layer.itemIndex !== undefined) projected.itemIndex = layer.itemIndex;
      if (layer.itemCount !== undefined) projected.itemCount = layer.itemCount;
      if (layer.reason !== undefined) projected.reason = layer.reason;
      if (layer.url !== undefined) projected.url = layer.url;
      return projected;
    });
    return out;
  });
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

// M446: dist-v5 cores carry the S2i kernel-expanded instance stream (abi-v7+).
// Its renderer repack oracle is expandShadowSpecs -> writeRenderInstance (the
// same oracle the M394 S2i suite uses); lower cores keep the 1:1 packRenderPlan
// oracle.
function repackOracle(plan) {
  const items = plan.items;
  const expansions = items.map((item) => expandShadowSpecs(item));
  let total = 0;
  for (const expansion of expansions) total += expansion.length;
  const buffer = new Float32Array(total * INSTANCE_STRIDE_FLOATS);
  const builder = new GradientTableBuilder();
  builder.seedFromTable(plan.gradTable ?? null);
  let index = 0;
  for (let i = 0; i < items.length; i += 1) {
    for (const spec of expansions[i]) {
      writeRenderInstance(buffer, index, spec, builder);
      index += 1;
    }
  }
  return { buffer, instanceCount: total };
}

function assertS2dParity(adapter, input, label) {
  const jsPlan = buildRenderPlan(input);
  const jsPacked = packRenderPlan(jsPlan);
  const out = adapter.buildPlan(input);
  const expandedStream = out.packed && out.packed.instanceStream === KERNEL_EXPANDED_INSTANCE_STREAM;
  const ref = expandedStream ? repackOracle(jsPlan) : jsPacked;
  const jsBatches = groupInstances(ref.buffer, ref.instanceCount).batches.map(normalizeBatch);
  assert.equal(out.itemCount, jsPlan.items.length, `${label}: item count`);
  assert.deepEqual(out.items.map(projectItem), jsPlan.items.map(projectItem), `${label}: item rows`);
  assert.deepEqual(projectImages(out.plan.images), projectImages(jsPlan.images), `${label}: images mirror`);
  assert.deepEqual(
    projectBackgroundLayers(out.plan.backgroundLayers),
    projectBackgroundLayers(jsPlan.backgroundLayers),
    `${label}: backgroundLayers mirror`,
  );
  assert.deepEqual(out.plan.texturePages, jsPlan.texturePages, `${label}: texturePages`);
  assert.equal(out.instanceCount, ref.instanceCount, `${label}: instance count`);
  assert.equal(out.instances.length, ref.buffer.length, `${label}: instance buffer length`);
  for (let i = 0; i < out.instances.length; i += 1) {
    assert.ok(
      Math.abs(out.instances[i] - ref.buffer[i]) <= 1e-6,
      `${label}: instance float ${i} ${out.instances[i]} != ${ref.buffer[i]}`,
    );
  }
  assert.deepEqual(out.batches, jsBatches, `${label}: batches`);
  return { out, jsPlan, jsPacked, jsBatches };
}

// ---------------------------------------------------------------------------
// 1. Feature detection (always runs; no abi-v5 artifact needed)
// ---------------------------------------------------------------------------

test('M368 S2d feature detection: dist-v2/v3 cores stay s2dAvailable=false and resources fail closed', () => {
  const v3 = createRenderPlanCoreAdapter(V3_CORE);
  const v2 = createRenderPlanCoreAdapter(V2_CORE);
  try {
    assert.equal(v3.s2dAvailable, false);
    assert.equal(v2.s2dAvailable, false);
    assert.equal(v3.requiredExports.length, 55);
    assert.equal(v2.requiredExports.length, 52);
    assert.equal(v3.describe().s2dAvailable, false);

    // Resource pre-scan stays fail-closed on a non-abi-v5 core.
    const imageBg = makeFixture([
      { selector: '.card', declarations: { 'background-image': 'url("https://example.com/a.png")' } },
    ]);
    expectCoreError(
      () => v3.buildPlan({ ...imageBg.input, resourceMap: { 'https://example.com/a.png': { page: 1 } } }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_RESOURCE,
      (err) => err.reason === 'background-image',
    );
    nextNodeId = 1;
    const rootImg = el('div', 'root');
    const img = link(rootImg, el('img', ''));
    assert.ok(img);
    expectCoreError(
      () => v3.buildPlan({
        root: rootImg,
        styleOf: () => ({ bgColor: [0, 0, 0, 0] }),
        layoutOf: () => ({ x: 0, y: 0, width: 20, height: 20 }),
        viewport: VP,
        styleRecordV2Of: () => new Uint32Array(128),
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_RESOURCE,
      (err) => err.reason === 'img',
    );
    expectCoreError(
      () => v3.buildPlan({ ...imageBg.input, svgResourceOf: (node) => (node === imageBg.card ? { key: 'svg-1' } : null) }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_RESOURCE,
      (err) => err.reason === 'svg-resource',
    );
  } finally {
    v3.dispose();
    v2.dispose();
  }
});

test('M368 S2d feature detection: partial export surfaces stay off; strides are probed fail-closed', () => {
  const base = V3_CORE.exports;
  const strideProbes = {
    air_render_resource_stride_u32: () => RESOURCE_STRIDE_U32,
    air_render_image_item_stride_floats: () => IMAGE_ITEM_STRIDE_FLOATS,
  };
  const stubFns = {
    air_render_set_resources: () => 0,
    air_render_image_item_count: () => 0,
    air_render_image_item_ptr: () => 0,
  };
  // Complete synthetic S2d surface: binding detects s2dAvailable.
  const complete = { exports: { ...base, ...strideProbes, ...stubFns }, memory: V3_CORE.memory };
  const completeAdapter = createRenderPlanCoreAdapter(complete);
  assert.equal(completeAdapter.s2dAvailable, true);
  assert.equal(completeAdapter.describe().s2dAvailable, true);
  assert.equal(completeAdapter.requiredExports.length, 55);
  completeAdapter.dispose();

  // Every single missing export keeps feature detection off.
  for (const name of RENDER_PLAN_CORE_S2D_EXPORTS) {
    const partialExports = { ...base, ...strideProbes, ...stubFns };
    delete partialExports[name];
    const adapter = createRenderPlanCoreAdapter({ exports: partialExports, memory: V3_CORE.memory });
    assert.equal(adapter.s2dAvailable, false, `missing ${name} keeps s2dAvailable false`);
    adapter.dispose();
  }

  // Wrong resource stride fails closed.
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: { ...base, ...stubFns, ...strideProbes, air_render_resource_stride_u32: () => 15 },
      memory: V3_CORE.memory,
    }),
    RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
    (err) => err.stride === 'resourceU32' && err.actual === 15 && err.expected === RESOURCE_STRIDE_U32,
  );
  // Wrong image-item stride fails closed.
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: { ...base, ...stubFns, ...strideProbes, air_render_image_item_stride_floats: () => 11 },
      memory: V3_CORE.memory,
    }),
    RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
    (err) => err.stride === 'imageItemFloats' && err.actual === 11 && err.expected === IMAGE_ITEM_STRIDE_FLOATS,
  );
  // Throwing stride probe maps to STRIDE_PROBE_FAILED.
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: {
        ...base,
        ...stubFns,
        ...strideProbes,
        air_render_resource_stride_u32: () => { throw new Error('probe boom'); },
      },
      memory: V3_CORE.memory,
    }),
    RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
    (err) => err.stride === 's2d',
  );
});

// ---------------------------------------------------------------------------
// 1b. Committed dist-v5 binding (end-to-end unified core, no synthetic probes)
// ---------------------------------------------------------------------------

test('M397/M446 S2d binding: committed dist-v5 core binds end-to-end with real probes and s2dAvailable true', { skip: DIST_V5_SKIP }, () => {
  const v5 = instantiate(V5_WASM);
  for (const name of RENDER_PLAN_CORE_S2D_EXPORTS) {
    assert.equal(typeof v5.exports[name], 'function', `dist-v5 exports ${name}`);
  }
  const adapter = createRenderPlanCoreAdapter(v5);
  try {
    assert.equal(adapter.coreAbiVersion, 5);
    assert.equal(adapter.capabilities, 0x3fffffe);
    assert.equal(adapter.abiVersion, 3);
    assert.equal(adapter.requiredExports.length, 55);
    assert.equal(adapter.handoffAvailable, true);
    assert.equal(adapter.s2dAvailable, true);
    assert.equal(adapter.s2eAvailable, true);
    assert.ok(Object.isFrozen(adapter.describe()));
    assert.deepEqual({ ...adapter.describe() }, {
      schema: 'render-plan-core/1',
      mode: 'core',
      namespace: 'render',
      abiVersion: 3,
      coreAbiVersion: 5,
      capabilities: 0x3fffffe,
      handoffAvailable: true,
      s2dAvailable: true,
      s2eAvailable: true,
      requiredExportCount: 55,
      disposed: false,
    });
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. S2d parity suite (dist-v5 end-to-end, standalone abi-v5 fallback; skips
//    only when neither source is available)
// ---------------------------------------------------------------------------

function withS2dAdapter(fn) {
  const adapter = createRenderPlanCoreAdapter(getS2dCore());
  try {
    return fn(adapter);
  } finally {
    adapter.dispose();
  }
}

test('M368 S2d parity: IMG object-fit / object-position matrix, borders, node natural fallback, legacy quad, missing resource', { skip: S2D_SKIP }, () => {
  withS2dAdapter((adapter) => {
    assert.equal(adapter.s2dAvailable, true);
    const resourceMap = {
      'a.png': { page: 65536, textureRef: 65536, naturalWidth: 80, naturalHeight: 40, src: 'a.png' },
      'sub.png': { page: 65538, textureRef: 65538, uvRect: [0.25, 0.5, 0.75, 1], naturalWidth: 40, naturalHeight: 80, src: 'sub.png' },
    };
    const cases = [
      ['contain', '50% 50%', 0, 0, 0, 0],
      ['cover', '50% 50%', 0, 0, 0, 0],
      ['none', '0px 0px', 0, 0, 0, 0],
      ['scale-down', '50% 50%', 0, 0, 0, 0],
      ['fill', '25% 75%', 0, 0, 0, 0],
      ['contain', 'left top', 10, 10, 10, 10],
      ['cover', 'center bottom', 4, 4, 4, 4],
      ['cover', '10px 20px', 2, 2, 2, 2],
      ['contain', '75% 25%', 1, 1, 1, 1],
    ];
    for (const [fit, position, bt, br, bb, bl] of cases) {
      const fixture = makeFixture([{
        selector: '.card',
        declarations: {
          'object-fit': fit,
          'object-position': position,
          'background-color': 'rgb(0, 0, 0)',
          ...(bt || br || bb || bl
            ? {
              'border-width': `${bt}px ${br}px ${bb}px ${bl}px`,
              'border-style': 'solid',
              'border-color': 'rgb(255, 0, 0)',
            }
            : {}),
        },
      }], { buildTree: () => null });
      fixture.card.tagName = 'IMG';
      fixture.card.attributes = { src: 'a.png' };
      const label = `IMG ${fit} ${position} border=${bt}`;
      const { out } = assertS2dParity(adapter, { ...fixture.input, resourceMap }, label);
      const imageItem = out.items.find((item) => item.role === 'image');
      assert.ok(imageItem, `${label}: image item emitted`);
      assert.equal(imageItem.resourceId, 'a.png', `${label}: resourceId`);
      assert.equal(imageItem.src, 'a.png', `${label}: src`);
      assert.equal(typeof imageItem.objectFit, 'string', `${label}: objectFit reattached`);
      assert.ok(Array.isArray(imageItem.contentRect), `${label}: contentRect reattached`);
      assert.equal(out.plan.images.length, 1, `${label}: images mirror`);
      assert.equal(out.plan.backgroundLayers.length, 0, `${label}: no backgroundLayers mirror`);
    }

    // Resource uvRect anchors the object-fit UV.
    {
      const fixture = makeFixture([{
        selector: '.card',
        declarations: { 'object-fit': 'cover', 'object-position': '50% 50%' },
      }], { buildTree: () => null });
      fixture.card.tagName = 'IMG';
      fixture.card.attributes = { src: 'sub.png' };
      const { out } = assertS2dParity(adapter, { ...fixture.input, resourceMap }, 'IMG atlas uvRect');
      assert.equal(out.items[0].resourceId, 'sub.png');
    }

    // Legacy full-image quad (no object-fit declaration) and node natural
    // readback fallback (resource without natural dims).
    {
      const plain = makeFixture([{ selector: '.card', declarations: { 'background-color': 'rgb(0, 0, 0)' } }], { buildTree: () => null });
      plain.card.tagName = 'IMG';
      plain.card.attributes = { src: 'a.png' };
      const { out } = assertS2dParity(adapter, { ...plain.input, resourceMap }, 'IMG legacy quad');
      assert.equal(out.items.find((item) => item.role === 'image').objectFit, undefined);

      const natural = makeFixture([{
        selector: '.card',
        declarations: { 'object-fit': 'contain', 'object-position': '50% 50%' },
      }], { buildTree: () => null });
      natural.card.tagName = 'IMG';
      natural.card.attributes = { src: 'node-natural.png' };
      natural.card.naturalWidth = 40;
      natural.card.naturalHeight = 40;
      const nodeNaturalMap = { 'node-natural.png': { page: 65539, textureRef: 65539, src: 'node-natural.png' } };
      const { out: naturalOut } = assertS2dParity(adapter, { ...natural.input, resourceMap: nodeNaturalMap }, 'IMG node natural fallback');
      const imageItem = naturalOut.items.find((item) => item.role === 'image');
      assert.equal(imageItem.objectFit, 'contain');
      assert.notEqual(Math.round(imageItem.rect[2]), 100, 'contain geometry applied from node natural size');
    }

    // Missing resource: no image item (JS and kernel both emit nothing).
    {
      const missing = makeFixture([{
        selector: '.card',
        declarations: { 'object-fit': 'cover', 'background-color': 'rgb(0, 0, 0)' },
      }], { buildTree: () => null });
      missing.card.tagName = 'IMG';
      missing.card.attributes = { src: 'missing.png' };
      const { out } = assertS2dParity(adapter, { ...missing.input, resourceMap }, 'IMG missing resource');
      assert.equal(out.items.some((item) => item.role === 'image'), false, 'no image item without a resource');
      assert.equal(out.plan.images.length, 0);
      assert.equal(out.imageItemCount, 0);
    }
  });
});

test('M368 S2d parity: inline SVG quads, subtree suppression, no-bridge / missing-resource legacy walk', { skip: S2D_SKIP }, () => {
  withS2dAdapter((adapter) => {
    const svgResourceMap = {
      'svg:k1': { page: 131072, textureRef: 131072, src: 'svg:k1' },
      'svg:k2': { page: 131073, textureRef: 131073, uvRect: [0, 0, 0.5, 1], src: 'svg:k2' },
    };
    function makeSvgFixture(childDeclarations) {
      const fixture = makeFixture([
        { selector: '.card', declarations: { 'background-color': 'rgb(1, 2, 3)' } },
        { selector: '.kid', declarations: { 'background-color': 'rgb(9, 9, 9)' } },
      ], {
        cardRect: { x: 10, y: 20, width: 24, height: 24 },
        buildTree: (card) => {
          const kid = link(card, el('div', 'kid'));
          return { kid, boxes: new Map([[kid, { x: 12, y: 22, width: 8, height: 8 }]]) };
        },
      });
      fixture.card.tagName = 'svg';
      return fixture;
    }
    {
      const fixture = makeSvgFixture();
      const { out } = assertS2dParity(adapter, {
        ...fixture.input,
        resourceMap: svgResourceMap,
        svgResourceOf: (node) => (node === fixture.card ? 'svg:k1' : null),
      }, 'SVG bridge string key');
      assert.equal(out.items.filter((item) => item.role === 'svg').length, 1);
      assert.equal(out.items.some((item) => item.role === 'background' && item.nodeId === fixture.extra.kid.nodeId), false, 'SVG subtree suppressed');
      assert.equal(out.plan.images.length, 1);
      assert.equal(out.plan.images[0].resourceId, 'svg:k1');
      assert.equal(out.plan.images[0].src, 'svg:k1');
    }
    {
      // Bridge returning an entry object ({ key } / { src }) and an
      // svgRegistry-shaped bridge both resolve the key.
      const fixture = makeSvgFixture();
      assertS2dParity(adapter, {
        ...fixture.input,
        resourceMap: svgResourceMap,
        svgResourceOf: (node) => (node === fixture.card ? { key: 'svg:k2' } : null),
      }, 'SVG bridge { key }');
      const fixture2 = makeSvgFixture();
      assertS2dParity(adapter, {
        ...fixture2.input,
        resourceMap: svgResourceMap,
        svgRegistry: { get: (node) => (node === fixture2.card ? { src: 'svg:k2' } : null) },
      }, 'SVG registry { src }');
    }
    {
      // No bridge / missing key / missing resource: legacy walk paints the
      // child box and emits no svg quad.
      const noBridge = makeSvgFixture();
      const { out: noBridgeOut } = assertS2dParity(adapter, { ...noBridge.input, resourceMap: svgResourceMap }, 'SVG no bridge');
      assert.equal(noBridgeOut.items.some((item) => item.role === 'svg'), false);
      assert.equal(noBridgeOut.items.some((item) => item.role === 'background' && item.nodeId === noBridge.extra.kid.nodeId), true, 'legacy walk keeps child');

      const missingKey = makeSvgFixture();
      assertS2dParity(adapter, {
        ...missingKey.input,
        resourceMap: svgResourceMap,
        svgResourceOf: () => 'svg:absent',
      }, 'SVG missing resource');

      const missingResource = makeSvgFixture();
      assertS2dParity(adapter, {
        ...missingResource.input,
        resourceMap: {},
        svgResourceOf: (node) => (node === missingResource.card ? 'svg:k1' : null),
      }, 'SVG resource absent');
    }
  });
});

test('M368 S2d parity: background url layers (single legacy, multi reverse, mixed gradient+url, unresolved metadata-only, all-unresolved fallback)', { skip: S2D_SKIP }, () => {
  withS2dAdapter((adapter) => {
    const resourceMap = {
      'a.png': { page: 65536, textureRef: 65536, uvRect: [0, 0, 0.5, 1], src: 'a.png' },
      'b.png': { page: 65537, textureRef: 65537, uvRect: [0.5, 0, 1, 1], src: 'b.png' },
    };
    {
      // Single gradient layer: layer path with a one-layer gradient mirror.
      const fixture = makeFixture([{
        selector: '.card',
        declarations: { 'background-image': 'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255))' },
      }], { buildTree: () => null });
      const { out } = assertS2dParity(adapter, { ...fixture.input, resourceMap }, 'BG single gradient layer');
      assert.equal(out.plan.images.length, 0);
      assert.equal(out.plan.backgroundLayers.length, 1);
      assert.equal(out.plan.backgroundLayers[0].layerCount, 1);
      assert.equal(out.plan.backgroundLayers[0].layers[0].type, 'gradient');
      assert.equal(out.items[0].role, 'gradient');
      assert.equal(out.items[0].layerIndex, undefined, 'single-layer items carry no layerMeta');
    }
    {
      const fixture = makeFixture([{ selector: '.card', declarations: { 'background-image': 'url("a.png")', 'background-color': 'rgb(16, 32, 48)' } }], { buildTree: () => null });
      const { out } = assertS2dParity(adapter, { ...fixture.input, resourceMap }, 'BG single url (legacy path)');
      assert.equal(out.items.length, 1);
      assert.equal(out.items[0].role, 'background-image');
      assert.equal(out.items[0].src, 'a.png');
      assert.equal(out.items[0].uvRect[2], 0.5);
      assert.deepEqual(out.plan.backgroundLayers, [], 'single-url legacy path keeps the mirror empty');
    }
    {
      const fixture = makeFixture([{ selector: '.card', declarations: { 'background-image': 'url("a.png"), url("b.png")', 'background-color': 'rgb(16, 32, 48)' } }], { buildTree: () => null });
      const { out } = assertS2dParity(adapter, { ...fixture.input, resourceMap }, 'BG multi url reverse order');
      assert.deepEqual(out.items.map((item) => item.role), ['background', 'background-image', 'background-image']);
      assert.deepEqual(out.items.map((item) => item.src ?? null), [null, 'b.png', 'a.png']);
      assert.equal(out.plan.backgroundLayers.length, 1);
      assert.equal(out.plan.backgroundLayers[0].layerCount, 2);
      assert.deepEqual(out.plan.backgroundLayers[0].layers.map((layer) => layer.itemIndex), [2, 1]);
      assert.deepEqual(out.plan.images.map((image) => image.src), ['b.png', 'a.png']);
    }
    {
      const fixture = makeFixture([{
        selector: '.card',
        declarations: {
          'background-image': 'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255)), url("a.png")',
          'background-color': 'rgb(16, 32, 48)',
        },
      }], { buildTree: () => null });
      const { out } = assertS2dParity(adapter, { ...fixture.input, resourceMap }, 'BG mixed gradient + url');
      assert.deepEqual(out.items.map((item) => item.role), ['background', 'background-image', 'gradient']);
      assert.equal(out.items[1].layerIndex, 1);
      assert.equal(out.items[2].layerIndex, 0);
      assert.equal(out.items[2].layerCount, 2);
      assert.deepEqual(out.plan.backgroundLayers[0].layers.map((layer) => [layer.index, layer.type, layer.paint, layer.itemIndex]), [
        [0, 'gradient', 'single', 2],
        [1, 'url', 'image', 1],
      ]);
    }
    {
      const fixture = makeFixture([{ selector: '.card', declarations: { 'background-image': 'url("a.png"), url("missing.png")', 'background-color': 'rgb(16, 32, 48)' } }], { buildTree: () => null });
      const { out } = assertS2dParity(adapter, { ...fixture.input, resourceMap }, 'BG url unresolved layer');
      assert.equal(out.items.length, 2, 'background box + resolved url layer');
      assert.equal(out.plan.backgroundLayers.length, 1);
      assert.deepEqual(out.plan.backgroundLayers[0].layers, [
        { index: 0, type: 'url', paint: 'image', itemIndex: 1, itemCount: 1 },
        { index: 1, type: 'url', paint: 'metadata-only', reason: 'resource-unresolved', url: 'missing.png' },
      ]);
      assert.equal(out.plan.images.length, 1);
    }
    {
      const fixture = makeFixture([{ selector: '.card', declarations: { 'background-image': 'url("missing-a.png"), url("missing-b.png")', 'background-color': 'rgb(1, 2, 3)' } }], { buildTree: () => null });
      const { out } = assertS2dParity(adapter, { ...fixture.input, resourceMap }, 'BG all-unresolved fallback');
      assert.equal(out.items.length, 1, 'solid background box only');
      assert.equal(out.items[0].role, 'background');
      assert.equal(out.plan.images.length, 0);
      assert.equal(out.imageItemCount, 0);
      assert.deepEqual(out.plan.backgroundLayers, []);
    }
  });
});

test('M368 S2d parity: legacy background-image resolved / placeholder / mixed gradient layer / pseudo', { skip: S2D_SKIP }, () => {
  withS2dAdapter((adapter) => {
    const resourceMap = { 'a.png': { page: 65536, textureRef: 65536, uvRect: [0.25, 0.1, 0.75, 0.9], src: 'a.png' } };
    {
      const fixture = makeFixture([{ selector: '.card', declarations: { 'background-image': 'url("a.png")', 'background-color': 'rgb(16, 32, 48)' } }], { buildTree: () => null });
      const { out } = assertS2dParity(adapter, { ...fixture.input, resourceMap }, 'legacy bg image resolved');
      assert.equal(out.items.length, 1);
      assert.equal(out.items[0].role, 'background-image');
      assert.deepEqual(out.items[0].uvRect.map(F32), [0.25, 0.10000000149011612, 0.75, 0.8999999761581421].map(F32));
      assert.equal(out.imageItems[0].flags, 0, 'resolved row, not a placeholder');
      assert.equal(out.imageItems[0].resourceRow > 0, true);
    }
    {
      // Resource absent: JS page-0 placeholder quad with the PLACEHOLDER flag.
      const fixture = makeFixture([{ selector: '.card', declarations: { 'background-image': 'url("a.png")', 'background-color': 'rgb(16, 32, 48)' } }], { buildTree: () => null });
      const { out } = assertS2dParity(adapter, { ...fixture.input, resourceMap: {} }, 'legacy bg image placeholder');
      assert.equal(out.items.length, 1);
      assert.equal(out.items[0].role, 'background-image');
      assert.equal(out.items[0].textureRef, 0);
      assert.equal(out.items[0].texOrAtlasPage, 0);
      assert.deepEqual(out.items[0].uvRect, [0, 0, 1, 1]);
      assert.equal(out.items[0].resourceId, 'a.png');
      assert.equal(out.items[0].src, 'a.png');
      assert.equal(out.imageItems[0].flags, IMAGE_ITEM_FLAG.PLACEHOLDER);
      assert.equal(out.imageItems[0].resourceRow, 0);
    }
    {
      // Mixed gradient + url layer list takes the layer path (gradient layer
      // + url layer on the same node).
      const fixture = makeFixture([{
        selector: '.card',
        declarations: {
          'background-image': 'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255)), url("a.png")',
        },
      }], { buildTree: () => null });
      const { out } = assertS2dParity(adapter, { ...fixture.input, resourceMap }, 'gradient + url layer');
      assert.equal(out.items.some((item) => item.role === 'gradient'), true);
      assert.equal(out.items.some((item) => item.role === 'background-image'), true);
    }
    {
      // Pseudo-element background image (pseudo row word 119 + layoutBox).
      nextNodeId = 1;
      const root = el('div', 'root');
      const card = link(root, el('div', 'card'));
      const resolver = new StyleResolver();
      resolver.setRules([
        { selector: '.card', declarations: { 'background-color': 'rgb(10, 10, 10)' } },
        { selector: '.card::before', declarations: { content: '""', 'background-image': 'url("a.png")', display: 'block' } },
      ]);
      const res = resolver.resolveTree(root, { viewport: VP });
      const boxes = new Map([
        [root, { x: 0, y: 0, width: VP.width, height: VP.height }],
        [card, { x: 10, y: 20, width: 100, height: 40 }],
      ]);
      const pseudoBox = { x: 10, y: 20, width: 50, height: 40 };
      const descriptors = preparePseudoElements(root, {
        getPseudoStyle: (node, pseudo) => {
          const record = resolver.resolvePseudo(node, pseudo, { viewport: VP });
          if (!record) return null;
          return { style: record, layoutBox: pseudoBox };
        },
        getPseudoContent: () => '',
      });
      const input = {
        root,
        styleOf: (node) => res.styles.get(node) || null,
        layoutOf: (node) => boxes.get(node) || null,
        viewport: VP,
        styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo === undefined ? null : pseudo),
        styleRecordV2SideTables: res.sideTablesV2,
        pseudoElements: descriptors,
        resourceMap,
      };
      const { out } = assertS2dParity(adapter, input, 'pseudo background image');
      const pseudoItem = out.items.find((item) => item.role === 'background-image' && item.pseudo === '::before');
      assert.ok(pseudoItem, 'pseudo background-image item emitted');
      assert.equal(pseudoItem.src, 'a.png');
      assert.equal(out.plan.images[0].pseudo, '::before');
    }
  });
});

test('M368 S2d parity: resourceMap shapes, multi-node ordering, packed instances / batches and drawPlan remap', { skip: S2D_SKIP }, () => {
  withS2dAdapter((adapter) => {
    const entry = { page: 65536, textureRef: 65536, src: 'a.png' };
    function bgFixture(resourceMap) {
      const fixture = makeFixture([{ selector: '.card', declarations: { 'background-image': 'url("a.png")' } }], { buildTree: () => null });
      return { ...fixture.input, resourceMap };
    }
    for (const [label, resourceMap] of [
      ['Map', new Map([['a.png', entry]])],
      ['array', [null, entry]],
      ['bySrc', { bySrc: { 'a.png': entry } }],
      ['get()', { get: (key) => (key === 'a.png' ? entry : null) }],
      ['string entry', { 'a.png': 'a.png' }],
    ]) {
      const { out } = assertS2dParity(adapter, bgFixture(resourceMap), `resourceMap ${label}`);
      assert.equal(out.items[0].src, 'a.png');
    }

    // Multi-node ordering of images / backgroundLayers mirrors.
    {
      const fixture = makeFixture([
        { selector: '.a', declarations: { 'background-image': 'url("a.png")' } },
        { selector: '.b', declarations: { 'background-image': 'url("b.png")' } },
      ], {
        className: 'a',
        buildTree: (card) => {
          const second = link(card, el('div', 'b'));
          return { second, boxes: new Map([[second, { x: 60, y: 0, width: 50, height: 50 }]]) };
        },
      });
      const multiMap = {
        'a.png': { page: 65536, textureRef: 65536, src: 'a.png' },
        'b.png': { page: 65537, textureRef: 65537, src: 'b.png' },
      };
      const { out } = assertS2dParity(adapter, { ...fixture.input, resourceMap: multiMap }, 'multi-node ordering');
      assert.deepEqual(out.plan.images.map((image) => [image.nodeId, image.src]), [
        [fixture.card.nodeId, 'a.png'],
        [fixture.extra.second.nodeId, 'b.png'],
      ]);
    }

    // Non-identity draw map (filter composite item): drawPlan remaps
    // images[].itemIndex like the JS draw view.
    {
      const fixture = makeFixture([{
        selector: '.card',
        declarations: { 'background-image': 'url("a.png")', filter: 'blur(2px)' },
      }], { buildTree: () => null });
      const input = { ...fixture.input, resourceMap: { 'a.png': { page: 65536, textureRef: 65536, src: 'a.png' } } };
      const { out, jsPlan } = assertS2dParity(adapter, input, 'drawPlan remap filter + image');
      const jsDraw = createDrawRenderPlan(jsPlan);
      assert.equal(out.drawItemCount, jsDraw.items.length);
      assert.deepEqual(out.drawPlan.items.map(projectItem), jsDraw.items.map(projectItem), 'drawPlan items');
      assert.deepEqual(projectImages(out.drawPlan.images), projectImages(jsDraw.images), 'drawPlan images remap');
      assert.deepEqual(
        projectBackgroundLayers(out.drawPlan.backgroundLayers),
        projectBackgroundLayers(jsDraw.backgroundLayers),
        'drawPlan backgroundLayers remap',
      );
    }
  });
});

test('M368 S2d resource absence fail-closed: stale rows cleared across builds; word 119 without UST1 keeps feature 12', { skip: S2D_SKIP }, () => {
  withS2dAdapter((adapter) => {
    const fixture = makeFixture([{ selector: '.card', declarations: { 'background-image': 'url("a.png")' } }], { buildTree: () => null });
    const withResource = adapter.buildPlan({
      ...fixture.input,
      resourceMap: { 'a.png': { page: 65536, textureRef: 65536, src: 'a.png' } },
    });
    assert.equal(withResource.items[0].textureRef, 65536);
    assert.equal(withResource.imageItems[0].flags, 0);
    // Same adapter session, next build has no resourceMap: the previous
    // build's staged resource rows must be cleared (placeholder page-0 quad,
    // not a stale resolved row).
    const withoutResource = adapter.buildPlan({ ...fixture.input, resourceMap: null });
    assert.equal(withoutResource.items[0].textureRef, 0);
    assert.equal(withoutResource.items[0].texOrAtlasPage, 0);
    assert.equal(withoutResource.imageItems[0].flags, IMAGE_ITEM_FLAG.PLACEHOLDER);
    assert.equal(withoutResource.imageItems[0].resourceRow, 0);
    assert.equal(withoutResource.plan.images[0].src, 'a.png');

    // A residual legacy record-slot background-image ref with no word-119
    // images row fails closed (the kernel only consumes the v2 row; JS would
    // still resolve the legacy side ref).
    nextNodeId = 1;
    const legacyRoot = el('div', 'root');
    const legacyRow = new Uint32Array(128);
    legacyRow[1] = 2;
    legacyRow[92] = 0x3f800000;
    expectCoreError(
      () => adapter.buildPlan({
        root: legacyRoot,
        styleOf: () => ({ bgColor: [0, 0, 0, 1], bgImageResId: 7 }),
        layoutOf: () => ({ x: 0, y: 0, width: 50, height: 50 }),
        viewport: VP,
        styleRecordV2Of: () => legacyRow,
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'background-image-not-in-row' && err.nodeId === legacyRoot.nodeId,
    );

    // Word 119 with no staged UST1 side tables keeps kernel feature 12.
    nextNodeId = 1;
    const root = el('div', 'root');
    const row = new Uint32Array(128);
    row[1] = 2;
    row[92] = 0x3f800000;
    row[119] = 1;
    expectCoreError(
      () => adapter.buildPlan({
        root,
        styleOf: () => ({ bgColor: [0.2, 0.3, 0.4, 1] }),
        layoutOf: () => ({ x: 0, y: 0, width: 50, height: 50 }),
        viewport: VP,
        styleRecordV2Of: () => row,
      }),
      RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
      (err) => err.feature === RENDER_PLAN_CORE_FEATURE.IMAGES && err.nodeId === root.nodeId,
    );
  });
});
