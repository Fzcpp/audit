import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MAIN_VERTEX_SHADER,
  MAIN_FRAGMENT_SHADER,
  VERTEX_SHADER,
  FRAGMENT_SHADER,
  INSTANCE_VERTEX_SHADER,
  INSTANCE_FRAGMENT_SHADER,
  FULLSCREEN_VERTEX_SHADER,
  FULLSCREEN_FRAGMENT_SHADER,
  INSTANCE_FLAGS,
  EXTRA_SLOTS,
  GRADIENT_TABLE_LAYOUT,
  TEXTURE_UNIT_MAIN,
  TEXTURE_UNIT_GRAD,
  SHADOW_GL_NODES,
  SHADOW_GL12_X,
  SHADOW_GL12_W,
} from '../../src/air-render/shaders.mjs';
import * as shadersNs from '../../src/air-render/shaders.mjs';
import * as batchNs from '../../src/air-render/batch.mjs';
import * as rendererNs from '../../src/air-render/renderer.mjs';
import * as instanceLayoutNs from '../../src/air-contracts/instance-layout.mjs';
import {
  QUAD_ATTRIB,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';

const SRC_DIR = fileURLToPath(new URL('../../src/air-render/', import.meta.url));

function parseDeclarations(src, keyword) {
  const map = new Map();
  const re = new RegExp(`(?:^|\\n)\\s*(flat\\s+)?${keyword}\\s+(\\w+)\\s+(\\w+)\\s*;`, 'g');
  let m = re.exec(src);
  while (m) {
    map.set(m[3], { flat: Boolean(m[1]), type: m[2] });
    m = re.exec(src);
  }
  return map;
}

test('shaders start with #version 300 es and expose alias constants', () => {
  for (const src of [MAIN_VERTEX_SHADER, MAIN_FRAGMENT_SHADER, FULLSCREEN_VERTEX_SHADER, FULLSCREEN_FRAGMENT_SHADER]) {
    assert.ok(src.startsWith('#version 300 es\n'), 'shader must begin with #version 300 es on first line');
    assert.ok(src.includes('precision highp float;'), 'float precision declared');
    assert.ok(!src.includes('\r'), 'LF only');
  }
  assert.equal(VERTEX_SHADER, MAIN_VERTEX_SHADER);
  assert.equal(FRAGMENT_SHADER, MAIN_FRAGMENT_SHADER);
  assert.equal(INSTANCE_VERTEX_SHADER, MAIN_VERTEX_SHADER);
  assert.equal(INSTANCE_FRAGMENT_SHADER, MAIN_FRAGMENT_SHADER);
  assert.equal(shadersNs.MAIN_VERTEX_SHADER, MAIN_VERTEX_SHADER);
});

test('vertex shader layout(location) matches QUAD_ATTRIB and INSTANCE_ATTRIBS exactly', () => {
  const locRe = /layout\s*\(\s*location\s*=\s*(\d+)\s*\)\s*in\s+(\w+)\s+(\w+)\s*;/g;
  const found = [];
  let m = locRe.exec(MAIN_VERTEX_SHADER);
  while (m) {
    found.push({ location: Number(m[1]), type: m[2], name: m[3] });
    m = locRe.exec(MAIN_VERTEX_SHADER);
  }
  assert.equal(found.length, 12);
  assert.deepEqual(found[0], { location: QUAD_ATTRIB.location, type: 'vec2', name: QUAD_ATTRIB.name });
  assert.equal(QUAD_ATTRIB.location, 0);
  assert.equal(QUAD_ATTRIB.size, 2);
  assert.equal(QUAD_ATTRIB.divisor, 0);
  for (let i = 0; i < INSTANCE_ATTRIBS.length; i += 1) {
    const spec = INSTANCE_ATTRIBS[i];
    assert.deepEqual(found[i + 1], { location: spec.location, type: 'vec4', name: spec.name });
    assert.equal(spec.location, i + 1);
    assert.equal(spec.size, 4);
    assert.equal(spec.divisor, 1);
  }
});

test('shaders contain zero WebGL1 keywords or legacy built-ins', () => {
  const forbidden = [/\battribute\b/, /\bvarying\b/, /\btexture2D\b/, /\btexture2DProj\b/, /\bgl_FragColor\b/, /\bgl_FragData\b/];
  for (const src of [MAIN_VERTEX_SHADER, MAIN_FRAGMENT_SHADER, FULLSCREEN_VERTEX_SHADER, FULLSCREEN_FRAGMENT_SHADER]) {
    for (const re of forbidden) {
      assert.ok(!re.test(src), `shader must not contain WebGL1 token matching ${re}`);
    }
  }
});

test('vertex out declarations match fragment in declarations in name, type and flat qualifier', () => {
  const vOut = parseDeclarations(MAIN_VERTEX_SHADER, 'out');
  const fIn = parseDeclarations(MAIN_FRAGMENT_SHADER, 'in');
  assert.ok(vOut.size >= 10, 'varyings present');
  assert.deepEqual([...vOut.keys()].sort(), [...fIn.keys()].sort());
  for (const [name, info] of vOut) {
    assert.deepEqual(fIn.get(name), info, `varying ${name} must match type and interpolation`);
  }
  assert.equal(parseDeclarations(FULLSCREEN_VERTEX_SHADER, 'out').has('vUv'), true);
  assert.equal(parseDeclarations(FULLSCREEN_FRAGMENT_SHADER, 'in').get('vUv').type, 'vec2');
});

test('fragment shader covers all frozen RENDER_KIND branches plus SOLID alias and premultiplied output', () => {
  assert.equal(RENDER_KIND.BOX, 1);
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int KIND_BOX = ${RENDER_KIND.BOX};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int KIND_SOLID = ${RENDER_KIND.BOX};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int KIND_LINEAR_GRAD = ${RENDER_KIND.LINEAR_GRAD};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int KIND_RADIAL_GRAD = ${RENDER_KIND.RADIAL_GRAD};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int KIND_TEXTURE_QUAD = ${RENDER_KIND.TEXTURE_QUAD};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int KIND_GLYPH = ${RENDER_KIND.GLYPH};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int KIND_ART_TEXT_QUAD = ${RENDER_KIND.ART_TEXT_QUAD};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int KIND_SVG_QUAD = ${RENDER_KIND.SVG_QUAD};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int KIND_BACKDROP_BLUR = ${RENDER_KIND.BACKDROP_BLUR};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int KIND_LAYER_QUAD = ${RENDER_KIND.LAYER_QUAD};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('outColor ='));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('toPremul'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('discard;'));
});

test('shader SDF, border ring, gradTable texelFetch, shadows and clipRect features are wired', () => {
  assert.ok(MAIN_FRAGMENT_SHADER.includes('sdRoundedBox'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('combineFillAndBorder'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vBorderColor'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vExtra.x'), 'borderWidth in aExtra.x for BOX');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('sampler2D uGradTable'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('texelFetch(uGradTable'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int FLAG_OUTER_SHADOW = ${INSTANCE_FLAGS.OUTER_SHADOW};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int FLAG_INSET_SHADOW = ${INSTANCE_FLAGS.INSET_SHADOW};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('gaussianTail'), 'Gaussian blur falloff for shadows');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('erfcApprox'), 'normal tail approximation');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('shadowMask *= (1.0 - interior)'), 'outer shadow cut out inside border box');
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int FLAG_GLYPH_RGBA = ${INSTANCE_FLAGS.GLYPH_RGBA};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('kind == KIND_GLYPH && (flags & FLAG_GLYPH_RGBA) == 0'), 'GLYPH defaults to R8 coverage sampling');
  assert.ok(MAIN_VERTEX_SHADER.includes('max(aExtra.x, 0.0) * 1.5'), 'outer shadow quad expands to +-3 sigma');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vClipRect'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vClipRect.z >= 0.0'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('texture(uTexture, uv)'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('texel * vColor'), 'texture multiplied by aColor then premultiplied');
});

test('M1510 shadow shader uses true 2D chord-slab Gaussian convolution with fixed 12-node loop and crisp fallback', () => {
  assert.equal(SHADOW_GL_NODES, 12);
  assert.equal(SHADOW_GL12_X.length, SHADOW_GL_NODES);
  assert.equal(SHADOW_GL12_W.length, SHADOW_GL_NODES);
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec2 roundedBoxSliceBounds(float y, vec2 halfSize, vec4 radiiX, vec4 radiiY) {'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float roundedBoxGaussianCoverage(vec2 p, vec2 halfSize, vec4 radiiX, vec4 radiiY, float sigma) {'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int SHADOW_GL_NODES = ${SHADOW_GL_NODES};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(
    `const float SHADOW_GL_X[${SHADOW_GL_NODES}] = float[${SHADOW_GL_NODES}](${SHADOW_GL12_X.join(', ')});`,
  ), 'GLSL Gauss-Legendre x nodes match exported JS mirror constants');
  assert.ok(MAIN_FRAGMENT_SHADER.includes(
    `const float SHADOW_GL_W[${SHADOW_GL_NODES}] = float[${SHADOW_GL_NODES}](${SHADOW_GL12_W.join(', ')});`,
  ), 'GLSL Gauss-Legendre weights match exported JS mirror constants');
  for (const v of SHADOW_GL12_X) {
    assert.ok(MAIN_FRAGMENT_SHADER.includes(String(v)), `GLSL contains node ${String(v)}`);
  }
  for (const v of SHADOW_GL12_W) {
    assert.ok(MAIN_FRAGMENT_SHADER.includes(String(v)), `GLSL contains weight ${String(v)}`);
  }
  assert.ok(MAIN_FRAGMENT_SHADER.includes('for (int i = 0; i < shadowCount; i++) {'), 'non-constant shadow loop bound with 12-node fallback');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('shadowCount = SHADOW_GL_NODES;'), 'shadow loop fallback keeps SHADOW_GL_NODES node count');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float lo = max(-by, p.y - 4.0 * sigma);'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float hi = min(by, p.y + 4.0 * sigma);'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(
    'float sliceCov = gaussianTail(span.x - p.x, sigma) - gaussianTail(span.y - p.x, sigma);',
  ), 'horizontal chord integrated exactly as erfc tail difference');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float pdfScale = 0.3989422804014327 / sigma;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('radiiX.x > 0.0 && radiiY.x > 0.0'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('radiiX.y > 0.0 && radiiY.y > 0.0'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('radiiX.z > 0.0 && radiiY.z > 0.0'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('radiiX.w > 0.0 && radiiY.w > 0.0'));
  const crispBranches = MAIN_FRAGMENT_SHADER.split('if (sigma <= 0.05) {').length - 1;
  assert.ok(crispBranches >= 4, `crisp sigma <= 0.05 path kept in gaussianTail/helper/outer/inset, saw ${crispBranches}`);
  const coverageCalls = MAIN_FRAGMENT_SHADER.split('roundedBoxGaussianCoverage(vLocalPx - offsetPx, b,').length - 1;
  assert.equal(coverageCalls, 2, 'outer and inset shadow branches call true 2D coverage');
  assert.ok(MAIN_FRAGMENT_SHADER.includes(
    'max(radiiPx + vec4(spreadPx), vec4(0.0)), max(radiiYPx + vec4(spreadPx), vec4(0.0)), sigma);',
  ));
  assert.ok(MAIN_FRAGMENT_SHADER.includes(
    'max(radiiPx - vec4(spreadPx), vec4(0.0)), max(radiiYPx - vec4(spreadPx), vec4(0.0)), sigma);',
  ));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('if (interior >= 1.0) {'), 'outer shadow early-outs fully covered interior');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('if (insideCov <= 0.0) {'), 'inset shadow early-outs outside element box');
  assert.equal(MAIN_FRAGMENT_SHADER.split('float a = vColor.a * shadowMask * clipCov;').length - 1, 2,
    'clipCov still multiplies both shadow alphas');
  assert.equal(MAIN_FRAGMENT_SHADER.split('outColor = vec4(vColor.rgb * a, a);').length - 1, 2,
    'premultiplied output unchanged in outer/inset shadow branches');
  assert.equal(/\berf\(/.test(MAIN_FRAGMENT_SHADER), false, 'no erf builtin used');
  assert.ok(MAIN_VERTEX_SHADER.includes('expand = max(aExtra.x, 0.0) * 1.5 + abs(aExtra.y) + length(aExtra.zw) + 1.0;'),
    'outer shadow quad expansion still 3 sigma + spread + offset + 1 CSS px');
});

test('uniforms and constants for gradTable 1D layout and texture units are exported', () => {
  assert.ok(MAIN_VERTEX_SHADER.includes('uniform vec2 uViewport;'));
  assert.ok(MAIN_VERTEX_SHADER.includes('uniform float uDpr;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('uniform highp sampler2D uTexture;'));
  assert.equal(TEXTURE_UNIT_MAIN, 0);
  assert.equal(TEXTURE_UNIT_GRAD, 1);
  assert.equal(GRADIENT_TABLE_LAYOUT.TEXELS_PER_STOP, 2);
  assert.equal(GRADIENT_TABLE_LAYOUT.FLOATS_PER_STOP, 8);
  assert.equal(GRADIENT_TABLE_LAYOUT.INTERNAL_FORMAT, 'RGBA32F');
  assert.ok(EXTRA_SLOTS.borderWidth === 0);
  assert.ok(EXTRA_SLOTS.linearAngle === 0 && EXTRA_SLOTS.linearStopBase === 1 && EXTRA_SLOTS.linearStopCount === 2);
  assert.ok(EXTRA_SLOTS.radialRx === 0 && EXTRA_SLOTS.radialRy === 1);
});

test('runtime source files have zero node: imports, DOM globals, eval, drive letters or bare package imports, and LF endings', () => {
  const files = readdirSync(SRC_DIR).filter((f) => f.endsWith('.mjs')).sort();
  assert.deepEqual(files, ['batch.mjs', 'parallel-link.mjs', 'renderer.mjs', 'shaders.mjs', 'stencil-clip.mjs']);
  const domGlobals = ['document', 'window', 'HTMLElement', 'getComputedStyle', 'elementFromPoint', 'MutationObserver', 'customElements'];
  for (const file of files) {
    const text = readFileSync(path.join(SRC_DIR, file), 'utf8');
    assert.ok(!text.includes('\r'), `${file} must use LF line endings`);
    assert.ok(!text.includes('node:'), `${file} must not reference node: built-ins`);
    assert.ok(!/\beval\s*\(/.test(text), `${file} must not use eval`);
    assert.ok(!/new\s+Function\s*\(/.test(text), `${file} must not use new Function`);
    assert.ok(!/[A-Za-z]:[\\/]/.test(text), `${file} must not hardcode drive letters`);
    for (const g of domGlobals) {
      assert.ok(!new RegExp(`\\b${g}\\b`).test(text), `${file} must not reference DOM global ${g}`);
    }
    const importRe = /import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
    let m = importRe.exec(text);
    while (m) {
      assert.ok(m[1].startsWith('./') || m[1].startsWith('../'), `${file} import ${m[1]} must be relative`);
      m = importRe.exec(text);
    }
  }
});

test('importing air-render module has zero side effects (no GL needed) and exposes public API', () => {
  const expected = [
    [rendererNs, 'createWebGL2Renderer', 'function'],
    [rendererNs, 'WebGL2InstancedRenderer', 'function'],
    [batchNs, 'RenderBatcher', 'function'],
    [batchNs, 'GradientTableBuilder', 'function'],
    [batchNs, 'groupInstances', 'function'],
    [batchNs, 'writeRenderInstance', 'function'],
    [batchNs, 'createInstanceFields', 'function'],
    [rendererNs, 'compileShaderProgram', 'function'],
    [rendererNs, 'assertWebGL2', 'function'],
    [instanceLayoutNs, 'RENDER_KIND', 'object'],
  ];
  for (const [ns, name, type] of expected) {
    assert.equal(typeof ns[name], type, `export ${name}`);
  }
});
