// M383 (W3.5 S5): render-plan-core v2-only staging tests.
//
// `preparePlanInput` accepts v2-only inputs: `styleOf` may be omitted or
// return null when a StyleRecord v2 provider (`styleRecordV2Of` /
// `getStyleRecordV2`) supplies the 128-word rows, and the walk normalizes from
// the v2 row + side tables alone (`normalizeStyle(null, ..., { words, tables })`).
// Covers:
//   - adapter plan parity vs JS render-plan for v2-only inputs (styleOf null /
//     omitted / returning the v2 row) on real StyleResolver fixtures
//     (background/border/radius/opacity/z-index, box-shadow, transform+origin,
//     gradient, clip-path, text runs) with the dist-v3 core and the dist-v4
//     (abi-v4) core when present;
//   - kernel-decoded side tables carrying the 0-based string pools
//     (`resources` / `fontFamilies` / `keyframes` / `properties`) pack to UST1
//     identically to the plain 12-array container;
//   - kernel style resolver facade (`styleKernelMode='kernel'` engine) rows +
//     decoded side tables staged through the adapter (renderPlanMode='kernel')
//     yield the same plan items as JS render-plan;
//   - real assembly `styleKernelMode='kernel'` + `renderPlanMode='kernel'`
//     fixtures draw the same plan items as the JS assembly;
//   - fail-closed negatives: missing styleOf + v2 provider, rejected v2
//     row/ref normalization (no silent default style), existing pre-scan gates
//     (resources / animation word 116 / clip-path descendant backgroundLayers
//     row / text run fill) kept on v2-only inputs.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { getStyleRecordV2Interner } from '../../src/air-style/style-record-v2-emit.mjs';
import { buildRenderPlan, packRenderPlan } from '../../src/air-runtime/render-plan.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { SIDE_TABLE_KIND } from '../../src/air-contracts/style-side-tables-core.mjs';

// The air-runtime source-scan gate restricts static test imports to node: and
// ../../src/<module>/ specifiers, so the offline rule baker is loaded through
// dynamic import() (same pattern as dirty-incremental-frame.test.mjs).
const { bakeCssTextsToPrecompiledTable } = await import('../../tools/air-compiler/bake-rules.mjs');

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

const V3_CORE = instantiate(new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)),
));
const V4_WASM_PATH = new URL('../../crates/audit-core/dist-v4/audit_core.wasm', import.meta.url);
const V4_CORE = fs.existsSync(V4_WASM_PATH) ? instantiate(new Uint8Array(fs.readFileSync(V4_WASM_PATH))) : null;
const STYLE_KERNEL_WASM = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-style-kernel/dist/audit_style_kernel.wasm', import.meta.url)),
);

function cores() {
  return V4_CORE === null ? [['v3', V3_CORE]] : [['v3', V3_CORE], ['v4', V4_CORE]];
}

let nextId = 1;
function resetIds() {
  nextId = 1;
}
function el(tag, cls) {
  return {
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
  };
}
function textNode(text) {
  return {
    nodeType: 3,
    nodeId: nextId++,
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

const TEXT_PROVIDER = () => ({
  runs: [{
    text: 'Hi',
    rect: [12, 24, 60, 16],
    color: [1, 1, 1, 1],
    glyphs: [
      { rect: [12, 24, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
      { rect: [22, 24, 10, 12], uvs: [0.5, 0, 1, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
    ],
  }],
});

function buildFixture() {
  resetIds();
  const root = el('div', 'root');
  const card = el('div', 'card');
  const gradient = el('div', 'gr');
  const text = textNode('Hi');
  root.childNodes.push(card, gradient);
  card.parentNode = root;
  gradient.parentNode = root;
  card.childNodes.push(text);
  text.parentNode = card;
  const rules = [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgba(200, 100, 50, 0.5)',
        border: '2px solid rgb(10, 20, 30)',
        'border-radius': '6px 4px 3px 2px',
        opacity: '0.8',
        'z-index': '3',
        'box-shadow': '2px 3px 4px 1px rgba(0, 0, 0, 0.5)',
        transform: 'translate(10px, 20px) rotate(30deg)',
        'transform-origin': '25% 75%',
        'font-family': '"Arial", sans-serif',
      },
    },
    {
      selector: '.gr',
      declarations: {
        width: '60px',
        height: '30px',
        'background-image': 'linear-gradient(90deg, rgb(255, 0, 0) 0%, rgb(0, 0, 255) 100%)',
      },
    },
  ];
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(root, { viewport: VP });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
    [gradient, { x: 10, y: 70, width: 60, height: 30 }],
    [text, { x: 12, y: 24, width: 60, height: 16 }],
  ]);
  const layoutOf = (node) => boxes.get(node) || null;
  const mixedInput = {
    root,
    layoutOf,
    viewport: VP,
    textRunsProvider: TEXT_PROVIDER,
    styleOf: (node) => res.styles.get(node) || null,
    styleRecordV2Of: (node) => res.stylesV2.get(node) || null,
    styleRecordV2SideTables: res.sideTablesV2,
  };
  const v2OnlyInput = {
    root,
    layoutOf,
    viewport: VP,
    textRunsProvider: TEXT_PROVIDER,
    styleOf: () => null,
    styleRecordV2Of: (node) => res.stylesV2.get(node) || null,
    styleRecordV2SideTables: res.sideTablesV2,
  };
  return { root, card, gradient, text, resolver, res, boxes, layoutOf, mixedInput, v2OnlyInput };
}

function projectItem(item) {
  return {
    kind: Math.round(item.kind),
    role: item.role,
    nodeId: Math.round(item.nodeId),
    rect: item.rect.map(F32),
    radius: item.radius.map(F32),
    color: item.color.map(F32),
    borderColor: item.borderColor.map(F32),
    borderWidth: F32(item.borderWidth),
    opacity: F32(item.opacity),
    flags: (item.flags || 0) & ~128,
    textureRef: item.textureRef === null || item.textureRef === undefined ? null : F32(item.textureRef),
    uvRect: item.uvRect ? item.uvRect.map(F32) : null,
    extra: item.extra ? item.extra.map(F32) : null,
  };
}

function expectCoreError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RenderPlanCoreError, `expected RenderPlanCoreError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

function assertInstanceParity(out, jsPlan, label) {
  const jsPacked = packRenderPlan(jsPlan);
  assert.equal(out.instanceCount, jsPacked.instanceCount, `${label}: instanceCount`);
  assert.equal(out.instances.length, jsPacked.buffer.length, `${label}: instance buffer length`);
  for (let i = 0; i < out.instances.length; i += 1) {
    assert.ok(Math.abs(out.instances[i] - jsPacked.buffer[i]) <= 1e-6, `${label}: instance float ${i} ${out.instances[i]} != ${jsPacked.buffer[i]}`);
  }
}

// ---------------------------------------------------------------------------
// 1. v2-only provider inputs: adapter parity vs JS render-plan
// ---------------------------------------------------------------------------

test('M383 v2-only staging: styleOf null / omitted / v2 row match JS render-plan (dist-v3 + dist-v4)', () => {
  const fixture = buildFixture();
  const jsPlan = buildRenderPlan(fixture.mixedInput);
  const jsV2OnlyPlan = buildRenderPlan(fixture.v2OnlyInput);
  assert.equal(jsV2OnlyPlan.items.length, jsPlan.items.length, 'JS v2-only plan item count matches mixed oracle');
  assert.deepEqual(jsV2OnlyPlan.items.map(projectItem), jsPlan.items.map(projectItem), 'JS v2-only plan items match mixed oracle');
  assert.ok(jsPlan.items.length >= 5, `fixture plan has items (saw ${jsPlan.items.length})`);

  for (const [label, core] of cores()) {
    const adapter = createRenderPlanCoreAdapter(core);
    try {
      assert.equal(adapter.coreAbiVersion, label === 'v4' ? 4 : 3, `${label}: core ABI version`);
      const variants = [
        ['styleOf-null', fixture.v2OnlyInput],
        ['styleOf-omitted', { ...fixture.v2OnlyInput, styleOf: undefined }],
        ['styleOf-v2-row', { ...fixture.v2OnlyInput, styleOf: (node) => fixture.res.stylesV2.get(node) || null }],
      ];
      for (const [vlabel, input] of variants) {
        const out = adapter.buildPlan(input);
        assert.equal(out.itemCount, jsPlan.items.length, `${label}/${vlabel}: item count`);
        assert.deepEqual(out.items.map(projectItem), jsPlan.items.map(projectItem), `${label}/${vlabel}: plan items`);
        assertInstanceParity(out, jsPlan, `${label}/${vlabel}`);
        assert.ok(out.stats.v2OnlyRows > 0, `${label}/${vlabel}: v2-only rows counted (${out.stats.v2OnlyRows})`);
      }
      // getStyleRecordV2 alias is accepted as the v2 provider too.
      const aliasOut = adapter.buildPlan({
        ...fixture.v2OnlyInput,
        styleOf: undefined,
        styleRecordV2Of: undefined,
        getStyleRecordV2: (node) => fixture.res.stylesV2.get(node) || null,
      });
      assert.equal(aliasOut.itemCount, jsPlan.items.length, `${label}: getStyleRecordV2 alias item count`);
      assert.deepEqual(aliasOut.items.map(projectItem), jsPlan.items.map(projectItem), `${label}: getStyleRecordV2 alias items`);
    } finally {
      adapter.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Kernel-decoded side tables (0-based string pools) pack like plain tables
// ---------------------------------------------------------------------------

function pool0FromInterner(map) {
  const out = [];
  if (map instanceof Map) {
    for (const [text, id] of map) {
      if (typeof text === 'string' && Number.isInteger(id) && id > 0) out[id - 1] = text;
    }
  }
  return out;
}

test('M383 v2-only staging: kernel-decoded side tables with string pools pack identically to plain tables', () => {
  const fixture = buildFixture();
  const interner = getStyleRecordV2Interner(fixture.res.sideTablesV2);
  const kernelTables = {
    ...fixture.res.sideTablesV2,
    resources: pool0FromInterner(interner.resources),
    fontFamilies: pool0FromInterner(interner.fontFamilies),
    keyframes: pool0FromInterner(interner.keyframes),
    properties: pool0FromInterner(interner.properties),
  };
  assert.ok(kernelTables.fontFamilies.length > 0, 'fixture populates the fontFamilies pool');
  assert.equal(kernelTables.fontFamilies[0], '"Arial", sans-serif', 'kernel pool is 0-based (id 1 at index 0)');
  // The decoded container carries the 12 typed table arrays plus pool fields.
  for (const kind of SIDE_TABLE_KIND) assert.ok(Array.isArray(kernelTables[kind]), `kernel table ${kind}`);

  const jsPlan = buildRenderPlan(fixture.mixedInput);
  for (const [label, core] of cores()) {
    const adapter = createRenderPlanCoreAdapter(core);
    try {
      const plain = adapter.buildPlan({ ...fixture.v2OnlyInput, styleRecordV2SideTables: fixture.res.sideTablesV2 });
      const pooled = adapter.buildPlan({ ...fixture.v2OnlyInput, styleRecordV2SideTables: kernelTables });
      assert.equal(pooled.itemCount, plain.itemCount, `${label}: pooled item count`);
      assert.deepEqual(pooled.items.map(projectItem), plain.items.map(projectItem), `${label}: pooled items equal plain items`);
      assert.deepEqual(Array.from(pooled.instances), Array.from(plain.instances), `${label}: pooled instances equal plain instances`);
      assert.equal(pooled.stats.sideTableWords, plain.stats.sideTableWords, `${label}: UST1 word count`);
      assert.deepEqual(pooled.items.map(projectItem), jsPlan.items.map(projectItem), `${label}: pooled items equal JS plan`);
    } finally {
      adapter.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// 3. Kernel style resolver (styleKernelMode='kernel') + adapter v2-only staging
// ---------------------------------------------------------------------------

test('M383 kernel style resolver rows + decoded side tables stage to the JS render-plan items', () => {
  resetIds();
  const root = el('div', 'root');
  const box = el('div', 'box');
  const shadow = el('div', 'sh');
  const gradient = el('div', 'gr');
  root.childNodes.push(box, shadow, gradient);
  for (const child of [box, shadow, gradient]) child.parentNode = root;
  const cssTexts = [
    '.root { background-color: rgb(10, 20, 30); }',
    '.box { width: 120px; height: 40px; background: #ff0000; border: 2px solid #00ff00; border-radius: 6px; opacity: 0.8; }',
    '.sh { width: 50px; height: 20px; background: #010203; box-shadow: 2px 3px 4px 1px rgba(0, 0, 0, 0.5); }',
    '.gr { width: 60px; height: 30px; background-image: linear-gradient(90deg, rgb(255, 0, 0) 0%, rgb(0, 0, 255) 100%); }',
  ];
  const baked = bakeCssTextsToPrecompiledTable(cssTexts);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [box, { x: 10, y: 20, width: 120, height: 40 }],
    [shadow, { x: 10, y: 70, width: 50, height: 20 }],
    [gradient, { x: 10, y: 100, width: 60, height: 30 }],
  ]);
  const layoutOf = (node) => boxes.get(node) || null;

  // JS render-plan oracle (v1 styleOf + v2 provider rows from StyleResolver).
  const jsResolver = new StyleResolver();
  jsResolver.setRules(baked.table.rules);
  const jsRes = jsResolver.resolveTree(root, { viewport: VP });
  const jsPlan = buildRenderPlan({
    root,
    layoutOf,
    viewport: VP,
    styleOf: (node) => jsRes.styles.get(node) || null,
    styleRecordV2Of: (node) => jsRes.stylesV2.get(node) || null,
    styleRecordV2SideTables: jsRes.sideTablesV2,
  });
  assert.ok(jsPlan.items.length >= 4, `JS oracle plan items (saw ${jsPlan.items.length})`);

  // Kernel style resolver facade (the styleKernelMode='kernel' engine).
  const facade = createStyleKernelResolver({
    wasmBytes: STYLE_KERNEL_WASM,
    precompiledRules: baked.bytes,
  });
  try {
    const kernelRes = facade.resolveTree(root, { viewport: VP });
    assert.equal(kernelRes.styles, null, 'kernel mode emits no v1 styles map');
    assert.ok(kernelRes.stylesV2 instanceof Map && kernelRes.stylesV2.size > 0, 'kernel mode emits v2 rows');
    assert.ok(Array.isArray(kernelRes.sideTablesV2.fontFamilies), 'kernel side tables carry decoded pools');
    for (const [label, core] of cores()) {
      const adapter = createRenderPlanCoreAdapter(core);
      try {
        for (const [vlabel, styleOf] of [
          ['styleOf-null', () => null],
          ['styleOf-omitted', undefined],
          ['styleOf-v2-row', (node) => kernelRes.stylesV2.get(node) || null],
        ]) {
          const out = adapter.buildPlan({
            root,
            layoutOf,
            viewport: VP,
            ...(styleOf === undefined ? {} : { styleOf }),
            styleRecordV2Of: (node) => kernelRes.stylesV2.get(node) || null,
            styleRecordV2SideTables: kernelRes.sideTablesV2,
          });
          assert.equal(out.itemCount, jsPlan.items.length, `${label}/${vlabel}: item count`);
          assert.deepEqual(out.items.map(projectItem), jsPlan.items.map(projectItem), `${label}/${vlabel}: plan items`);
          assertInstanceParity(out, jsPlan, `${label}/${vlabel}`);
          assert.ok(out.stats.v2OnlyRows > 0, `${label}/${vlabel}: v2-only rows counted`);
        }
      } finally {
        adapter.dispose();
      }
    }
  } finally {
    facade.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Real assembly: styleKernelMode='kernel' + renderPlanMode='kernel'
// ---------------------------------------------------------------------------

// Inline mock GL / fake platform (same shapes as air-assembly/helpers.mjs) so
// the air-runtime source-scan import allowlist stays untouched.
const ASSEMBLY_VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });

function createMockGL2() {
  const state = { draws: [], enabledCaps: new Set(), colorMask: [true, true, true, true], stencilMask: 0xff, stencilFunc: { func: 0x0207, ref: 0, mask: 0xff }, stencilOp: { sfail: 0x1e00, dpfail: 0x1e00, dppass: 0x1e00 } };
  let nextIdGl = 1;
  const makeHandle = (kind) => ({ __mockGlObject: true, kind, id: nextIdGl++ });
  const constants = {
    DEPTH_TEST: 0x0b71, CULL_FACE: 0x0b44, SCISSOR_TEST: 0x0c11, STENCIL_TEST: 0x0b90,
    BLEND: 0x0be2, ONE: 1, ZERO: 0, SRC_ALPHA: 0x0302, ONE_MINUS_SRC_ALPHA: 0x0303,
    FUNC_ADD: 0x8006, COLOR_BUFFER_BIT: 0x4000, DEPTH_BUFFER_BIT: 0x0100,
    BLEND_COLOR: 0x8005, COLOR_CLEAR_VALUE: 0x0c22, CULL_FACE_MODE: 0x0b45, FRONT_FACE: 0x0b46,
    DEPTH_FUNC: 0x0b74, DEPTH_WRITEMASK: 0x0b72, BACK: 0x0405, CCW: 0x0900, LESS: 0x0201,
    ARRAY_BUFFER: 0x8892, ELEMENT_ARRAY_BUFFER: 0x8893, STATIC_DRAW: 0x88e4, DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406, UNSIGNED_BYTE: 0x1401, TRIANGLES: 0x0004, TRIANGLE_STRIP: 0x0005,
    VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1, TEXTURE0: 0x84c0, TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803, NEAREST: 0x2600, LINEAR: 0x2601,
    NEAREST_MIPMAP_NEAREST: 0x2700, LINEAR_MIPMAP_NEAREST: 0x2701,
    NEAREST_MIPMAP_LINEAR: 0x2702, LINEAR_MIPMAP_LINEAR: 0x2703,
    CLAMP_TO_EDGE: 0x812f, REPEAT: 0x2901, MIRRORED_REPEAT: 0x8370,
    RGBA: 0x1908, RGBA8: 0x8058, RGBA32F: 0x8814, R8: 0x8229, RED: 0x1903,
    SRGB8: 0x8c41, SRGB8_ALPHA8: 0x8c43, MAX_TEXTURE_SIZE: 0x0d33,
    VERTEX_ARRAY_BINDING: 0x85b5, ARRAY_BUFFER_BINDING: 0x8894, ACTIVE_TEXTURE: 0x84e0,
    TEXTURE_BINDING_2D: 0x8069, CURRENT_PROGRAM: 0x8b8d, VIEWPORT: 0x0ba2,
    COLOR_WRITEMASK: 0x0c23, BLEND_SRC_RGB: 0x80c9, BLEND_DST_RGB: 0x80c8,
    BLEND_SRC_ALPHA: 0x80cb, BLEND_DST_ALPHA: 0x80ca, BLEND_EQUATION_RGB: 0x8009,
    BLEND_EQUATION_ALPHA: 0x883d, SCISSOR_BOX: 0x0c10,
    STENCIL_VALUE_MASK: 0x0b93, STENCIL_REF: 0x0b97, STENCIL_FUNC: 0x0b92,
    STENCIL_FAIL: 0x0b94, STENCIL_PASS_DEPTH_FAIL: 0x0b95, STENCIL_PASS_DEPTH_PASS: 0x0b96,
    STENCIL_WRITEMASK: 0x0b98, EQUAL: 0x0202, ALWAYS: 0x0207, KEEP: 0x1e00, INVERT: 0x150a, REPLACE: 0x1e01,
    UNPACK_ALIGNMENT: 0x0cf5, UNPACK_FLIP_Y_WEBGL: 0x9240, UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    UNPACK_SKIP_PIXELS: 0x9248, UNPACK_SKIP_ROWS: 0x924c,
    FRAMEBUFFER: 0x8d40, DRAW_FRAMEBUFFER: 0x8ca9, READ_FRAMEBUFFER: 0x8ca8,
    FRAMEBUFFER_BINDING: 0x8ca6, DRAW_FRAMEBUFFER_BINDING: 0x8ca6, READ_FRAMEBUFFER_BINDING: 0x8ca8,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
  };
  return {
    ...constants,
    state,
    drawingBufferWidth: ASSEMBLY_VIEWPORT.width,
    drawingBufferHeight: ASSEMBLY_VIEWPORT.height,
    createVertexArray: () => makeHandle('VertexArray'),
    bindVertexArray: () => {},
    deleteVertexArray: () => {},
    createBuffer: () => makeHandle('Buffer'),
    bindBuffer: () => {},
    deleteBuffer: () => {},
    bufferData: () => {},
    bufferSubData: () => {},
    enableVertexAttribArray: () => {},
    disableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribDivisor: () => {},
    drawArrays: (mode, first, count) => { state.draws.push({ type: 'drawArrays', mode, first, count, instances: 1 }); },
    drawArraysInstanced: (mode, first, count, instanceCount) => {
      state.draws.push({ type: 'drawArraysInstanced', mode, first, count, instances: instanceCount });
    },
    createShader: (type) => makeHandle('Shader', type),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => {},
    createProgram: () => makeHandle('Program'),
    attachShader: () => {},
    detachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    deleteProgram: () => {},
    useProgram: () => {},
    getUniformLocation: (program, name) => ({ __mockUniform: true, name }),
    uniform1i: () => {},
    uniform1f: () => {},
    uniform2f: () => {},
    uniform3f: () => {},
    uniform4f: () => {},
    viewport: () => {},
    clearColor: () => {},
    clear: () => {},
    enable: (cap) => state.enabledCaps.add(cap),
    disable: (cap) => state.enabledCaps.delete(cap),
    isEnabled: (cap) => state.enabledCaps.has(cap),
    blendFunc: () => {},
    blendFuncSeparate: () => {},
    blendEquation: () => {},
    blendEquationSeparate: () => {},
    colorMask: (r, g, b, a) => { state.colorMask = [Boolean(r), Boolean(g), Boolean(b), Boolean(a)]; },
    stencilMask: (mask) => { state.stencilMask = Number(mask) & 0xff; },
    stencilFunc: (func, ref, mask) => { state.stencilFunc = { func, ref: Number(ref) & 0xff, mask: Number(mask) & 0xff }; },
    stencilOp: (sfail, dpfail, dppass) => { state.stencilOp = { sfail, dpfail, dppass }; },
    scissor: () => {},
    activeTexture: () => {},
    bindTexture: () => {},
    createTexture: () => makeHandle('Texture'),
    deleteTexture: () => {},
    texStorage2D: () => {},
    texSubImage2D: () => {},
    texParameteri: () => {},
    pixelStorei: () => {},
    bindFramebuffer: () => {},
    createFramebuffer: () => makeHandle('Framebuffer'),
    deleteFramebuffer: () => {},
    checkFramebufferStatus: () => constants.FRAMEBUFFER_COMPLETE,
    framebufferTexture2D: () => {},
    getError: () => 0,
    getParameter: (pname) => {
      switch (pname) {
        case constants.COLOR_CLEAR_VALUE: return [0, 0, 0, 0];
        case constants.CULL_FACE_MODE: return constants.BACK;
        case constants.FRONT_FACE: return constants.CCW;
        case constants.DEPTH_FUNC: return constants.LESS;
        case constants.DEPTH_WRITEMASK: return true;
        case constants.VIEWPORT: return [0, 0, ASSEMBLY_VIEWPORT.width, ASSEMBLY_VIEWPORT.height];
        case constants.COLOR_WRITEMASK: return state.colorMask.slice();
        case constants.ACTIVE_TEXTURE: return constants.TEXTURE0;
        case constants.MAX_TEXTURE_SIZE: return 4096;
        case constants.UNPACK_ALIGNMENT: return 4;
        case constants.UNPACK_FLIP_Y_WEBGL: return false;
        case constants.UNPACK_PREMULTIPLY_ALPHA_WEBGL: return false;
        case constants.UNPACK_SKIP_PIXELS: return 0;
        case constants.UNPACK_SKIP_ROWS: return 0;
        case constants.STENCIL_WRITEMASK: return state.stencilMask;
        case constants.STENCIL_FUNC: return state.stencilFunc.func;
        case constants.STENCIL_REF: return state.stencilFunc.ref;
        case constants.STENCIL_VALUE_MASK: return state.stencilFunc.mask;
        case constants.STENCIL_FAIL: return state.stencilOp.sfail;
        case constants.STENCIL_PASS_DEPTH_FAIL: return state.stencilOp.dpfail;
        case constants.STENCIL_PASS_DEPTH_PASS: return state.stencilOp.dppass;
        default: return null;
      }
    },
  };
}

function createFakePlatform(options = {}) {
  const state = {
    viewport: { ...(options.viewport || { ...ASSEMBLY_VIEWPORT }) },
    gl: options.gl || createMockGL2(),
    nextFrameId: 1,
    clock: 1000,
    queue: new Map(),
  };
  return {
    getScreenCanvas() { return { id: 'air-canvas', width: state.viewport.width, height: state.viewport.height }; },
    getWebGL2Context() { return state.gl; },
    getViewport() { return { ...state.viewport }; },
    now() { state.clock += 1; return state.clock; },
    requestFrame(cb) {
      const id = state.nextFrameId;
      state.nextFrameId += 1;
      state.queue.set(id, cb);
      return id;
    },
    cancelFrame(id) { state.queue.delete(id); },
    loadFont(family) { return Promise.resolve({ family }); },
    rasterizeGlyph() { return null; },
    decodeImage(src) { return Promise.resolve({ image: { src }, width: 1, height: 1 }); },
    fetchBytes() { return Promise.resolve(new Uint8Array([0])); },
    onInput() { return () => {}; },
    onResize() { return () => {}; },
    createDocumentShim(factory) { return typeof factory === 'function' ? factory(state) : {}; },
    publishDiagnostics(snapshot) { return snapshot; },
  };
}

const ASSEMBLY_HTML = [
  '<div id="box" class="box"></div>',
  '<div id="sh" class="sh"></div>',
  '<div id="tr" class="tr"></div>',
  '<div id="gr" class="gr"></div>',
  '<div id="row" class="row"><div id="i1" class="item"></div><div id="i2" class="item2"></div></div>',
  '<div id="badge" class="badge"></div>',
].join('');
const ASSEMBLY_CSS = [
  '.box { width: 120px; height: 40px; background: #ff0000; border: 2px solid #00ff00; border-radius: 6px; opacity: 0.8; }',
  '.sh { width: 50px; height: 20px; background: #010203; box-shadow: 2px 3px 4px 1px rgba(0, 0, 0, 0.5); }',
  '.tr { width: 40px; height: 20px; background: #112233; transform: translate(10px, 20px) rotate(30deg); transform-origin: 25% 75%; }',
  '.gr { width: 60px; height: 30px; background-image: linear-gradient(90deg, rgb(255, 0, 0) 0%, rgb(0, 0, 255) 100%); }',
  '.row { display: flex; gap: 4px; align-items: flex-start; }',
  '.item { width: 50px; height: 20px; background: #0000ff; }',
  '.item2 { width: 50px; height: 20px; align-self: flex-end; background: #00ffff; }',
  '.badge::before { content: ""; display: inline-block; width: 12px; height: 12px; background: #123456; }',
];

function runAssembly({ styleKernelMode, renderPlanMode }) {
  const gl = createMockGL2();
  const platform = createFakePlatform({ gl, viewport: ASSEMBLY_VIEWPORT });
  const baked = bakeCssTextsToPrecompiledTable(ASSEMBLY_CSS);
  const handle = createAir1RuntimeAssembly({
    platform,
    html: ASSEMBLY_HTML,
    precompiledRules: baked.bytes,
    viewport: ASSEMBLY_VIEWPORT,
    unifiedCore: V3_CORE,
    styleKernelMode,
    renderPlanMode,
    // M383: default transition sampling routes kernel-decoded side tables
    // (with string pools) through host-animation-sampler's packUst1SideTables,
    // which still rejects pool fields (out-of-scope follow-up); transitions
    // off keeps this fixture on the combined style-kernel + render-kernel path.
    transitions: false,
  });
  const plans = [];
  const originalDrawPlan = handle.renderer.drawPlan;
  handle.renderer.drawPlan = function patchedDrawPlan(input, packed, ctx) {
    plans.push(input);
    return originalDrawPlan.call(handle.renderer, input, packed, ctx);
  };
  try {
    const frame = handle.renderFrame(16);
    const stats = handle.getStats();
    return { frame, stats, plans, gl };
  } finally {
    handle.dispose();
  }
}

function projectAssemblyItem(item) {
  // Node ids are assigned per document instance (JS and kernel assemblies own
  // separate VirtualDocuments), so item parity compares every other field.
  return {
    kind: Math.round(item.kind),
    role: item.role,
    rect: item.rect.map(F32),
    radius: item.radius.map(F32),
    color: item.color.map(F32),
    borderColor: item.borderColor.map(F32),
    borderWidth: F32(item.borderWidth),
    opacity: F32(item.opacity),
    flags: (item.flags || 0) & ~128,
    textureRef: item.textureRef === null || item.textureRef === undefined ? null : F32(item.textureRef),
    uvRect: item.uvRect ? item.uvRect.map(F32) : null,
    extra: item.extra ? item.extra.map(F32) : null,
  };
}

test('M383 assembly: styleKernelMode=kernel + renderPlanMode=kernel fixtures match the JS assembly plan items', () => {
  const js = runAssembly({ styleKernelMode: 'js', renderPlanMode: 'js' });
  const kernel = runAssembly({ styleKernelMode: 'kernel', renderPlanMode: 'kernel' });
  const kernelStyleJsPlan = runAssembly({ styleKernelMode: 'kernel', renderPlanMode: 'js' });
  const jsStyleKernelPlan = runAssembly({ styleKernelMode: 'js', renderPlanMode: 'kernel' });

  assert.equal(js.frame.rendered, true, 'JS assembly renders');
  assert.equal(kernel.frame.rendered, true, `kernel assembly renders (${kernel.frame.error || 'ok'})`);
  assert.equal(kernelStyleJsPlan.frame.rendered, true, 'kernel style + JS render plan renders');
  assert.equal(jsStyleKernelPlan.frame.rendered, true, 'JS style + kernel render plan renders');

  assert.equal(js.plans.length, 1, 'JS plan captured once');
  assert.equal(kernel.plans.length, 1, 'kernel plan captured once');
  const jsItems = js.plans[0].items.map(projectAssemblyItem);
  const kernelItems = kernel.plans[0].items.map(projectAssemblyItem);
  assert.ok(jsItems.length >= 8, `fixture plan items (saw ${jsItems.length})`);
  assert.deepEqual(kernelItems, jsItems, 'kernel+kernel plan items equal JS plan items');
  assert.deepEqual(kernelStyleJsPlan.plans[0].items.map(projectAssemblyItem), jsItems, 'kernel style + JS plan items equal JS plan items');
  assert.deepEqual(jsStyleKernelPlan.plans[0].items.map(projectAssemblyItem), jsItems, 'JS style + kernel plan items equal JS plan items');

  for (const key of ['instanceCount', 'drawCalls', 'drawnBoxes', 'drawnTextRuns', 'drawnGlyphs']) {
    assert.equal(kernel.frame[key], js.frame[key], `kernel+kernel frame ${key} parity`);
    assert.equal(kernelStyleJsPlan.frame[key], js.frame[key], `kernel style frame ${key} parity`);
  }
  assert.equal(kernel.stats.kernelPlanBuilds, 1, 'kernel+kernel builds through the kernel plan path');
  assert.equal(kernel.stats.renderPlan.kernelFailClosed, 0, 'kernel+kernel builds fail closed 0 times');
  assert.equal(jsStyleKernelPlan.stats.kernelPlanBuilds, 1, 'JS style + kernel plan uses the kernel plan path');
  assert.equal(kernelStyleJsPlan.stats.kernelPlanBuilds, 0, 'kernel style + JS plan keeps the JS plan path');
  assert.equal(kernelStyleJsPlan.stats.planBuilds, 1, 'kernel style + JS plan builds once');
});

// ---------------------------------------------------------------------------
// 5. Fail-closed negatives + kept pre-scan gates on v2-only inputs
// ---------------------------------------------------------------------------

function syntheticRow(overrides = {}) {
  const row = new Uint32Array(128);
  row[1] = 2; // display block
  row[92] = 0x3f800000; // background alpha 1
  for (const [index, value] of Object.entries(overrides)) row[Number(index)] = value >>> 0;
  return row;
}

test('M383 v2-only fail-closed negatives: provider required, rejected v2 normalization is typed', () => {
  resetIds();
  const root = el('div', 'root');
  const base = {
    root,
    layoutOf: (node) => (node === root ? { x: 0, y: 0, width: 50, height: 50 } : null),
    viewport: VP,
  };
  const adapter = createRenderPlanCoreAdapter(V3_CORE);
  try {
    // Neither styleOf nor a v2 provider -> INVALID_INPUT (field styleOf).
    expectCoreError(
      () => adapter.buildPlan({ ...base }),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      (err) => err.field === 'styleOf',
    );
    expectCoreError(
      () => adapter.buildPlan({ ...base, styleOf: 42 }),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      (err) => err.field === 'styleOf',
    );

    // Rejected v2 side-table ref (word 108 = 9 with an empty gradients table):
    // the v2-only path fails closed typed instead of defaulting the style.
    const badRef = syntheticRow({ 108: 9 });
    expectCoreError(
      () => adapter.buildPlan({
        ...base,
        styleOf: () => null,
        styleRecordV2Of: () => badRef,
        styleRecordV2SideTables: {
          gradients: [], shadows: [], transforms: [], clipShapes: [], filters: [], backdropFilters: [],
          backgroundLayers: [], gridTracks: [], animations: [], textExtras: [], tableStyles: [], images: [],
        },
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'v2-normalize-failed' && err.normalizeCode === 'INVALID_SIDE_TABLE_REF' && err.nodeId === 1,
    );

    // Invalid display enum in a v2-only row -> typed v2-normalize-failed.
    expectCoreError(
      () => adapter.buildPlan({
        ...base,
        styleOf: () => null,
        styleRecordV2Of: () => syntheticRow({ 1: 15 }),
        styleRecordV2SideTables: null,
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'v2-normalize-failed' && err.normalizeCode === 'INVALID_ENUM' && err.normalizeField === 'display',
    );
  } finally {
    adapter.dispose();
  }
});

test('M383 v2-only pre-scan gates kept: resources, animation word 116, clip-path descendants, text run fill', () => {
  const adapter = createRenderPlanCoreAdapter(V3_CORE);
  try {
    // Resource gate: IMG node on a non-S2d core (dist-v3).
    resetIds();
    const img = el('img', 'root');
    expectCoreError(
      () => adapter.buildPlan({
        root: img,
        layoutOf: () => ({ x: 0, y: 0, width: 50, height: 50 }),
        viewport: VP,
        styleOf: () => null,
        styleRecordV2Of: () => syntheticRow(),
        styleRecordV2SideTables: null,
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_RESOURCE,
      (err) => err.reason === 'img',
    );

    // Animation gate: active sampling input + word 116 side row without a
    // host-sampled row fails closed.
    resetIds();
    const root = el('div', 'root');
    expectCoreError(
      () => adapter.buildPlan({
        root,
        layoutOf: () => ({ x: 0, y: 0, width: 50, height: 50 }),
        viewport: VP,
        styleOf: () => null,
        styleRecordV2Of: () => syntheticRow({ 116: 1 }),
        styleRecordV2SideTables: null,
        hostSampledAnimation: { active: true, rowOf: () => null, sideTables: null },
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_ANIMATION,
      (err) => err.reason === 'no-host-sampled-row',
    );

    // Clip-path descendant gate: clipped parent (word 111) + child with a
    // backgroundLayers row (word 114) fails closed on v2-only inputs.
    resetIds();
    const clipRoot = el('div', 'root');
    const clipCard = el('div', 'card');
    const clipChild = el('div', 'child');
    clipRoot.childNodes.push(clipCard);
    clipCard.parentNode = clipRoot;
    clipCard.childNodes.push(clipChild);
    clipChild.parentNode = clipCard;
    const clipResolver = new StyleResolver();
    clipResolver.setRules([
      {
        selector: '.card',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          'clip-path': 'polygon(0px 0px, 100px 0px, 100px 40px, 0px 40px)',
          'backdrop-filter': 'blur(3px)',
        },
      },
      {
        selector: '.child',
        declarations: {
          'background-color': 'rgba(0, 0, 0, 0)',
          'background-image': 'linear-gradient(90deg, rgb(255, 0, 0) 0%, rgb(0, 0, 255) 100%), linear-gradient(90deg, rgb(0, 255, 0) 0%, rgb(255, 255, 0) 100%)',
        },
      },
    ]);
    const clipRes = clipResolver.resolveTree(clipRoot, { viewport: VP });
    assert.notEqual(clipRes.stylesV2.get(clipChild)[114], 0, 'child carries a backgroundLayers row');
    const clipBoxes = new Map([
      [clipRoot, { x: 0, y: 0, width: 400, height: 300 }],
      [clipCard, { x: 10, y: 20, width: 100, height: 40 }],
      [clipChild, { x: 12, y: 22, width: 20, height: 20 }],
    ]);
    expectCoreError(
      () => adapter.buildPlan({
        root: clipRoot,
        layoutOf: (node) => clipBoxes.get(node) || null,
        viewport: VP,
        styleOf: () => null,
        styleRecordV2Of: (node) => clipRes.stylesV2.get(node) || null,
        styleRecordV2SideTables: clipRes.sideTablesV2,
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'clip-path-descendants'
        && err.clippedNodeId === clipCard.nodeId
        && err.descendantNodeId === clipChild.nodeId,
    );

    // Text run gate: run-level textFillColor still fails closed.
    resetIds();
    const textRoot = el('div', 'root');
    const textNodeEl = textNode('Hi');
    textRoot.childNodes.push(textNodeEl);
    textNodeEl.parentNode = textRoot;
    expectCoreError(
      () => adapter.buildPlan({
        root: textRoot,
        layoutOf: (node) => (node === textRoot ? { x: 0, y: 0, width: 400, height: 300 } : { x: 12, y: 24, width: 60, height: 16 }),
        viewport: VP,
        styleOf: () => null,
        styleRecordV2Of: (node) => (node === textRoot ? syntheticRow() : null),
        styleRecordV2SideTables: null,
        textRunsProvider: () => ({
          runs: [{
            text: 'Hi',
            rect: [12, 24, 60, 16],
            textFillColor: [1, 0, 0, 1],
            glyphs: [{ rect: [12, 24, 10, 12], uvs: [0, 0, 0.5, 0.5], textureRef: 2 }],
          }],
        }),
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT,
      (err) => err.reason === 'run-text-fill',
    );
  } finally {
    adapter.dispose();
  }
});
