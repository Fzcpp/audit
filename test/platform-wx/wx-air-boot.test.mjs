// M1480: WeChat wx-air-boot on the shared AIR1 single-tree stack (L1-static-host-shim).
// Pure Node only: mock WebGL2 context + mock wx host + committed audit_core.wasm
// (audit_font_shaper.wasm only for FontAsset baking) bridged through mock WXWebAssembly;
// no Chrome, no browser, no WeChat DevTools.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  WX_AIR_BOOT_ERROR_CODES,
  WX_AIR_BOOT_EVIDENCE_LAYER,
  WX_AIR_BOOT_OPTION_KEYS,
  WX_AIR_BOOT_SCHEMA_VERSION,
  WX_AIR_CORE_WASM_PACKAGE_PATH,
  WxAirBootError,
  createWxAirBoot as rawCreateWxAirBoot,
} from '../../src/platform/wx/wx-air-boot.mjs';
import {
  WX_AIR_FONT_CORE_PACKAGE_PATH,
  WX_AIR_FONT_CORE_PROFILE,
} from '../../src/platform/wx/wx-air-font.mjs';
import { AirFontShaper } from '../../src/air-font/font-shaper.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { validatePlatform } from '../../src/air-contracts/platform-contract.mjs';
import { getAnimKernelAdapter, sampleAnimatedStyle } from '../../src/air-runtime/render-plan-anim-records.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { bakeFontAsset } from '../../tools/font-asset-bake/bake-font-asset.mjs';
import { createWxEntry } from '../../src/platform/wx/wx-entry.mjs';
import { AUDIT_CORE_EXPORTS } from '../../src/platform/wx/wx-wasm-loader.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const SRC_PATH = path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-air-boot.mjs');
const WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');
const CORE_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');
const CORE_WASM_EXPORT_COUNT = WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(CORE_WASM_PATH))).length;

function readWasmBytes() {
  const buf = fs.readFileSync(WASM_PATH);
  return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}


function readCoreWasmBytes() {
  const buf = fs.readFileSync(CORE_WASM_PATH);
  return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

// ---------------------------------------------------------------------------
// Full mock WebGL2 (adapted from test/air-assembly/mock-gl.mjs; pure JS)
// ---------------------------------------------------------------------------
function createMockGL2(overrides = {}) {
  const constants = {
    DEPTH_TEST: 0x0b71,
    CULL_FACE: 0x0b44,
    SCISSOR_TEST: 0x0c11,
    STENCIL_TEST: 0x0b90,
    BLEND: 0x0be2,
    ONE: 1,
    ZERO: 0,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    FUNC_ADD: 0x8006,
    MAX: 0x8008,
    COLOR_BUFFER_BIT: 0x4000,
    DEPTH_BUFFER_BIT: 0x0100,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    STREAM_DRAW: 0x88e0,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    TRIANGLES: 0x0004,
    TRIANGLE_STRIP: 0x0005,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    RGBA32F: 0x8814,
    MAX_TEXTURE_SIZE: 0x0d33,
    VERTEX_ARRAY_BINDING: 0x85b5,
    ARRAY_BUFFER_BINDING: 0x8894,
    ACTIVE_TEXTURE: 0x84e0,
    TEXTURE_BINDING_2D: 0x8069,
    CURRENT_PROGRAM: 0x8b8d,
    VIEWPORT: 0x0ba2,
    COLOR_WRITEMASK: 0x0c23,
    BLEND_SRC_RGB: 0x80c9,
    BLEND_DST_RGB: 0x80c8,
    BLEND_SRC_ALPHA: 0x80cb,
    BLEND_DST_ALPHA: 0x80ca,
    BLEND_EQUATION_RGB: 0x8009,
    BLEND_EQUATION_ALPHA: 0x883d,
    SCISSOR_BOX: 0x0c10,
  };

  const calls = [];
  const byMethod = Object.create(null);
  const state = {
    currentProgram: null,
    boundVao: null,
    arrayBuffer: null,
    activeTextureUnit: constants.TEXTURE0,
    textureUnits: new Map(),
    enabledCaps: new Set(),
    blendFunc: null,
    blendEquation: constants.FUNC_ADD,
    blendEquationAlpha: constants.FUNC_ADD,
    colorMask: [true, true, true, true],
    clearColor: null,
    viewport: [0, 0, 300, 150],
    scissor: null,
    clearCalls: [],
    programsUsed: [],
    draws: [],
    uploads: [],
    texUploads: [],
    vaos: new Map(),
  };

  let idSeq = 1;
  function makeHandle(kind, extra) {
    return { __mockGlObject: true, kind, id: idSeq++, ...(extra || {}) };
  }
  function getVaoRecord(vao) {
    if (!vao) return null;
    let rec = state.vaos.get(vao);
    if (!rec) {
      rec = { attribs: new Map(), elementBuffer: null };
      state.vaos.set(vao, rec);
    }
    return rec;
  }
  function record(method, args, result) {
    calls.push({ method, args, result });
    if (!byMethod[method]) byMethod[method] = [];
    byMethod[method].push(args);
  }
  function toBytes(data) {
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (Array.isArray(data)) return new Uint8Array(data);
    return new Uint8Array(0);
  }

  const gl = {
    ...constants,
    calls,
    byMethod,
    state,
    failCompile: false,
    failLink: false,
    shaderInfoLogText: overrides.shaderInfoLogText || 'MOCK_SHADER_COMPILE_ERROR_LOG',
    programInfoLogText: overrides.programInfoLogText || 'MOCK_PROGRAM_LINK_ERROR_LOG',
    compileOk: true,
    linkOk: true,
    callsOf(name) {
      return byMethod[name] || [];
    },
    clearCallLog() {
      calls.length = 0;
      for (const key of Object.keys(byMethod)) delete byMethod[key];
    },
  };

  const methods = {
    createVertexArray: () => {
      const vao = makeHandle('VertexArray');
      getVaoRecord(vao);
      return vao;
    },
    bindVertexArray: (vao) => {
      state.boundVao = vao || null;
      getVaoRecord(state.boundVao);
    },
    deleteVertexArray: (vao) => {
      state.vaos.delete(vao);
    },
    createBuffer: () => makeHandle('Buffer', { data: null, bytes: new Uint8Array(0), byteLength: 0 }),
    deleteBuffer: (buf) => {
      if (buf) buf.deleted = true;
    },
    bindBuffer: (target, buf) => {
      if (target === constants.ARRAY_BUFFER) state.arrayBuffer = buf || null;
      if (target === constants.ELEMENT_ARRAY_BUFFER && state.boundVao) {
        getVaoRecord(state.boundVao).elementBuffer = buf || null;
      }
    },
    bufferData: (target, sizeOrData, usage) => {
      const buf = target === constants.ARRAY_BUFFER ? state.arrayBuffer : (state.boundVao ? getVaoRecord(state.boundVao).elementBuffer : null);
      if (buf) {
        if (typeof sizeOrData === 'number') {
          buf.byteLength = sizeOrData;
          buf.bytes = new Uint8Array(sizeOrData);
          buf.data = null;
        } else if (sizeOrData && sizeOrData.byteLength !== undefined) {
          const src = toBytes(sizeOrData);
          buf.byteLength = src.byteLength;
          buf.bytes = new Uint8Array(src);
          buf.data = sizeOrData;
        }
        buf.usage = usage;
      }
    },
    bufferSubData: (target, dstByteOffset, data) => {
      const buf = target === constants.ARRAY_BUFFER ? state.arrayBuffer : null;
      const src = toBytes(data);
      if (buf) {
        if (!buf.subUploads) buf.subUploads = [];
        buf.subUploads.push({ dstByteOffset, byteLength: src.byteLength, data });
        if (!buf.bytes || buf.bytes.length < dstByteOffset + src.byteLength) {
          const grown = new Uint8Array(Math.max(dstByteOffset + src.byteLength, buf.bytes ? buf.bytes.length : 0));
          if (buf.bytes) grown.set(buf.bytes);
          buf.bytes = grown;
          buf.byteLength = grown.length;
        }
        buf.bytes.set(src, dstByteOffset);
      }
      state.uploads.push({ target, dstByteOffset, byteLength: src.byteLength, data });
    },
    enableVertexAttribArray: (loc) => {
      const rec = getVaoRecord(state.boundVao);
      if (!rec) return;
      const a = rec.attribs.get(loc) || { location: loc };
      a.enabled = true;
      rec.attribs.set(loc, a);
    },
    disableVertexAttribArray: (loc) => {
      const rec = getVaoRecord(state.boundVao);
      if (!rec) return;
      const a = rec.attribs.get(loc) || { location: loc };
      a.enabled = false;
      rec.attribs.set(loc, a);
    },
    vertexAttribPointer: (loc, size, type, normalized, stride, offset) => {
      const rec = getVaoRecord(state.boundVao);
      if (!rec) return;
      const a = rec.attribs.get(loc) || { location: loc };
      Object.assign(a, {
        size,
        type,
        normalized,
        stride,
        offset,
        buffer: state.arrayBuffer,
      });
      rec.attribs.set(loc, a);
    },
    vertexAttribDivisor: (loc, divisor) => {
      const rec = getVaoRecord(state.boundVao);
      if (!rec) return;
      const a = rec.attribs.get(loc) || { location: loc };
      a.divisor = divisor;
      rec.attribs.set(loc, a);
    },
    drawArrays: (mode, first, count) => {
      state.draws.push({ type: 'drawArrays', mode, first, count, instances: 1 });
    },
    drawArraysInstanced: (mode, first, count, instanceCount) => {
      const vaoAttribs = [];
      const rec = state.vaos.get(state.boundVao);
      if (rec) {
        for (const [loc, a] of rec.attribs) {
          if (!a.enabled) continue;
          vaoAttribs.push({
            location: loc,
            size: a.size,
            type: a.type,
            normalized: a.normalized,
            stride: a.stride,
            offset: a.offset,
            divisor: a.divisor || 0,
            buffer: a.buffer || null,
          });
        }
      }
      state.draws.push({
        type: 'drawArraysInstanced',
        mode,
        first,
        count,
        instances: instanceCount,
        vao: state.boundVao,
        program: state.currentProgram,
        vaoAttribs,
      });
    },
    createShader: (type) => makeHandle('Shader', { type, source: '', compiled: true }),
    shaderSource: (shader, source) => {
      shader.source = source;
    },
    compileShader: (shader) => {
      shader.compiled = gl.compileOk && !gl.failCompile;
    },
    getShaderParameter: (shader, pname) => {
      if (pname === constants.COMPILE_STATUS) return shader.compiled !== false;
      return true;
    },
    getShaderInfoLog: (shader) => (shader.compiled === false ? gl.shaderInfoLogText : ''),
    deleteShader: (shader) => {
      shader.deleted = true;
    },
    createProgram: () => makeHandle('Program', { shaders: [], linked: true, uniforms: new Map() }),
    attachShader: (program, shader) => {
      program.shaders.push(shader);
    },
    detachShader: () => {},
    linkProgram: (program) => {
      program.linked = gl.linkOk && !gl.failLink;
    },
    getProgramParameter: (program, pname) => {
      if (pname === constants.LINK_STATUS) return program.linked !== false;
      return true;
    },
    getProgramInfoLog: (program) => (program.linked === false ? gl.programInfoLogText : ''),
    deleteProgram: (program) => {
      program.deleted = true;
    },
    useProgram: (program) => {
      state.currentProgram = program || null;
      state.programsUsed.push(program || null);
    },
    getUniformLocation: (program, name) => {
      if (!program.uniforms.has(name)) {
        program.uniforms.set(name, { __mockUniform: true, program: program.id, name });
      }
      return program.uniforms.get(name);
    },
    uniform1i: (loc, v0) => {
      if (loc) state[`uniform_${loc.name}`] = v0;
    },
    uniform1f: (loc, v0) => {
      if (loc) state[`uniform_${loc.name}`] = v0;
    },
    uniform2f: (loc, v0, v1) => {
      if (loc) state[`uniform_${loc.name}`] = [v0, v1];
    },
    viewport: (x, y, w, h) => {
      state.viewport = [x, y, w, h];
    },
    clearColor: (r, g, b, a) => {
      state.clearColor = [r, g, b, a];
    },
    clear: (mask) => {
      state.clearCalls.push(mask);
    },
    enable: (cap) => {
      state.enabledCaps.add(cap);
    },
    disable: (cap) => {
      state.enabledCaps.delete(cap);
    },
    isEnabled: (cap) => state.enabledCaps.has(cap),
    blendFunc: (sf, df) => {
      state.blendFunc = [sf, df, sf, df];
    },
    blendFuncSeparate: (sr, dr, sa, da) => {
      state.blendFunc = [sr, dr, sa, da];
    },
    blendEquation: (mode) => {
      state.blendEquation = mode;
      state.blendEquationAlpha = mode;
    },
    blendEquationSeparate: (modeRGB, modeAlpha) => {
      state.blendEquation = modeRGB;
      state.blendEquationAlpha = modeAlpha;
    },
    colorMask: (r, g, b, a) => {
      state.colorMask = [Boolean(r), Boolean(g), Boolean(b), Boolean(a)];
    },
    scissor: (x, y, w, h) => {
      state.scissor = [x, y, w, h];
    },
    activeTexture: (unit) => {
      state.activeTextureUnit = unit;
    },
    bindTexture: (target, tex) => {
      if (tex !== null && tex !== undefined && typeof tex !== 'object') {
        if (!state.invalidTextureBinds) state.invalidTextureBinds = [];
        state.invalidTextureBinds.push(tex);
      }
      if (!state.textureUnits.has(state.activeTextureUnit)) state.textureUnits.set(state.activeTextureUnit, {});
      state.textureUnits.get(state.activeTextureUnit)[target] = tex || null;
    },
    createTexture: () => makeHandle('Texture', { width: 0, height: 0, immutable: false, storageLevels: 0, uploads: [] }),
    deleteTexture: (tex) => {
      if (tex) tex.deleted = true;
    },
    texStorage2D: (target, levels, internalFormat, width, height) => {
      const unitMap = state.textureUnits.get(state.activeTextureUnit);
      const tex = unitMap && unitMap[constants.TEXTURE_2D];
      if (tex) {
        tex.immutable = true;
        tex.storageLevels = levels;
        tex.internalFormat = internalFormat;
        tex.allocatedWidth = width;
        tex.allocatedHeight = height;
        tex.width = width;
        tex.height = height;
      }
    },
    texSubImage2D: (...args) => {
      const unitMap = state.textureUnits.get(state.activeTextureUnit);
      const tex = unitMap && unitMap[constants.TEXTURE_2D];
      const pixels = args[args.length - 1];
      const byteLength = pixels && pixels.byteLength !== undefined ? pixels.byteLength : 0;
      if (tex) tex.uploads.push(args);
      state.texUploads.push({ args, byteLength });
    },
    texParameteri: (target, pname, param) => {
      const unitMap = state.textureUnits.get(state.activeTextureUnit);
      const tex = unitMap && unitMap[constants.TEXTURE_2D];
      if (tex) {
        if (!tex.params) tex.params = {};
        tex.params[pname] = param;
      }
    },
    pixelStorei: () => {},
    getError: () => 0,
    getParameter: (pname) => {
      switch (pname) {
        case constants.VERTEX_ARRAY_BINDING: return state.boundVao;
        case constants.ARRAY_BUFFER_BINDING: return state.arrayBuffer;
        case constants.ACTIVE_TEXTURE: return state.activeTextureUnit;
        case constants.TEXTURE_BINDING_2D: {
          const u = state.textureUnits.get(state.activeTextureUnit);
          return u ? (u[constants.TEXTURE_2D] || null) : null;
        }
        case constants.CURRENT_PROGRAM: return state.currentProgram;
        case constants.VIEWPORT: return state.viewport ? state.viewport.slice() : [0, 0, 300, 150];
        case constants.COLOR_WRITEMASK: return state.colorMask.slice();
        case constants.BLEND_SRC_RGB: return state.blendFunc ? state.blendFunc[0] : constants.ONE;
        case constants.BLEND_DST_RGB: return state.blendFunc ? state.blendFunc[1] : constants.ZERO;
        case constants.BLEND_SRC_ALPHA: return state.blendFunc ? state.blendFunc[2] : constants.ONE;
        case constants.BLEND_DST_ALPHA: return state.blendFunc ? state.blendFunc[3] : constants.ZERO;
        case constants.BLEND_EQUATION_RGB: return state.blendEquation;
        case constants.BLEND_EQUATION_ALPHA: return state.blendEquationAlpha;
        case constants.SCISSOR_BOX: return state.scissor ? state.scissor.slice() : [0, 0, 300, 150];
        default: return undefined;
      }
    },
  };

  for (const [name, fn] of Object.entries(methods)) {
    gl[name] = (...args) => {
      const result = fn(...args);
      record(name, args, result);
      return result;
    };
  }

  return gl;
}

// Minimal valid TrueType fixture (same synthetic shape as air-font tests):
// A(65)->adv 600, V(86)->adv 620, U+4E00->adv 1000; upem 1000; ascent 800/descent -200.
function buildTestTtf() {
  const unitsPerEm = 1000;
  const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
  const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
  const pushU32 = (arr, v) => {
    arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  };
  const bytesOf = (fn) => { const out = []; fn(out); return Uint8Array.from(out); };
  const glyphs = [
    { cp: 65, adv: 600 },
    { cp: 86, adv: 620 },
    { cp: 0x4e00, adv: 1000 },
  ];
  const glyphCount = glyphs.length;
  const segCount = glyphCount + 1;
  const cmapLength = 16 + 8 * segCount;
  const cmap = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 2);
    pushU16(b, 3); pushU16(b, 1); pushU32(b, 20);
    pushU16(b, 0); pushU16(b, 3); pushU32(b, 20);
    pushU16(b, 4); pushU16(b, cmapLength); pushU16(b, 0);
    pushU16(b, segCount * 2); pushU16(b, 2); pushU16(b, 2); pushU16(b, 0);
    for (const g of glyphs) pushU16(b, g.cp);
    pushU16(b, 0xffff);
    pushU16(b, 0);
    for (const g of glyphs) pushU16(b, g.cp);
    pushU16(b, 0xffff);
    for (let i = 0; i < glyphCount; i += 1) pushI16(b, (i + 1) - glyphs[i].cp);
    pushI16(b, 1);
    for (let i = 0; i < segCount; i += 1) pushU16(b, 0);
  });
  const head = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU32(b, 0x00010000); pushU32(b, 0); pushU32(b, 0x5f0f3cf5);
    pushU16(b, 0x0003); pushU16(b, unitsPerEm);
    pushU32(b, 0); pushU32(b, 0); pushU32(b, 0); pushU32(b, 0);
    pushI16(b, 0); pushI16(b, -200); pushI16(b, 1000); pushI16(b, 800);
    pushU16(b, 0); pushU16(b, 8); pushI16(b, 2); pushI16(b, 0); pushI16(b, 0);
  });
  const hhea = bytesOf((b) => {
    pushU32(b, 0x00010000);
    pushI16(b, 800); pushI16(b, -200); pushI16(b, 0);
    pushU16(b, 1000); pushI16(b, 0); pushI16(b, 0); pushI16(b, 1000);
    pushI16(b, 1); pushI16(b, 0); pushI16(b, 0);
    for (let i = 0; i < 4; i += 1) pushI16(b, 0);
    pushI16(b, 0); pushU16(b, glyphCount + 1);
  });
  const maxp = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU16(b, glyphCount + 1);
    for (let i = 0; i < 13; i += 1) pushU16(b, 0);
  });
  const hmtx = bytesOf((b) => {
    pushU16(b, 500); pushI16(b, 0);
    for (const g of glyphs) { pushU16(b, g.adv); pushI16(b, 0); }
  });
  const loca = bytesOf((b) => {
    for (let i = 0; i <= glyphCount + 1; i += 1) pushU16(b, 0);
  });
  const kern = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 1);
    pushU16(b, 0); pushU16(b, 26); pushU16(b, 1);
    pushU16(b, 2); pushU16(b, 12); pushU16(b, 1); pushU16(b, 0);
    pushU16(b, 1); pushU16(b, 2); pushI16(b, -50);
    pushU16(b, 2); pushU16(b, 1); pushI16(b, -30);
  });
  const tables = [
    ['cmap', cmap],
    ['glyf', new Uint8Array(0)],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['kern', kern],
  ].sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)));
  const numTables = tables.length;
  let total = 12 + numTables * 16;
  const offsets = [];
  for (const [, data] of tables) {
    offsets.push(total);
    total += (data.byteLength + 3) & ~3;
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, numTables, false);
  dv.setUint16(6, 64, false);
  dv.setUint16(8, 0, false);
  dv.setUint16(10, 0, false);
  tables.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k += 1) out[rec + k] = tag.charCodeAt(k);
    dv.setUint32(rec + 8, offsets[i], false);
    dv.setUint32(12 + i * 16 + 12, data.byteLength, false);
    out.set(data, offsets[i]);
  });
  return out;
}

const WASM = readWasmBytes();
const CORE_WASM = readCoreWasmBytes();
const TTF = buildTestTtf();

// Offline CSS baking in this suite parses @keyframes through the bound value
// core adapter (no JS fallback after VALCUT); bind the real dist core like
// the production boot does.
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const PRIOR_VALUE_CORE_PROVIDER = getValueCoreAdapterProvider();

before(() => {
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
});

after(() => {
  setValueCoreAdapterProvider(PRIOR_VALUE_CORE_PROVIDER ?? null);
});

// ---------------------------------------------------------------------------
// Mock wx host (canvas/webgl2, FS, fonts, touch, resize, rAF, WXWebAssembly)
// ---------------------------------------------------------------------------
function createMockGlyphCanvas() {
  let font = '';
  let fillStyle = '';
  const ctx = {
    get font() { return font; },
    set font(v) { font = v; },
    textBaseline: '',
    textAlign: '',
    get fillStyle() { return fillStyle; },
    set fillStyle(v) { fillStyle = v; },
    measureText() {
      const m = /([0-9.]+)px/.exec(font);
      const size = m ? Number(m[1]) : 16;
      const width = size * 0.6;
      return {
        width,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: width,
        actualBoundingBoxAscent: 0.8 * size,
        actualBoundingBoxDescent: 0.2 * size,
      };
    },
    clearRect() {},
    fillText() {},
    getImageData(x, y, w, h) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) data[i * 4 + 3] = (i * 17 + 1) & 0xff;
      return { width: w, height: h, data };
    },
  };
  return {
    width: 0,
    height: 0,
    getContext(type) { return type === '2d' ? ctx : null; },
  };
}

function createMockWx(options = {}) {
  const state = {
    info: {
      windowWidth: options.width !== undefined ? options.width : 390,
      windowHeight: options.height !== undefined ? options.height : 844,
      pixelRatio: options.dpr !== undefined ? options.dpr : 2,
    },
    gl: options.gl !== undefined ? options.gl : createMockGL2({}),
    wasmCalls: [],
    rafQueue: new Map(),
    rafLog: [],
    cancelLog: [],
    touchHandlers: { touchstart: [], touchmove: [], touchend: [], touchcancel: [] },
    offTouchCalls: { touchstart: 0, touchmove: 0, touchend: 0, touchcancel: 0 },
    resizeHandlers: [],
    offResizeCalls: 0,
    files: new Map(),
    loadFontCalls: [],
    canvasCalls: [],
    glyphCanvasCount: 0,
    screenCanvasReturned: false,
  };
  let rafId = 0;
  const screenCanvas = options.screenCanvas !== undefined
    ? options.screenCanvas
    : {
      width: state.info.windowWidth,
      height: state.info.windowHeight,
      getContext(type) {
        state.canvasCalls.push(`screen:${type}`);
        return type === 'webgl2' ? state.gl : null;
      },
    };
  state.screenCanvas = screenCanvas;

  const wx = {};
  if (!options.noWasmHost) {
    wx.WXWebAssembly = {
      instantiate(packagePath, imports) {
        state.wasmCalls.push(packagePath);
        if (options.failWasm) {
          return Promise.reject(new Error('mock WXWebAssembly instantiate failure'));
        }
        if (packagePath === WX_AIR_CORE_WASM_PACKAGE_PATH || packagePath === 'audit-wasm/audit_core.wasm') {
          return WebAssembly.instantiate(state.coreWasm || CORE_WASM, imports || {});
        }
        if (packagePath === `${WX_AIR_CORE_WASM_PACKAGE_PATH}.br`) {
          return WebAssembly.instantiate(state.coreWasm || CORE_WASM, imports || {});
        }
        return Promise.reject(new Error(`unexpected wasm package path: ${packagePath}`));
      },
    };
  }
  wx.getWindowInfo = () => ({ ...state.info });
  if (!options.noFileSystem) {
    wx.getFileSystemManager = () => ({
      mkdirSync() {},
      writeFileSync(filePath, bytes) { state.files.set(filePath, bytes); },
      readFileSync(filePath) {
        if (!state.files.has(filePath)) throw new Error(`missing file ${filePath}`);
        return state.files.get(filePath);
      },
    });
  }
  if (!options.noLoadFont) {
    wx.loadFont = (filePath) => {
      state.loadFontCalls.push(filePath);
      return null;
    };
  }
  wx.createCanvas = () => {
    state.canvasCalls.push('createCanvas');
    if (options.screenCanvasFirst && !state.screenCanvasReturned) {
      state.screenCanvasReturned = true;
      return screenCanvas;
    }
    state.glyphCanvasCount += 1;
    return createMockGlyphCanvas();
  };
  wx.requestAnimationFrame = (cb) => {
    rafId += 1;
    state.rafLog.push(rafId);
    state.rafQueue.set(rafId, cb);
    return rafId;
  };
  wx.cancelAnimationFrame = (id) => {
    state.cancelLog.push(id);
    state.rafQueue.delete(id);
  };
  const touchNames = [
    ['onTouchStart', 'offTouchStart', 'touchstart'],
    ['onTouchMove', 'offTouchMove', 'touchmove'],
    ['onTouchEnd', 'offTouchEnd', 'touchend'],
    ['onTouchCancel', 'offTouchCancel', 'touchcancel'],
  ];
  for (const [onName, offName, key] of touchNames) {
    wx[onName] = (fn) => { state.touchHandlers[key].push(fn); };
    wx[offName] = (fn) => {
      state.offTouchCalls[key] += 1;
      const list = state.touchHandlers[key];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    };
  }
  wx.onWindowResize = (fn) => { state.resizeHandlers.push(fn); };
  wx.offWindowResize = (fn) => {
    state.offResizeCalls += 1;
    const idx = state.resizeHandlers.indexOf(fn);
    if (idx >= 0) state.resizeHandlers.splice(idx, 1);
  };

  return {
    wx,
    state,
    dispatchTouch(type, payload) {
      for (const fn of [...state.touchHandlers[type]]) fn(payload);
    },
    dispatchResize(payload) {
      if (payload && typeof payload === 'object') {
        if (payload.windowWidth !== undefined) state.info.windowWidth = payload.windowWidth;
        if (payload.windowHeight !== undefined) state.info.windowHeight = payload.windowHeight;
        if (payload.pixelRatio !== undefined) state.info.pixelRatio = payload.pixelRatio;
      }
      for (const fn of [...state.resizeHandlers]) fn(payload);
    },
  };
}

function liveTouchListeners(state) {
  return state.touchHandlers.touchstart.length
    + state.touchHandlers.touchmove.length
    + state.touchHandlers.touchend.length
    + state.touchHandlers.touchcancel.length;
}

const UI_HTML = [
  '<html><head><style>',
  'html, body { margin: 0; padding: 0; width: 100%; height: 100%; }',
  '#card { display: flex; flex-direction: column; gap: 8px; width: 100%; height: 140px; background: linear-gradient(90deg, rgb(20, 30, 60), rgb(10, 60, 90)); border-radius: 12px; font-family: TestSans; font-size: 16px; }',
  '#grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; width: 180px; height: 40px; }',
  '#btn { width: 120px; height: 36px; color: #ffffff; background: #223344; border-radius: 8px; }',
  '</style></head><body>',
  '<div id="card">',
  '<div id="grid"><span id="cell-a">A</span><span id="cell-b">V</span></div>',
  '<button id="btn">AV</button>',
  '</div>',
  '</body></html>',
].join('\n');

// ---------------------------------------------------------------------------
// Final-form wx test harness defaults: every boot requires precompiled APR1
// rules and a baked FAF1 FontAsset (metrics). Tests that assert the fail-closed
// missing-artifact behavior call rawCreateWxAirBoot directly.
const UI_CSS_TEXT = UI_HTML.slice(UI_HTML.indexOf('<style>') + '<style>'.length, UI_HTML.indexOf('</style>'));
const UI_RULES_BYTES = bakeCssTextsToPrecompiledTable([UI_CSS_TEXT]).bytes;
const TEST_FONT_ASSET_BYTES = new Uint8Array((await bakeFontAsset({
  fontBytes: TTF,
  wasmBytes: WASM,
  codePoints: [65, 86, 0x4e00],
  kernScope: 'all',
})).bytes);

async function createWxAirBoot(options = {}) {
  if (options && typeof options === 'object' && !Array.isArray(options)) {
    const next = { ...options };
    if (next.precompiledRules === undefined) next.precompiledRules = UI_RULES_BYTES;
    if (next.fontAsset === undefined && next.fontAssets === undefined
      && (next.fontFaces !== undefined || next.fontBytes !== undefined)) {
      next.fontAsset = TEST_FONT_ASSET_BYTES;
      if (next.fontAssetFamily === undefined) next.fontAssetFamily = 'TestSans';
    }
    return rawCreateWxAirBoot(next);
  }
  return rawCreateWxAirBoot(options);
}

// (0) static hygiene
// ---------------------------------------------------------------------------
test('hygiene: wx-air-boot source is pure ESM, LF-only, zero legacy-chain tokens or codegen', () => {
  const source = fs.readFileSync(SRC_PATH, 'utf8');
  assert.ok(source.length > 0);
  assert.equal(source.includes('\r'), false, 'wx-air-boot.mjs must use LF line endings');
  assert.equal(WX_AIR_BOOT_SCHEMA_VERSION, 'audit-wx-air-boot/1');
  assert.equal(WX_AIR_BOOT_EVIDENCE_LAYER, 'L1-static-host-shim');

  const forbidden = [
    [/from\s+['"]node:/, 'node: import'],
    [/import\s*\(\s*['"]node:/, 'dynamic node: import'],
    [/\beval\s*\(/, 'eval call'],
    [/new\s+Function\s*\(/, 'Function constructor'],
    [/mount-pipeline/, 'legacy mount-pipeline'],
    [/mountPipeline/, 'legacy mountPipeline'],
    [/mountir/, 'legacy mountir'],
    [/font-shaper-rs/, 'legacy font-shaper-rs'],
    [/\btext-l1\b/, 'legacy text-l1'],
    [/kernel\/session/, 'legacy kernel/session'],
    [/src\/runtime/, 'legacy src/runtime'],
    [/\blk2\b/i, 'legacy lk2'],
    [/(?<![\w$.])window\s*[.[]/, 'bare window global'],
    [/(?<![\w$.])document\s*[.[]/, 'bare document global'],
    [/(?<![\w$.])setTimeout\s*\(/, 'bare setTimeout'],
    [/(?<![\w$.])requestAnimationFrame\s*\(/, 'bare requestAnimationFrame'],
    [/(?<![\w$.])Date\s*[.[(]/, 'bare Date global'],
    [/console\s*\./, 'console call'],
  ];
  for (const [pattern, label] of forbidden) {
    assert.equal(pattern.test(source), false, `wx-air-boot.mjs must not contain ${label}`);
  }

  const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual(imports, [
    './wx-air-host.mjs',
    './wx-air-font.mjs',
    './wx-wasm-loader.mjs',
    './wx-entry.mjs',
    '../../air-vnode/html-builder.mjs',
    '../../air-vnode/inline-core-adapter.mjs',
    '../../air-style/value-core-adapter.mjs',
    '../../air-assembly/assembly.mjs',
    '../../air-runtime/anim-kernel-adapter.mjs',
    '../../air-runtime/render-plan-anim-records.mjs',
    '../../air-input/bridge.mjs',
    '../../air-web-boot/layout.mjs',
    '../../air-svg/svg-core-adapter.mjs',
  ]);
  assert.equal(/\bimport\s*\(/.test(source), false, 'no dynamic import');
  assert.equal(source.includes('selectCoreNamespaceExports'), false, 'must not project the layout namespace; assembly receives the full validated core exports');
  assert.equal(source.includes('AUDIT_CORE_LAYOUT_EXPORTS'), false, 'no layout namespace projection list');
  // M336: byte fallback / loader passthrough retirement + single core provenance.
  for (const retired of [
    'byteHost',
    'allowByteFallback',
    'readBytes',
    'coreWasmBytes',
    'fontWasmMeta',
    'usedByteFallback',
    'wx.WebAssembly',
  ]) {
    assert.equal(source.includes(retired), false, `retired boot surface ${retired} must be gone from source`);
  }
  assert.equal(/\bfontWasm\b/.test(source), false, 'duplicate fontWasm provenance is collapsed into the single core record');
  // ADR-037: zero swallow catches / error-path layout fallbacks pinned in source.
  assert.equal(/catch\s*\{/.test(source), false, 'ADR-037: no bare catch {} swallows');
  assert.equal(/best-effort/i.test(source), false, 'ADR-037: no best-effort catch-and-ignore teardown');
  assert.equal(source.includes('_layoutProvider'), false, 'ADR-037: getLayoutOf never falls back to doc._layoutProvider');
  assert.equal(source.includes(WX_AIR_BOOT_ERROR_CODES.FRAME_FAILED), true, 'ADR-037: rAF loop frame failure throws typed FRAME_FAILED');
});

// ---------------------------------------------------------------------------
// (a) html entry: single VirtualDocument + real assembly/render stack
// ---------------------------------------------------------------------------
test('options.html boots on one VirtualDocument with real AirFontShaper/provider and renders WebGL2 frames', async () => {
  const mock = createMockWx();
  const boot = await createWxAirBoot({
    wx: mock.wx,
    screenCanvas: mock.state.screenCanvas,
    html: UI_HTML,
    fontFaces: { TestSans: TTF },
    fontFamily: 'TestSans',
  });
  try {
    assert.equal(boot.schema, WX_AIR_BOOT_SCHEMA_VERSION);
    assert.equal(validatePlatform(boot.platform).ok, true);
    assert.equal(boot.host, boot.platform);
    assert.equal(boot.platform.getScreenCanvas(), mock.state.screenCanvas);

    // Single VirtualDocument identity (Phase A single tree, zero mirror).
    assert.equal(typeof boot.doc.querySelectorAll, 'function');
    assert.equal(boot.doc.querySelectorAll('style').length, 1);
    assert.equal(boot.assembly.doc, boot.doc);
    assert.equal(boot.assembly.root, boot.doc.documentElement);
    assert.equal(boot.doc.getElementById('card').ownerDocument, boot.doc);
    assert.equal(boot.runtime, boot.assembly.runtime);

    // M186: single unified core instantiation supplies both the font namespace
    // (shared exports -> createWxFontShaper({ coreExports })) and layout.
    assert.equal(boot.shaper instanceof AirFontShaper, true);
    assert.equal(boot.assembly.shaper, boot.shaper);
    // M265: full validated core exports go straight to the canonical
    // adapters (no namespace projections); both re-probe the core contract.
    assert.equal(boot.shaper.adapter.mode, 'unified-core');
    assert.equal(boot.shaper.adapter.coreAbiVersion, 5);
    assert.equal(boot.shaper.adapter.capabilities, 0x7ffffffe);
    const layoutCaps = boot.assembly.layoutEngine.getCapabilities();
    assert.equal(layoutCaps.wasm.available, true);
    assert.equal(layoutCaps.wasm.injected, true);
    assert.deepEqual(layoutCaps.wasm.missingExports, []);
    assert.ok(layoutCaps.wasm.exports.includes('air_core_abi_version'), 'layout engine binding carries the full core exports');
    assert.ok(layoutCaps.wasm.exports.includes('air_core_capabilities'));
    assert.ok(layoutCaps.wasm.exports.includes('fs_parse_face'));
    assert.ok(layoutCaps.wasm.exports.includes('air_layout_set_tree'));
    assert.equal(boot.assembly.fontEngine.metricsProvider, boot.fontMetricsProvider);
    assert.deepEqual(mock.state.wasmCalls, [WX_AIR_CORE_WASM_PACKAGE_PATH]);
    assert.equal(boot.coreWasm.profile, 'audit-core');
    assert.equal(boot.coreWasm.path, WX_AIR_CORE_WASM_PACKAGE_PATH);
    assert.equal(boot.coreWasm.mode, 'wx-path');
    assert.equal(boot.coreWasm.exportCount, CORE_WASM_EXPORT_COUNT);
    assert.equal(boot.coreWasm.expectedExportCount, AUDIT_CORE_EXPORTS.length);
    assert.equal(boot.coreWasm.abiVersion, 5);
    assert.equal(boot.coreWasm.capabilities, 0x7ffffffe);
    assert.equal(boot.coreWasm.usedBrFallback, false);
    assert.deepEqual(boot.coreWasm.attemptedPaths, [WX_AIR_CORE_WASM_PACKAGE_PATH]);
    // M336: single core provenance — no duplicate fontWasm record; the font
    // shaper contributes only openedFaces.
    assert.equal(Object.prototype.hasOwnProperty.call(boot, 'fontWasm'), false, 'no duplicate fontWasm provenance');
    assert.deepEqual(Object.keys(boot.stats.font), ['openedFaces']);
    assert.equal(boot.stats.font.openedFaces.length, 1);
    assert.equal(boot.stats.font.openedFaces[0].family, 'TestSans');
    assert.ok(Math.abs(boot.fontMetricsProvider.getAdvance({ family: 'TestSans', sizePx: 20 }, 65) - 12) < 1e-6);

    // Font bytes flowed through the wx host loadFont path (file materialized under __audit_fonts).
    assert.equal(mock.state.loadFontCalls.length, 1);
    assert.match(mock.state.loadFontCalls[0], /__audit_fonts\/TestSans-[0-9a-f]+\.ttf$/);
    assert.equal(mock.state.files.size, 1);

    assert.equal(mock.state.rafLog.length >= 0, true);
    const frame = boot.renderFrame(16);
    assert.equal(frame.rendered, true);
    assert.ok(frame.drawCalls >= 1, `drawCalls must be > 0, got ${frame.drawCalls}`);
    assert.ok(frame.instanceCount > 0, 'render plan must carry instances');
    assert.ok(frame.drawnGlyphs >= 2, `text glyphs must render, got ${frame.drawnGlyphs}`);
    assert.ok(mock.state.gl.state.draws.length >= 1, 'mock WebGL2 recorded draw calls');
    const totalDrawnInstances = mock.state.gl.state.draws.reduce((sum, d) => sum + (d.instances || 0), 0);
    assert.ok(totalDrawnInstances > 0);
    assert.ok(mock.state.gl.state.clearCalls.length >= 1, 'renderer cleared the frame');
    assert.ok(boot.assembly.styleResolver.stats.recomputedCount > 0, 'style resolver ran');
    assert.ok(boot.assembly.getStats().css.ruleCount >= 4, 'stylesheet rules compiled');

    // Layout boxes non-empty for card / grid / button.
    const card = boot.doc.getElementById('card');
    const grid = boot.doc.getElementById('grid');
    const btn = boot.doc.getElementById('btn');
    const cardBox = boot.runtime.getLayoutBox(card);
    const gridBox = boot.runtime.getLayoutBox(grid);
    const btnBox = boot.runtime.getLayoutBox(btn);
    assert.ok(cardBox && cardBox.w === 390 && cardBox.h === 140, `card box ${JSON.stringify(cardBox)}`);
    assert.ok(gridBox && gridBox.w === 180 && gridBox.h === 40, `grid box ${JSON.stringify(gridBox)}`);
    assert.ok(btnBox && btnBox.w === 120 && btnBox.h === 36, `button box ${JSON.stringify(btnBox)}`);
    assert.equal(card.styleRecord, undefined, 'kernel style mode does not stamp the v1 80-word record');
    const cardV2 = boot.assembly.styleResolver.getStyleRecordV2(card);
    assert.ok(cardV2 instanceof Uint32Array && cardV2.length === 128, 'kernel resolver exposes the 128-word v2 row');

    // Gradient fixture parsed into background layers.
    const layers = boot.assembly.styleResolver.getBackgroundLayers(card);
    assert.ok(Array.isArray(layers) && layers.length === 1);
    assert.equal(layers[0].type, 'gradient');
    assert.equal(layers[0].gradient.type, 'linear');
    assert.equal(layers[0].gradient.angle, 90);

    const stats = boot.stats;
    assert.equal(stats.schema, WX_AIR_BOOT_SCHEMA_VERSION);
    assert.equal(stats.disposed, false);
    assert.equal(stats.frames, 1);
    assert.equal(stats.lastFrame, frame);
    assert.deepEqual(stats.viewport, { width: 390, height: 844, dpr: 2 });
    assert.ok(stats.assembly && stats.assembly.css && stats.assembly.css.ruleCount >= 4);
    assert.ok(stats.input && stats.input.connects === 1);
    assert.equal(stats.font.metricsProviderOverridden, undefined, 'retired metrics override telemetry is removed');
    assert.deepEqual(boot.getStats().font.openedFaces, boot.stats.font.openedFaces);
  } finally {
    boot.dispose();
  }
  assert.equal(liveTouchListeners(mock.state), 0);
  assert.equal(mock.state.resizeHandlers.length, 0);
});

// ---------------------------------------------------------------------------
// (a2) doc entry: caller VirtualDocument adopted as live single tree
// ---------------------------------------------------------------------------
test('options.doc adopts the caller VirtualDocument, consumes precompiled APR1 rules, and tracks live mutations', async () => {
  const mock = createMockWx();
  const doc = buildDocumentFromHtml(UI_HTML);
  const card = doc.getElementById('card');
  const rules = bakeCssTextsToPrecompiledTable([UI_CSS_TEXT, '#card.wide { width: 240px; }']);
  const boot = await createWxAirBoot({
    wx: mock.wx,
    screenCanvas: mock.state.screenCanvas,
    doc,
    precompiledRules: rules.bytes,
    fontFaces: { TestSans: TTF },
    fontFamily: 'TestSans',
  });
  try {
    assert.equal(boot.doc, doc);
    assert.equal(boot.assembly.doc, doc);
    assert.equal(boot.assembly.root, doc.documentElement);
    assert.equal(boot.doc.getElementById('card'), card);

    const first = boot.renderFrame(16);
    assert.equal(first.rendered, true);
    assert.equal(boot.runtime.getLayoutBox(card).w, 390);
    const cssStats = boot.assembly.getStats().css;
    assert.equal(cssStats.precompiled, true, 'precompiled rules are the only CSS source');
    assert.equal(cssStats.sourceCount, 0, 'no CSS text is collected/compiled');
    assert.equal(cssStats.ruleCount, rules.ruleCount);
    assert.ok(mock.state.gl.state.draws.length >= 1);

    // Live single-tree mutation: same node, no mirror, layout follows after renderFrame.
    card.classList.add('wide');
    const second = boot.renderFrame(32);
    assert.equal(second.rendered, true);
    assert.equal(boot.runtime.getLayoutBox(card).w, 240);
    assert.equal(boot.doc.documentElement.ownerDocument, doc);
    assert.equal(boot.stats.frames, 2);
    assert.equal(boot.stats.lastFrame, second);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// (a3) default wx.createCanvas path (no injected screenCanvas)
// ---------------------------------------------------------------------------
test('without injected screenCanvas the host creates the screen canvas once and glyph offscreen canvases later', async () => {
  const mock = createMockWx({ screenCanvasFirst: true });
  const boot = await createWxAirBoot({
    wx: mock.wx,
    html: UI_HTML,
    fontFaces: { TestSans: TTF },
    fontFamily: 'TestSans',
  });
  try {
    assert.equal(boot.platform.getScreenCanvas(), mock.state.screenCanvas);
    const frame = boot.renderFrame(16);
    assert.equal(frame.rendered, true);
    assert.ok(mock.state.glyphCanvasCount >= 1, 'glyph rasterization requested an offscreen wx canvas');
    assert.ok(mock.state.canvasCalls.includes('createCanvas'));
    assert.ok(frame.drawnGlyphs >= 2);
    assert.ok(mock.state.gl.state.draws.length >= 1);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// (b) script ban + runGameScripts native callback
// ---------------------------------------------------------------------------
const SCRIPT_HTML = [
  '<html><head><style>#script-host { width: 100px; height: 30px; }</style></head><body>',
  '<div id="script-host">A</div>',
  '<script>globalThis.__wx_air_boot_pwned = 1; window.__wx_air_boot_pwned = 1;</script>',
  '</body></html>',
].join('');

test('html <script> text is never executed; only the injected native runGameScripts callback runs', async () => {
  const mock = createMockWx();
  const suppliedWindow = { id: 'supplied-window' };
  let scriptCalls = 0;
  let scriptArgs = null;
  let trapCalls = 0;

  delete globalThis.__wx_air_boot_pwned;
  const originalEval = globalThis.eval;
  const originalFunction = globalThis.Function;
  globalThis.eval = function forbiddenEval() {
    trapCalls += 1;
    throw new Error('FORBIDDEN_EVAL_CALL');
  };
  globalThis.Function = function forbiddenFunction() {
    trapCalls += 1;
    throw new Error('FORBIDDEN_FUNCTION_CONSTRUCTOR');
  };

  let boot = null;
  try {
    try {
      boot = await createWxAirBoot({
        wx: mock.wx,
        screenCanvas: mock.state.screenCanvas,
        html: SCRIPT_HTML,
        window: suppliedWindow,
        fontFaces: { TestSans: TTF },
        fontFamily: 'TestSans',
        runGameScripts(args) {
          scriptCalls += 1;
          scriptArgs = args;
          args.window.__nativeCallbackSawWindow = true;
          const extra = args.document.createElement('div');
          extra.id = 'from-script';
          extra.setAttribute('style', 'width: 66px; height: 22px; background: #123456;');
          args.document.body.appendChild(extra);
        },
      });
      assert.equal(trapCalls, 0, 'no eval / Function constructor during createWxAirBoot');
      assert.equal(scriptCalls, 1);
      assert.equal(scriptArgs.window, suppliedWindow);
      assert.equal(scriptArgs.document, boot.doc);
      assert.equal(scriptArgs.platform, boot.platform);
      assert.equal(suppliedWindow.__nativeCallbackSawWindow, true);
      assert.equal(suppliedWindow.__wx_air_boot_pwned, undefined);
      assert.equal(globalThis.__wx_air_boot_pwned, undefined);

      const frame = boot.renderFrame(16);
      assert.equal(trapCalls, 0);
      assert.equal(frame.rendered, true);
      const created = boot.doc.getElementById('from-script');
      assert.ok(created && created.ownerDocument === boot.doc);
      const box = boot.runtime.getLayoutBox(created);
      assert.ok(box && box.w === 66 && box.h === 22, `script-created node box ${JSON.stringify(box)}`);
    } finally {
      if (boot) boot.dispose();
    }
    boot = null;

    // Without runGameScripts the <script> body is inert too.
    const inertMock = createMockWx();
    const inert = await createWxAirBoot({
      wx: inertMock.wx,
      screenCanvas: inertMock.state.screenCanvas,
      html: SCRIPT_HTML,
      fontFaces: { TestSans: TTF },
      fontFamily: 'TestSans',
    });
    try {
      const frame = inert.renderFrame(16);
      assert.equal(frame.rendered, true);
      assert.equal(trapCalls, 0);
      assert.equal(globalThis.__wx_air_boot_pwned, undefined);
    } finally {
      inert.dispose();
    }
  } finally {
    globalThis.eval = originalEval;
    globalThis.Function = originalFunction;
    delete globalThis.__wx_air_boot_pwned;
  }
});

// ---------------------------------------------------------------------------
// (c) font config strictness + retired metrics provider options + injected host path load
// ---------------------------------------------------------------------------
test('missing baked FontAsset fails closed (no guessed 0.5em metrics)', async () => {
  const mock = createMockWx();
  await assert.rejects(
    createWxAirBoot({ wx: mock.wx, screenCanvas: mock.state.screenCanvas, html: UI_HTML }),
    (err) => err instanceof WxAirBootError
      && err.code === WX_AIR_BOOT_ERROR_CODES.FONT_REQUIRED
      && err.errCode === WX_AIR_BOOT_ERROR_CODES.FONT_REQUIRED,
  );
  assert.equal(liveTouchListeners(mock.state), 0);
  assert.equal(mock.state.resizeHandlers.length, 0);
  assert.equal(mock.state.rafLog.length, 0);

  // Raw .ttf faces alone never satisfy the metric authority requirement.
  const facesOnlyMock = createMockWx();
  await assert.rejects(
    rawCreateWxAirBoot({
      wx: facesOnlyMock.wx,
      screenCanvas: facesOnlyMock.state.screenCanvas,
      html: UI_HTML,
      precompiledRules: UI_RULES_BYTES,
      fontFaces: { TestSans: TTF },
      fontFamily: 'TestSans',
    }),
    (err) => err instanceof WxAirBootError && err.code === WX_AIR_BOOT_ERROR_CODES.FONT_REQUIRED,
  );
  assert.equal(facesOnlyMock.state.wasmCalls.length, 0, 'missing FontAsset must reject before wasm work');
  assert.equal(liveTouchListeners(facesOnlyMock.state), 0);
});

test('retired fontMetricsProvider/metricsProvider options fail closed as unknown options WX_AIR_BOOT_INVALID_OPTIONS before host/wasm work', async () => {
  const override = {
    hasKerning: false,
    getAdvance() { return 10; },
    getKern() { return 0; },
    getMetrics() {
      return { unitsPerEm: 1000, ascent: 12, descent: 3, lineGap: 0, ascentPx: 12, descentPx: 3, lineGapPx: 0, lineHeightPx: 16, sizePx: 16 };
    },
  };
  for (const key of ['fontMetricsProvider', 'metricsProvider']) {
    for (const withFontAsset of [false, true]) {
      const mock = createMockWx();
      const opts = {
        wx: mock.wx,
        screenCanvas: mock.state.screenCanvas,
        html: UI_HTML,
        precompiledRules: UI_RULES_BYTES,
        fontFaces: { TestSans: TTF },
        fontFamily: 'TestSans',
        [key]: override,
      };
      if (withFontAsset) {
        opts.fontAsset = TEST_FONT_ASSET_BYTES;
        opts.fontAssetFamily = 'TestSans';
      }
      await assert.rejects(
        rawCreateWxAirBoot(opts),
        (err) => err instanceof WxAirBootError
          && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS
          && err.errCode === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS
          && /unknown option/.test(err.message)
          && err.message.includes(key)
          && /WX_AIR_BOOT_OPTION_KEYS/.test(err.message),
        `${key} withFontAsset=${withFontAsset}`,
      );
      assert.equal(mock.state.wasmCalls.length, 0, `${key} must fail before wasm instantiation`);
      assert.equal(liveTouchListeners(mock.state), 0, `${key} must fail before host subscription`);
      assert.equal(mock.state.resizeHandlers.length, 0, `${key} must fail before host subscription`);
    }
  }

  const malformedMock = createMockWx();
  await assert.rejects(
    rawCreateWxAirBoot({
      wx: malformedMock.wx,
      screenCanvas: malformedMock.state.screenCanvas,
      html: UI_HTML,
      precompiledRules: UI_RULES_BYTES,
      fontMetricsProvider: { getAdvance() { return 8; } },
    }),
    (err) => err instanceof WxAirBootError && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS,
  );
  assert.equal(liveTouchListeners(malformedMock.state), 0);
});

test('options.fontFaces also accepts assembly-style descriptor arrays and derives the default family', async () => {
  const mock = createMockWx();
  const boot = await createWxAirBoot({
    wx: mock.wx,
    screenCanvas: mock.state.screenCanvas,
    html: '<html><body style="margin:0"><div id="d" style="font-family:TestSans;font-size:20px;width:200px;height:40px">AV</div></body></html>',
    fontFaces: [{ family: 'TestSans', bytes: TTF, weight: 400, style: 'normal' }],
  });
  try {
    assert.equal(boot.stats.font.openedFaces.length, 1);
    assert.equal(boot.stats.font.openedFaces[0].family, 'TestSans');
    assert.ok(Math.abs(boot.fontMetricsProvider.getAdvance({ family: 'TestSans', sizePx: 20 }, 86) - 12.4) < 1e-3);
    const frame = boot.renderFrame(16);
    assert.equal(frame.rendered, true);
    assert.equal(frame.drawnGlyphs, 2);
    assert.ok(mock.state.gl.state.draws.length >= 1);
  } finally {
    boot.dispose();
  }
});

test('injected host path instantiate (test helper) loads the unified core without wx.WXWebAssembly; coreWasmBytes byte injection is retired', async () => {
  const byteHostCalls = [];
  const byteHost = {
    async instantiate(packagePath, imports) {
      byteHostCalls.push(packagePath);
      if (packagePath === WX_AIR_CORE_WASM_PACKAGE_PATH || packagePath === `${WX_AIR_CORE_WASM_PACKAGE_PATH}.br`) {
        return WebAssembly.instantiate(CORE_WASM, imports || {});
      }
      throw new Error(`unexpected wasm package path: ${packagePath}`);
    },
  };
  const mock = createMockWx({ noWasmHost: true });
  const boot = await createWxAirBoot({
    wx: mock.wx,
    screenCanvas: mock.state.screenCanvas,
    html: UI_HTML,
    fontFaces: { TestSans: TTF },
    fontFamily: 'TestSans',
    host: byteHost,
  });
  try {
    assert.equal(boot.shaper instanceof AirFontShaper, true);
    assert.equal(boot.coreWasm.injected, false);
    assert.equal(boot.coreWasm.mode, 'wx-path');
    assert.equal(boot.coreWasm.path, WX_AIR_CORE_WASM_PACKAGE_PATH);
    assert.equal(boot.coreWasm.hostSource, 'options.host');
    assert.equal(boot.coreWasm.exportCount, CORE_WASM_EXPORT_COUNT);
    assert.equal(boot.coreWasm.usedBrFallback, false);
    assert.deepEqual(boot.coreWasm.attemptedPaths, [WX_AIR_CORE_WASM_PACKAGE_PATH]);
    assert.deepEqual(byteHostCalls, [WX_AIR_CORE_WASM_PACKAGE_PATH]);
    assert.deepEqual(Object.keys(boot.stats.font), ['openedFaces']);
    assert.equal(boot.stats.font.openedFaces.length, 1);
    assert.equal(boot.renderFrame(16).rendered, true);
    assert.ok(mock.state.gl.state.draws.length >= 1);
  } finally {
    boot.dispose();
  }

  // Retired coreWasmBytes is absent from the strict option allowlist and fails
  // closed as an unknown option before any host/wasm work.
  const noHostMock = createMockWx({ noWasmHost: true });
  await assert.rejects(
    createWxAirBoot({
      wx: noHostMock.wx,
      screenCanvas: noHostMock.state.screenCanvas,
      html: UI_HTML,
      fontFaces: { TestSans: TTF },
      fontFamily: 'TestSans',
      coreWasmBytes: readCoreWasmBytes(),
    }),
    (err) => err instanceof WxAirBootError
      && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS
      && /unknown option/.test(err.message)
      && err.message.includes('coreWasmBytes'),
  );
  assert.equal(liveTouchListeners(noHostMock.state), 0);

  // Without an injected host and without wx.WXWebAssembly the loader host fails closed.
  const hostlessMock = createMockWx({ noWasmHost: true });
  await assert.rejects(
    createWxAirBoot({
      wx: hostlessMock.wx,
      screenCanvas: hostlessMock.state.screenCanvas,
      html: UI_HTML,
      fontFaces: { TestSans: TTF },
      fontFamily: 'TestSans',
    }),
    (err) => err instanceof WxAirBootError
      && err.code === WX_AIR_BOOT_ERROR_CODES.CORE_WASM_FAILED
      && err.cause instanceof Error
      && err.cause.code === 'WX_WASM_HOST_UNAVAILABLE',
  );
  assert.equal(liveTouchListeners(hostlessMock.state), 0);

  // M354: retired standalone two-wasm options are unknown keys under the
  // strict allowlist and never instantiate anything.
  for (const legacyOpts of [
    { fontWasmBytes: WASM, layoutWasmBytes: readCoreWasmBytes() },
    { fontWasmPackagePath: 'audit-wasm/audit_font_shaper.wasm' },
    { layoutWasmPackagePath: 'audit-wasm/audit_layout_kernel.wasm' },
    { legacyTwoWasm: true },
    { wasmBytes: WASM },
    { packagePath: 'audit-wasm/audit_font_shaper.wasm' },
    { coreWasmPackagePath: WX_AIR_CORE_WASM_PACKAGE_PATH, fontWasmPackagePath: 'audit-wasm/audit_font_shaper.wasm' },
  ]) {
    const legacyMock = createMockWx();
    await assert.rejects(
      createWxAirBoot({
        wx: legacyMock.wx,
        screenCanvas: legacyMock.state.screenCanvas,
        html: UI_HTML,
        fontFaces: { TestSans: TTF },
        fontFamily: 'TestSans',
        ...legacyOpts,
      }),
      (err) => err instanceof WxAirBootError
        && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS
        && /unknown option/.test(err.message)
        && Object.keys(legacyOpts)
          .filter((key) => !WX_AIR_BOOT_OPTION_KEYS.includes(key))
          .every((key) => err.message.includes(key)),
      JSON.stringify(Object.keys(legacyOpts)),
    );
    assert.equal(legacyMock.state.wasmCalls.length, 0, 'rejected legacy options must not instantiate wasm');
    assert.equal(liveTouchListeners(legacyMock.state), 0);
  }
});

// ---------------------------------------------------------------------------
// (c) input + resize wiring
// ---------------------------------------------------------------------------
test('wx touch callbacks drive the air-input bridge to a virtual click and wx resize updates layout viewport', async () => {
  const mock = createMockWx();
  const boot = await createWxAirBoot({
    wx: mock.wx,
    screenCanvas: mock.state.screenCanvas,
    html: UI_HTML,
    fontFaces: { TestSans: TTF },
    fontFamily: 'TestSans',
  });
  try {
    assert.equal(boot.renderFrame(16).rendered, true);
    const card = boot.doc.getElementById('card');
    const btn = boot.doc.getElementById('btn');
    const btnBox = boot.runtime.getLayoutBox(btn);
    assert.ok(btnBox && btnBox.w === 120 && btnBox.h === 36);

    const clickLog = [];
    btn.addEventListener('click', (ev) => clickLog.push({
      type: ev.type,
      target: ev.target,
      clientX: ev.clientX,
      clientY: ev.clientY,
    }));
    const platformEvents = [];
    const offSpy = boot.platform.onInput((ev) => platformEvents.push({ ...ev }));

    mock.dispatchTouch('touchstart', {
      changedTouches: [{ identifier: 7, clientX: btnBox.x + 10, clientY: btnBox.y + 8 }],
    });
    mock.dispatchTouch('touchend', {
      changedTouches: [{ identifier: 7, clientX: btnBox.x + 11, clientY: btnBox.y + 9 }],
    });

    assert.equal(platformEvents.length, 2);
    assert.equal(platformEvents[0].type, 'pointerdown');
    assert.equal(platformEvents[0].pointerType, 'touch');
    assert.equal(platformEvents[0].pointerId, 7);
    assert.equal(platformEvents[0].x, btnBox.x + 10);
    assert.equal(platformEvents[0].y, btnBox.y + 8);
    assert.equal(platformEvents[0].buttons, 1);
    assert.equal(platformEvents[1].type, 'pointerup');
    assert.equal(platformEvents[1].buttons, 0);
    assert.equal(clickLog.length, 1, 'tap synthesizes one click on the virtual button');
    assert.equal(clickLog[0].type, 'click');
    assert.equal(clickLog[0].target, btn);
    const inputState = boot.inputBridge.getState();
    assert.equal(inputState.stats.received, 2);
    assert.equal(inputState.stats.clicks, 1);
    assert.equal(inputState.stats.hitTestErrors, 0, 'tap hit tests run in-core via the forwarded CAP_HIT_TEST core handle');
    assert.equal(boot.coreWasm.capabilities & 0x100, 0x100);
    assert.equal(inputState.stats.hits, 2);
    assert.equal(boot.stats.input.clicks, 1);
    offSpy();
    for (const key of Object.keys(mock.state.offTouchCalls)) mock.state.offTouchCalls[key] = 0;

    // Resize through the real wx.onWindowResize subscription.
    assert.equal(mock.state.resizeHandlers.length, 1);
    assert.equal(boot.runtime.getLayoutBox(card).w, 390);
    mock.dispatchResize({ windowWidth: 600, windowHeight: 800, pixelRatio: 2 });
    const resizedFrame = boot.renderFrame(32);
    assert.equal(resizedFrame.rendered, true);
    assert.equal(boot.runtime.getLayoutBox(card).w, 600, 'card width tracks resized viewport');
    assert.equal(boot.runtime.getLayoutBox(card).h, 140);
    assert.equal(boot.runtime.getLayoutBox(btn).w, 120);
    assert.deepEqual(boot.stats.viewport, { width: 600, height: 800, dpr: 2 });
    assert.equal(mock.state.offResizeCalls, 0, 'still subscribed until dispose');

    const savedResizeHandler = mock.state.resizeHandlers[0];
    const savedTouchHandler = mock.state.touchHandlers.touchstart[0];
    const framesBeforeDispose = boot.stats.frames;
    const disposeResult = boot.dispose();
    assert.deepEqual(disposeResult, { disposed: true, alreadyDisposed: false });
    assert.deepEqual(boot.dispose(), { disposed: true, alreadyDisposed: true }); // idempotent
    assert.equal(liveTouchListeners(mock.state), 0);
    assert.equal(mock.state.resizeHandlers.length, 0);
    assert.equal(mock.state.offResizeCalls, 1);
    for (const count of Object.values(mock.state.offTouchCalls)) assert.equal(count, 1);
    for (const id of mock.state.rafLog) {
      assert.ok(mock.state.cancelLog.includes(id), `rAF ${id} must be cancelled on dispose`);
    }
    const drawsAfterDispose = mock.state.gl.state.draws.length;
    const receivedBefore = boot.inputBridge.getState().stats.received;
    // Stale host callbacks fired after dispose must be inert.
    savedResizeHandler({ windowWidth: 700, windowHeight: 900, pixelRatio: 2 });
    savedTouchHandler({ changedTouches: [{ identifier: 8, clientX: 5, clientY: 5 }] });
    const afterDisposeFrame = boot.renderFrame(48);
    assert.deepEqual(afterDisposeFrame, { rendered: false, reason: 'disposed' });
    assert.equal(boot.stats.frames, framesBeforeDispose);
    assert.equal(boot.inputBridge.getState().stats.received, receivedBefore);
    assert.equal(mock.state.gl.state.draws.length, drawsAfterDispose);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// (d) frame loop start/step/stop lifecycle
// ---------------------------------------------------------------------------
test('ADR-037 wx-air-boot stop/getStats propagate host failures without best-effort swallow or null fallback', async () => {
  const mock = createMockWx();
  const boot = await createWxAirBoot({
    wx: mock.wx,
    screenCanvas: mock.state.screenCanvas,
    html: UI_HTML,
    fontFaces: { TestSans: TTF },
    fontFamily: 'TestSans',
  });
  try {
    assert.equal(boot.start(), true);
    const cancelBoom = new Error('cancelAnimationFrame host failure');
    const realCancel = mock.wx.cancelAnimationFrame;
    mock.wx.cancelAnimationFrame = () => { throw cancelBoom; };
    assert.throws(() => boot.stop(), (err) => err === cancelBoom);
    mock.wx.cancelAnimationFrame = realCancel;

    const vpBoom = new Error('getWindowInfo failed');
    const realGetViewport = boot.host.getViewport.bind(boot.host);
    boot.host.getViewport = () => { throw vpBoom; };
    assert.throws(() => boot.getStats(), (err) => err === vpBoom || (err && err.cause === vpBoom));
    boot.host.getViewport = realGetViewport;
  } finally {
    boot.dispose();
  }
});

test('start/step/stop drive the real assembly frame and stop cancels the loop frame', async () => {
  const mock = createMockWx();
  const boot = await createWxAirBoot({
    wx: mock.wx,
    screenCanvas: mock.state.screenCanvas,
    html: UI_HTML,
    fontFaces: { TestSans: TTF },
    fontFamily: 'TestSans',
  });
  try {
    const first = boot.step(10);
    assert.equal(first.rendered, true);
    assert.equal(boot.stats.frames, 1);
    assert.equal(boot.stats.running, false);

    const rafLogBeforeStart = mock.state.rafLog.length;
    assert.equal(boot.start(), true);
    assert.equal(boot.stats.running, true);
    assert.equal(mock.state.rafLog.length, rafLogBeforeStart + 1, 'start schedules exactly one frame');
    const loopFrameId = mock.state.rafLog[mock.state.rafLog.length - 1];
    assert.ok(mock.state.rafQueue.has(loopFrameId));
    assert.equal(boot.start(), false, 'start is idempotent while running');
    assert.equal(mock.state.rafLog.length, rafLogBeforeStart + 1);

    const loopCallback = mock.state.rafQueue.get(loopFrameId);
    mock.state.rafQueue.delete(loopFrameId);
    loopCallback(20);
    assert.equal(boot.stats.frames, 2, 'loop frame invoked assembly.renderFrame');
    assert.equal(boot.stats.running, true);
    const rescheduledId = mock.state.rafLog[mock.state.rafLog.length - 1];
    assert.notEqual(rescheduledId, loopFrameId);
    assert.ok(mock.state.rafQueue.has(rescheduledId), 'each loop frame schedules the next one');

    assert.equal(boot.stop(), true);
    assert.equal(boot.stats.running, false);
    assert.ok(mock.state.cancelLog.includes(rescheduledId), 'stop cancels the pending loop frame');
    assert.equal(mock.state.rafQueue.has(rescheduledId), false);
    assert.equal(boot.stop(), false, 'stop is idempotent');

    const framesAfterStop = boot.stats.frames;
    for (const [id, cb] of [...mock.state.rafQueue.entries()]) {
      mock.state.rafQueue.delete(id);
      cb(30);
    }
    assert.equal(boot.stats.frames, framesAfterStop, 'no controller frames after stop');
    assert.equal(boot.stats.running, false);

    const disposed = boot.dispose();
    assert.deepEqual(disposed, { disposed: true, alreadyDisposed: false });
    assert.equal(boot.start(), false);
    assert.deepEqual(boot.step(99), { rendered: false, reason: 'disposed' });
    assert.deepEqual(boot.renderFrame(99), { rendered: false, reason: 'disposed' });
    assert.equal(boot.stats.disposed, true);
    assert.equal(boot.stats.running, false);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// (e) validation and failure cleanup
// ---------------------------------------------------------------------------
test('options validation and failure paths fail closed with structured errors and clean teardown', async () => {
  await assert.rejects(createWxAirBoot(null), TypeError);
  await assert.rejects(createWxAirBoot([]), TypeError);
  await assert.rejects(
    createWxAirBoot({}),
    (err) => err instanceof WxAirBootError && err.code === WX_AIR_BOOT_ERROR_CODES.WX_REQUIRED,
  );

  const mock = createMockWx();
  const base = {
    wx: mock.wx,
    screenCanvas: mock.state.screenCanvas,
    fontFaces: { TestSans: TTF },
    fontFamily: 'TestSans',
  };
  await assert.rejects(
    createWxAirBoot({ ...base }),
    (err) => err instanceof WxAirBootError && err.code === WX_AIR_BOOT_ERROR_CODES.DOCUMENT_REQUIRED,
  );
  await assert.rejects(
    createWxAirBoot({ ...base, doc: {} }),
    (err) => err instanceof WxAirBootError && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS,
  );
  await assert.rejects(
    createWxAirBoot({ ...base, html: 42 }),
    (err) => err instanceof WxAirBootError && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS,
  );
  await assert.rejects(
    createWxAirBoot({ ...base, html: UI_HTML, cssTexts: '.a{color:red}' }),
    (err) => err instanceof WxAirBootError && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS,
  );
  await assert.rejects(
    createWxAirBoot({ ...base, html: UI_HTML, cssTexts: ['.a{}', 7] }),
    (err) => err instanceof WxAirBootError && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS,
  );
  await assert.rejects(
    createWxAirBoot({ ...base, html: UI_HTML, viewport: { width: 0, height: 10, dpr: 1 } }),
    (err) => err instanceof WxAirBootError && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS,
  );
  await assert.rejects(
    createWxAirBoot({ ...base, html: UI_HTML, runGameScripts: 'nope' }),
    (err) => err instanceof WxAirBootError && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS,
  );

  // runGameScripts throwing fails the boot and releases host subscriptions.
  await assert.rejects(
    createWxAirBoot({
      ...base,
      html: UI_HTML,
      runGameScripts() { throw new Error('script boom'); },
    }),
    (err) => err instanceof WxAirBootError
      && err.code === WX_AIR_BOOT_ERROR_CODES.RUN_SCRIPT_FAILED
      && err.cause instanceof Error
      && err.cause.message === 'script boom',
  );
  assert.equal(liveTouchListeners(mock.state), 0);
  assert.equal(mock.state.resizeHandlers.length, 0);

  // Invalid font face bytes fail at shaper initialization (fail closed).
  const badFaceMock = createMockWx();
  await assert.rejects(
    createWxAirBoot({
      wx: badFaceMock.wx,
      screenCanvas: badFaceMock.state.screenCanvas,
      html: UI_HTML,
      fontFaces: { TestSans: new Uint8Array([1, 2, 3, 4]) },
      fontFamily: 'TestSans',
    }),
    (err) => err instanceof WxAirBootError && err.code === WX_AIR_BOOT_ERROR_CODES.FONT_SHAPER_FAILED,
  );
  assert.equal(getAnimKernelAdapter(), null, 'M306: failed boot after adapter binding clears the module-level adapter');
  assert.equal(liveTouchListeners(badFaceMock.state), 0);
  assert.equal(badFaceMock.state.resizeHandlers.length, 0);

  // WXWebAssembly path failure fails the boot with the unified-core loader error as cause.
  const failWasmMock = createMockWx({ failWasm: true });
  await assert.rejects(
    createWxAirBoot({
      wx: failWasmMock.wx,
      screenCanvas: failWasmMock.state.screenCanvas,
      html: UI_HTML,
      fontFaces: { TestSans: TTF },
      fontFamily: 'TestSans',
    }),
    (err) => err instanceof WxAirBootError
      && err.code === WX_AIR_BOOT_ERROR_CODES.CORE_WASM_FAILED
      && err.cause instanceof Error
      && err.cause.code === 'WX_WASM_CORE_UNAVAILABLE',
  );
  assert.equal(liveTouchListeners(failWasmMock.state), 0);
  assert.equal(failWasmMock.state.resizeHandlers.length, 0);

  // M354: legacy two-wasm options are unknown keys under the strict allowlist
  // and fail closed before any instantiate or host subscription.
  const legacyMock = createMockWx();
  for (const legacyOpts of [
    { fontWasmPackagePath: 'audit-wasm/audit_font_shaper.wasm' },
    { layoutWasmPackagePath: 'audit-wasm/audit_layout_kernel.wasm' },
    { fontWasmBytes: WASM },
    { legacyTwoWasm: true },
  ]) {
    await assert.rejects(
      createWxAirBoot({
        wx: legacyMock.wx,
        screenCanvas: legacyMock.state.screenCanvas,
        html: UI_HTML,
        fontFaces: { TestSans: TTF },
        fontFamily: 'TestSans',
        ...legacyOpts,
      }),
      (err) => err instanceof WxAirBootError
        && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS
        && /unknown option/.test(err.message)
        && Object.keys(legacyOpts)
          .filter((key) => !WX_AIR_BOOT_OPTION_KEYS.includes(key))
          .every((key) => err.message.includes(key)),
    );
  }
  assert.equal(legacyMock.state.wasmCalls.length, 0, 'legacy wasm options must not instantiate anything');
  assert.equal(liveTouchListeners(legacyMock.state), 0);
  assert.equal(legacyMock.state.resizeHandlers.length, 0);

  // WebGL2 missing fails closed at assembly creation (no fallback context).
  const noGlMock = createMockWx({
    screenCanvas: {
      width: 390,
      height: 844,
      getContext() { return null; },
    },
  });
  await assert.rejects(
    createWxAirBoot({
      wx: noGlMock.wx,
      screenCanvas: noGlMock.state.screenCanvas,
      html: UI_HTML,
      fontFaces: { TestSans: TTF },
      fontFamily: 'TestSans',
    }),
    (err) => err instanceof WxAirBootError && err.code === WX_AIR_BOOT_ERROR_CODES.ASSEMBLY_FAILED,
  );
  assert.equal(liveTouchListeners(noGlMock.state), 0);
  assert.equal(noGlMock.state.resizeHandlers.length, 0);

  // Host loadFont failure surfaces as READY_FAILED and tears the host down.
  const noFsMock = createMockWx({ noFileSystem: true, noLoadFont: true });
  await assert.rejects(
    createWxAirBoot({
      wx: noFsMock.wx,
      screenCanvas: noFsMock.state.screenCanvas,
      html: UI_HTML,
      fontFaces: { TestSans: TTF },
      fontFamily: 'TestSans',
    }),
    (err) => err instanceof WxAirBootError
      && err.code === WX_AIR_BOOT_ERROR_CODES.READY_FAILED
      && err.cause && err.cause.code === 'AIR_ASSEMBLY_FONT_LOAD_FAILED',
  );
  assert.equal(liveTouchListeners(noFsMock.state), 0);
  assert.equal(noFsMock.state.resizeHandlers.length, 0);
});

// ---------------------------------------------------------------------------
// M354: strict createWxAirBoot option allowlist
// ---------------------------------------------------------------------------
test('M354 strict option allowlist: unknown/retired keys fail closed INVALID_OPTIONS and documented forwarding keys still forward verbatim', async () => {
  assert.equal(new Set(WX_AIR_BOOT_OPTION_KEYS).size, WX_AIR_BOOT_OPTION_KEYS.length, 'allowlist keys are unique');
  const retiredKeys = [
    'cssTexts',
    'fontMetricsProvider',
    'metricsProvider',
    'strictFontAsset',
    'legacyTwoWasm',
    'fontWasmPackagePath',
    'fontWasmBytes',
    'packagePath',
    'wasmBytes',
    'layoutWasmPackagePath',
    'layoutWasmBytes',
    'layoutWasmModule',
    'layoutWasmInstance',
    'layoutInstance',
    'layoutExports',
    'layoutWasmExports',
    'coreWasmBytes',
    'renderPlanFallback',
    'styleKernelMode',
    'renderPlanMode',
  ];
  for (const key of retiredKeys) {
    assert.equal(WX_AIR_BOOT_OPTION_KEYS.includes(key), false, `${key} must not be allowlisted`);
  }
  for (const key of [
    'wx', 'html', 'doc', 'window', 'runGameScripts', 'viewport', 'connectInput',
    'precompiledRules', 'keyframes', 'keyframesOf', 'getKeyframes', 'fontFaces', 'faces',
    'fontBytes', 'fontFamily', 'faceIndex', 'weight', 'style', 'fontDefaults', 'fontSizePx',
    'defaultFontSizePx', 'fontAsset', 'fontAssets', 'fontAssetFamily', 'coreExports',
    'coreInstance', 'coreWasmInstance', 'coreWasmModule', 'coreWasmPackagePath', 'host',
    'wxWebAssembly', 'screenCanvas', 'fontShaperOptions', 'brPackagePath',
    'instantiateWxWasmFn',
    'clickThresholdPx', 'getSideTables', 'scheduler', 'packOptions', 'atlasOptions',
  ]) {
    assert.equal(WX_AIR_BOOT_OPTION_KEYS.includes(key), true, `${key} must be allowlisted`);
  }

  // Unknown keys fail closed before any host/wasm work.
  for (const unknown of [
    { bogusOption: 1 },
    { cssTexts: ['.a{}'] },
    { strictFontAsset: false },
    { zzzUnknown: 1, aaaUnknown: 2 },
  ]) {
    const mock = createMockWx();
    await assert.rejects(
      createWxAirBoot({
        wx: mock.wx,
        screenCanvas: mock.state.screenCanvas,
        html: UI_HTML,
        fontFaces: { TestSans: TTF },
        fontFamily: 'TestSans',
        ...unknown,
      }),
      (err) => err instanceof WxAirBootError
        && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS
        && err.errCode === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS
        && /unknown option/.test(err.message)
        && /WX_AIR_BOOT_OPTION_KEYS/.test(err.message)
        && Object.keys(unknown).every((key) => err.message.includes(JSON.stringify(key))),
      JSON.stringify(Object.keys(unknown)),
    );
    assert.equal(mock.state.wasmCalls.length, 0, 'unknown option must not instantiate wasm');
    assert.equal(liveTouchListeners(mock.state), 0, 'unknown option must not subscribe touch');
    assert.equal(mock.state.resizeHandlers.length, 0, 'unknown option must not subscribe resize');
  }
  {
    const multiMock = createMockWx();
    await assert.rejects(
      createWxAirBoot({
        wx: multiMock.wx,
        screenCanvas: multiMock.state.screenCanvas,
        html: UI_HTML,
        fontFaces: { TestSans: TTF },
        fontFamily: 'TestSans',
        zzzUnknown: 1,
        aaaUnknown: 2,
      }),
      (err) => err instanceof WxAirBootError
        && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS
        && err.message.includes('unknown options "aaaUnknown", "zzzUnknown"'),
    );
  }

  // Documented forwarding keys still forward verbatim: pinned viewport reaches
  // the assembly and connectInput:false suppresses the input bridge subscription.
  const forwardMock = createMockWx();
  const forwardBoot = await createWxAirBoot({
    wx: forwardMock.wx,
    screenCanvas: forwardMock.state.screenCanvas,
    html: UI_HTML,
    fontFaces: { TestSans: TTF },
    fontFamily: 'TestSans',
    viewport: { width: 320, height: 480, dpr: 1 },
    connectInput: false,
  });
  try {
    assert.deepEqual(forwardBoot.assembly.getStats().viewport, { width: 320, height: 480, dpr: 1 });
    assert.equal(forwardBoot.inputBridge.getState().connected, false);
    assert.equal(forwardBoot.stats.input.connects, 0);
    assert.equal(forwardBoot.renderFrame(16).rendered, true);
  } finally {
    forwardBoot.dispose();
  }
});

// ---------------------------------------------------------------------------
// Phase F: precompiled APR1 rules + @keyframes injection on the wx boot path
// ---------------------------------------------------------------------------
test('Phase F precompiledRules: byte/ArrayBuffer/view/table normalization reaches assembly with cssStats.precompiled=true and zero CSS text compile', async () => {
  const css = '.box { width: 80px; height: 40px; background: #00ff00; }';
  const html = `<html><head><style>${css}</style></head><body><div class="box"></div></body></html>`;
  const baked = bakeCssTextsToPrecompiledTable([css]);

  const run = async (precompiledRules, extra = {}) => {
    const mock = createMockWx();
    const boot = await createWxAirBoot({
      wx: mock.wx,
      screenCanvas: mock.state.screenCanvas,
      html,
      fontFaces: { TestSans: TTF },
      fontFamily: 'TestSans',
      precompiledRules,
      ...extra,
    });
    return { mock, boot };
  };

  for (const [label, value] of [
    ['Uint8Array', baked.bytes],
    ['ArrayBuffer', baked.bytes.buffer.slice(baked.bytes.byteOffset, baked.bytes.byteOffset + baked.bytes.byteLength)],
    ['offset Uint8Array view', (() => {
      const padded = new Uint8Array(baked.bytes.byteLength + 8);
      padded.set(baked.bytes, 4);
      return new Uint8Array(padded.buffer, 4, baked.bytes.byteLength);
    })()],
  ]) {
    const { boot } = await run(value);
    try {
      const cssStats = boot.assembly.getStats().css;
      assert.equal(cssStats.precompiled, true, `${label}: cssStats.precompiled`);
      assert.equal(cssStats.sourceCount, 0, `${label}: css text must not be collected/compiled`);
      assert.equal(cssStats.ruleCount, baked.ruleCount, `${label}: ruleCount from table`);
      const box = boot.doc.querySelector('.box');
      const frame = boot.renderFrame(16);
      assert.equal(frame.rendered, true, label);
      assert.equal(boot.runtime.getLayoutBox(box).w, 80, label);
      assert.equal(boot.runtime.getLayoutBox(box).h, 40, label);
    } finally {
      boot.dispose();
    }
  }

  // M453/M508/M226: the kernel-only style path requires APR1 bytes; a decoded
  // rule table object is rejected fail-closed. The removed mode option key is
  // an unknown option and fails closed via the strict schema allowlist.
  await assert.rejects(
    run(baked.table),
    (err) => err instanceof WxAirBootError
      && err.code === WX_AIR_BOOT_ERROR_CODES.ASSEMBLY_FAILED
      && /requires options\.precompiledRules as APR1 v1 bytes/.test(err.message),
    'default kernel style mode rejects decoded rule tables fail-closed',
  );
  {
    const retiredMock = createMockWx();
    await assert.rejects(
      createWxAirBoot({
        wx: retiredMock.wx,
        screenCanvas: retiredMock.state.screenCanvas,
        html,
        fontFaces: { TestSans: TTF },
        fontFamily: 'TestSans',
        precompiledRules: baked.table,
        styleKernelMode: 'js',
      }),
      (err) => err instanceof WxAirBootError
        && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS
        && /unknown option/.test(err.message)
        && /WX_AIR_BOOT_OPTION_KEYS/.test(err.message)
        && err.message.includes('"styleKernelMode"')
        && !/is retired/.test(err.message),
      'removed styleKernelMode key fails closed via the strict allowlist',
    );
    assert.equal(retiredMock.state.wasmCalls.length, 0, 'unknown option must fail before wasm work');
  }

  // Invalid values fail closed before any assembly is created.
  const invalidMock = createMockWx();
  const base = {
    wx: invalidMock.wx,
    screenCanvas: invalidMock.state.screenCanvas,
    html,
    fontFaces: { TestSans: TTF },
    fontFamily: 'TestSans',
  };
  for (const [label, value, code] of [
    ['number', 42, WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS],
    ['object without rules', { version: 1 }, WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS],
    ['empty bytes', new Uint8Array(0), WX_AIR_BOOT_ERROR_CODES.PRECOMPILED_RULES_INVALID],
    ['bad magic bytes', new Uint8Array(16).fill(7), WX_AIR_BOOT_ERROR_CODES.PRECOMPILED_RULES_INVALID],
    ['truncated APR1 bytes', baked.bytes.subarray(0, 20), WX_AIR_BOOT_ERROR_CODES.ASSEMBLY_FAILED],
  ]) {
    await assert.rejects(
      createWxAirBoot({ ...base, precompiledRules: value }),
      (err) => err instanceof WxAirBootError && err.code === code,
      label,
    );
  }
  assert.equal(liveTouchListeners(invalidMock.state), 0, 'no host subscriptions leak on validation failures');
});

test('Phase F keyframes: options.keyframes alias drives an explicit assembly keyframes provider (no CSS text compile arm)', async () => {
  const css = '@keyframes fade { from { opacity: 0; } to { opacity: 1; } } .box { width: 80px; height: 40px; animation: fade 2s linear; }';
  const html = `<html><head><style>${css}</style></head><body><div class="box"></div></body></html>`;
  const baked = bakeCssTextsToPrecompiledTable([css]);
  assert.equal(baked.keyframesCount, 1);

  // Precompiled rules + sidecar blocks injected through the wx `keyframes` alias.
  const preMock = createMockWx();
  const preBoot = await createWxAirBoot({
    wx: preMock.wx,
    screenCanvas: preMock.state.screenCanvas,
    html,
    precompiledRules: baked.bytes,
    keyframes: JSON.parse(JSON.stringify(baked.keyframes)),
    fontFaces: { TestSans: TTF },
    fontFamily: 'TestSans',
  });
  try {
    const preCss = preBoot.assembly.getStats().css;
    assert.equal(preCss.precompiled, true);
    assert.equal(preCss.sourceCount, 0);
    assert.equal(preCss.keyframesCount, 0, 'APR1 path leaves resolver registry empty; provider supplies frames');
    assert.equal(preBoot.assembly.getStats().animation.keyframesProvider, 'explicit');

    const sidecarProvider = baked.keyframes;
    const animation = { opacity: 1, animation: 'fade 2s linear' };
    for (const [timeMs, expected] of [[0, 0], [250, 0.125], [500, 0.25], [1000, 0.5], [1500, 0.75]]) {
      const sampled = sampleAnimatedStyle({ style: animation, keyframesOf: sidecarProvider, timeMs });
      assert.ok(sampled, `sample present at ${timeMs}`);
      assert.ok(Math.abs(sampled.opacity - expected) <= 1e-6, `opacity ${sampled.opacity} at ${timeMs} != ${expected}`);
    }
    const box = preBoot.doc.querySelector('.box');
    const frame = preBoot.renderFrame(500);
    assert.equal(frame.rendered, true);
    assert.equal(preBoot.runtime.getLayoutBox(box).w, 80);
    assert.equal(preBoot.runtime.getLayoutBox(box).h, 40);
    assert.equal(preBoot.assembly.getStats().animation.keyframesProvider, 'explicit');
  } finally {
    preBoot.dispose();
  }

  // Invalid keyframes alias type fails closed.
  const badMock = createMockWx();
  await assert.rejects(
    createWxAirBoot({
      wx: badMock.wx,
      screenCanvas: badMock.state.screenCanvas,
      html,
      keyframes: 42,
      fontFaces: { TestSans: TTF },
      fontFamily: 'TestSans',
    }),
    (err) => err instanceof WxAirBootError && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS,
  );
  assert.equal(liveTouchListeners(badMock.state), 0);

  // Final-form fail-closed gates (raw, no harness defaults): missing precompiled
  // rules, explicit CSS text, and raw .ttf-only metrics all reject before any
  // wasm instantiation or host subscription.
  const gateMock = createMockWx();
  await assert.rejects(
    rawCreateWxAirBoot({
      wx: gateMock.wx,
      screenCanvas: gateMock.state.screenCanvas,
      html,
      fontFaces: { TestSans: TTF },
      fontFamily: 'TestSans',
    }),
    (err) => err instanceof WxAirBootError && err.code === WX_AIR_BOOT_ERROR_CODES.PRECOMPILED_RULES_REQUIRED,
  );
  await assert.rejects(
    rawCreateWxAirBoot({
      wx: gateMock.wx,
      screenCanvas: gateMock.state.screenCanvas,
      html,
      precompiledRules: baked.bytes,
      cssTexts: ['.extra { color: red; }'],
      fontFaces: { TestSans: TTF },
      fontFamily: 'TestSans',
    }),
    (err) => err instanceof WxAirBootError
      && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS
      && /unknown option/.test(err.message)
      && err.message.includes('cssTexts'),
  );
  await assert.rejects(
    rawCreateWxAirBoot({
      wx: gateMock.wx,
      screenCanvas: gateMock.state.screenCanvas,
      html,
      precompiledRules: baked.bytes,
      fontFaces: { TestSans: TTF },
      fontFamily: 'TestSans',
    }),
    (err) => err instanceof WxAirBootError && err.code === WX_AIR_BOOT_ERROR_CODES.FONT_REQUIRED,
  );
  assert.equal(gateMock.state.wasmCalls.length, 0, 'rejected boots must not instantiate wasm');
  assert.equal(liveTouchListeners(gateMock.state), 0);
  assert.equal(gateMock.state.resizeHandlers.length, 0);
});


// Phase F F-3: FontAsset options forwarded through ASSEMBLY_OPTION_KEYS reach
// the assembly FontAsset provider; strict FontAsset coverage always fails
// closed and the retired strictFontAsset switch is rejected fail-closed.
test('Phase F F-3 FontAsset: options.fontAsset/fontAssetFamily activate the FontAsset metrics provider through createWxAirBoot', async () => {
  const baked = await bakeFontAsset({
    fontBytes: TTF,
    wasmBytes: WASM,
    codePoints: [65, 86, 0x4e00],
    kernScope: 'all',
  });
  const mock = createMockWx();
  const boot = await createWxAirBoot({
    wx: mock.wx,
    screenCanvas: mock.state.screenCanvas,
    html: UI_HTML,
    fontAsset: baked.bytes,
    fontAssetFamily: 'TestSans',
    fontFamily: 'TestSans',
  });
  try {
    assert.equal(boot.assembly.fontEngine.fontAssetBacked, true);
    assert.equal(boot.assembly.fontEngine.metricsProvider.fontAssetBacked, true);
    assert.equal(boot.fontMetricsProvider, boot.assembly.fontEngine.metricsProvider);
    const fontStats = boot.assembly.getStats().font;
    assert.equal(fontStats.metricsSource, 'font-asset');
    assert.equal(fontStats.fontAssetCount, 1);
    assert.deepEqual(fontStats.fontAssetFamilies, ['TestSans']);
    assert.deepEqual(boot.stats.font.openedFaces, [], 'FontAsset mode opens no raw shaper face');
    const advA = boot.fontMetricsProvider.getAdvance({ family: 'TestSans', sizePx: 16 }, 65);
    assert.ok(Math.abs(advA - 9.6) < 1e-6, `baked A advance at 16px = 9.6, got ${advA}`);
    assert.throws(
      () => boot.fontMetricsProvider.getAdvance({ family: 'TestSans', sizePx: 16 }, 66),
      (err) => err && err.code === 'AIR_FONT_ASSET_MISSING_ADVANCE',
      'uncovered code points always fail closed (no relaxed strictFontAsset mode)',
    );
    const frame = boot.renderFrame(16);
    assert.equal(frame.rendered, true);
    assert.ok(frame.drawCalls >= 1);
    assert.ok(frame.drawnGlyphs >= 2);
  } finally {
    boot.dispose();
  }

  // M273 retired strictFontAsset: both true and false fail closed at the wx level.
  for (const strictFontAsset of [true, false]) {
    const retiredMock = createMockWx();
    await assert.rejects(
      createWxAirBoot({
        wx: retiredMock.wx,
        screenCanvas: retiredMock.state.screenCanvas,
        html: UI_HTML,
        fontAsset: baked.bytes,
        fontAssetFamily: 'TestSans',
        fontFamily: 'TestSans',
        strictFontAsset,
      }),
      (err) => err instanceof WxAirBootError
        && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS
        && /strictFontAsset/.test(err.message),
      `strictFontAsset=${strictFontAsset}`,
    );
    assert.equal(retiredMock.state.wasmCalls.length, 0, 'strictFontAsset must fail before wasm instantiation');
    assert.equal(liveTouchListeners(retiredMock.state), 0, 'strictFontAsset must fail before host subscription');
  }
});

test('Phase F F-3: bootGame injects packaged font.faf1 and the real assembly reports fontAssetBacked=true / metricsSource=font-asset', async () => {
  const baked = await bakeFontAsset({
    fontBytes: TTF,
    wasmBytes: WASM,
    codePoints: [65, 86, 0x4e00],
    kernScope: 'all',
  });
  const mock = createMockWx();
  mock.wx.loadSubpackage = (request) => {
    if (request && typeof request.success === 'function') request.success({});
  };
  const bakedRules = bakeCssTextsToPrecompiledTable([UI_CSS_TEXT]);
  mock.state.files.set('games/audit-smoke/template.html', new Uint8Array(Buffer.from(UI_HTML, 'utf8')));
  mock.state.files.set('games/audit-smoke/rules.apr1', new Uint8Array(bakedRules.bytes));
  mock.state.files.set('games/audit-smoke/keyframes.json', new Uint8Array(Buffer.from(JSON.stringify({
    format: 'audit-wx-keyframes/1',
    version: 1,
    sourceCssSha256: bakedRules.sourceCssSha256,
    keyframes: bakedRules.keyframes,
  }), 'utf8')));
  mock.state.files.set('games/audit-smoke/font.faf1', new Uint8Array(baked.bytes));
  const entry = createWxEntry({
    wx: mock.wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    createAirBoot: createWxAirBoot,
  });
  await entry.loadSubpackage('audit-smoke');
  const controller = await entry.bootGame('audit-smoke', {
    screenCanvas: mock.state.screenCanvas,
    fontFamily: 'TestSans',
  });
  try {
    assert.equal(controller.assembly.fontEngine.fontAssetBacked, true);
    assert.equal(controller.assembly.fontEngine.metricsProvider.fontAssetBacked, true);
    const fontStats = controller.assembly.getStats().font;
    assert.equal(fontStats.metricsSource, 'font-asset');
    assert.equal(fontStats.fontAssetCount, 1);
    assert.deepEqual(fontStats.fontAssetFamilies, ['TestSans']);
    const frame = controller.renderFrame(0);
    assert.equal(frame.rendered, true, JSON.stringify(frame));
    assert.ok(frame.drawCalls >= 1);
  } finally {
    controller.dispose();
  }
});

test('M232/M256/M386 injected core fails closed on retired v1/v2-shaped export surfaces, wrong ABI version, or missing required CAP bits', async () => {
  const v5Bytes = readCoreWasmBytes();
  const v5Exports = (await WebAssembly.instantiate(v5Bytes, {})).instance.exports;
  const withoutExports = (prefixes) => {
    const reduced = {};
    for (const key of Object.keys(v5Exports)) {
      if (prefixes.some((prefix) => key.startsWith(prefix))) continue;
      reduced[key] = v5Exports[key];
    }
    return reduced;
  };
  // v1-shaped surface: no svg/anim/hit/arena/font namespaces.
  const v1ShapeExports = withoutExports(['air_svg_', 'air_anim_', 'air_hit_', 'air_arena_', 'fs_']);
  // v2-shaped surface: missing the additive v5 slice namespaces/exports.
  const v2ShapeExports = withoutExports(['air_style_selector_', 'air_style_value_', 'air_style_inline_', 'air_style_extras_', 'air_style_custom_props_']);

  const baseOpts = {
    screenCanvas: createMockWx({ noWasmHost: true }).state.screenCanvas,
    html: UI_HTML,
    fontFaces: { TestSans: TTF },
    fontFamily: 'TestSans',
  };

  // Retired v1-shaped exports fail the strict ABI 5 export profile.
  {
    const mock = createMockWx({ noWasmHost: true });
    await assert.rejects(
      () => createWxAirBoot({ ...baseOpts, wx: mock.wx, screenCanvas: mock.state.screenCanvas, coreExports: v1ShapeExports }),
      (e) => e instanceof WxAirBootError
        && e.code === WX_AIR_BOOT_ERROR_CODES.CORE_WASM_FAILED
        && e.cause && e.cause.code === 'WX_WASM_MISSING_EXPORTS',
    );
  }

  // Retired v2-shaped exports (missing the additive v5 slice exports) fail the
  // strict ABI 5 export profile.
  {
    const mock = createMockWx({ noWasmHost: true });
    await assert.rejects(
      () => createWxAirBoot({ ...baseOpts, wx: mock.wx, screenCanvas: mock.state.screenCanvas, coreExports: v2ShapeExports }),
      (e) => e instanceof WxAirBootError
        && e.code === WX_AIR_BOOT_ERROR_CODES.CORE_WASM_FAILED
        && e.cause && e.cause.code === 'WX_WASM_MISSING_EXPORTS',
    );
  }

  // A v5-shaped core reporting ABI 1, 2, 3 or 4 is rejected by verifyCoreWasmAbi.
  for (const wrongVersion of [1, 2, 3, 4]) {
    const mock = createMockWx({ noWasmHost: true });
    const wrongAbi = { ...v5Exports, air_core_abi_version: () => wrongVersion };
    await assert.rejects(
      () => createWxAirBoot({ ...baseOpts, wx: mock.wx, screenCanvas: mock.state.screenCanvas, coreExports: wrongAbi }),
      (e) => e instanceof WxAirBootError
        && e.code === WX_AIR_BOOT_ERROR_CODES.CORE_WASM_FAILED
        && e.cause && e.cause.code === 'WX_WASM_CORE_ABI_INVALID',
    );
  }

  // A v5 core without CAP_HIT_TEST (0x100) fails the required-capability check.
  {
    const mock = createMockWx({ noWasmHost: true });
    const noHit = { ...v5Exports, air_core_capabilities: () => 0x7ffffffe & ~0x100 };
    await assert.rejects(
      () => createWxAirBoot({ ...baseOpts, wx: mock.wx, screenCanvas: mock.state.screenCanvas, coreExports: noHit }),
      (e) => e instanceof WxAirBootError
        && e.code === WX_AIR_BOOT_ERROR_CODES.CORE_WASM_FAILED
        && e.cause && e.cause.code === 'WX_WASM_CORE_ABI_INVALID',
    );
  }

  // A v5 core without CAP_ARENA_HANDOFF (0x1000) fails the required-capability check.
  {
    const mock = createMockWx({ noWasmHost: true });
    const noArena = { ...v5Exports, air_core_capabilities: () => 0x7ffffffe & ~0x1000 };
    await assert.rejects(
      () => createWxAirBoot({ ...baseOpts, wx: mock.wx, screenCanvas: mock.state.screenCanvas, coreExports: noArena }),
      (e) => e instanceof WxAirBootError
        && e.code === WX_AIR_BOOT_ERROR_CODES.CORE_WASM_FAILED
        && e.cause && e.cause.code === 'WX_WASM_CORE_ABI_INVALID',
    );
  }
});

// ---------------------------------------------------------------------------
// M269/M226: terminal kernel-only contract — removed mode option keys fail
// closed via the strict WX_AIR_BOOT_OPTION_KEYS schema allowlist (generic
// unknown-option INVALID_OPTIONS; no per-legacy-name branches).
// ---------------------------------------------------------------------------
test('M269/M226 boot validation: removed mode option keys fail closed generic INVALID_OPTIONS before host/wasm work', async () => {
  const keys = ['styleKernelMode', 'renderPlanMode'];
  const values = ['js', 'kernel', null, 'wasm', 'JS', '', 1, 0, true, false, {}, []];
  for (const key of keys) {
    for (const value of values) {
      const mock = createMockWx();
      await assert.rejects(
        rawCreateWxAirBoot({
          wx: mock.wx,
          screenCanvas: mock.state.screenCanvas,
          html: UI_HTML,
          [key]: value,
        }),
        (e) => e instanceof WxAirBootError
          && e.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS
          && /unknown option/.test(e.message)
          && /WX_AIR_BOOT_OPTION_KEYS/.test(e.message)
          && e.message.includes(JSON.stringify(key))
          && !/is retired/.test(e.message),
        `${key}=${JSON.stringify(value)}`,
      );
      assert.equal(mock.state.wasmCalls.length, 0, `${key} unknown option must not instantiate wasm`);
      assert.equal(liveTouchListeners(mock.state), 0, `${key} unknown option must not subscribe touch`);
      assert.equal(mock.state.resizeHandlers.length, 0, `${key} unknown option must not subscribe resize`);
    }
  }
});

test('M269/M387 boot default fingerprint: unset boot options run the kernel-only core with removed mode getters absent (explicit js/null variants pinned)', async () => {
  const run = async (extra) => {
    const mock = createMockWx();
    const boot = await createWxAirBoot({
      wx: mock.wx,
      screenCanvas: mock.state.screenCanvas,
      html: UI_HTML,
      fontFaces: { TestSans: TTF },
      fontFamily: 'TestSans',
      ...extra,
    });
    try {
      const frame = boot.renderFrame(16);
      const stats = boot.assembly.getStats();
      return {
        assemblyHasStyleKernelMode: 'styleKernelMode' in boot.assembly,
        assemblyHasRenderPlanMode: 'renderPlanMode' in boot.assembly,
        runtimeHasRenderPlanMode: 'renderPlanMode' in boot.assembly.runtime,
        resolverHasStyleKernelMode: 'styleKernelMode' in boot.assembly.styleResolver,
        hasStyleKernelFacade: boot.assembly.styleKernelFacade !== null && boot.assembly.styleKernelFacade !== undefined,
        resolverFacadeBound: boot.assembly.styleResolver.kernelFacade === boot.assembly.styleKernelFacade,
        facadeReportMode: boot.assembly.styleKernelFacade ? boot.assembly.styleKernelFacade.report().mode : null,
        runtimeRenderPlanMode: boot.assembly.runtime.getStats().renderPlan.mode,
        frame: {
          rendered: frame.rendered,
          instanceCount: frame.instanceCount,
          drawCalls: frame.drawCalls,
          drawnBoxes: frame.drawnBoxes,
          drawnTextRuns: frame.drawnTextRuns,
          drawnGlyphs: frame.drawnGlyphs,
        },
        planBuilds: stats.planBuilds,
        kernelPlanBuilds: stats.kernelPlanBuilds,
        kernelFallbacks: stats.kernelFallbacks,
      };
    } finally {
      boot.dispose();
    }
  };

  const unset = await run({});
  assert.equal(unset.assemblyHasStyleKernelMode, false, 'removed assembly.styleKernelMode getter is absent');
  assert.equal(unset.assemblyHasRenderPlanMode, false, 'removed assembly.renderPlanMode getter is absent');
  assert.equal(unset.runtimeHasRenderPlanMode, false, 'removed runtime.renderPlanMode getter is absent');
  assert.equal(unset.resolverHasStyleKernelMode, false, 'removed styleResolver.styleKernelMode getter is absent');
  assert.equal(unset.hasStyleKernelFacade, true, 'default kernel-only boot builds the style kernel facade');
  assert.equal(unset.resolverFacadeBound, true, 'styleResolver view is backed by the kernel facade');
  assert.equal(unset.facadeReportMode, 'unified-core', 'style kernel facade reports the unified core binding');
  assert.equal(unset.runtimeRenderPlanMode, 'kernel', 'runtime render-plan telemetry reports kernel mode');
  assert.equal(unset.frame.rendered, true);
  assert.equal(unset.kernelPlanBuilds, 1, 'default frame uses the render-plan kernel adapter');
  assert.equal(unset.kernelFallbacks, 0, 'no silent JS fallback');
  assert.equal(unset.planBuilds, 1);

  // Removed mode keys are unknown options (any value, including null and
  // 'kernel'): the strict allowlist fails closed generically with
  // INVALID_OPTIONS before any host/wasm work.
  for (const key of ['styleKernelMode', 'renderPlanMode']) {
    for (const value of [null, 'kernel', 'js']) {
      const mock = createMockWx();
      await assert.rejects(
        createWxAirBoot({
          wx: mock.wx,
          screenCanvas: mock.state.screenCanvas,
          html: UI_HTML,
          fontFaces: { TestSans: TTF },
          fontFamily: 'TestSans',
          [key]: value,
        }),
        (err) => err instanceof WxAirBootError
          && err.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS
          && /unknown option/.test(err.message)
          && err.message.includes(JSON.stringify(key))
          && !/is retired/.test(err.message),
        `${key}=${JSON.stringify(value)} fails closed via the strict allowlist`,
      );
      assert.equal(mock.state.wasmCalls.length, 0, `${key} must fail before wasm instantiation`);
    }
  }
});

test('M269/M226 boot kernel-only: default style/render-plan path resolves the unified core', async () => {
  const renderMock = createMockWx();
  const renderBoot = await createWxAirBoot({
    wx: renderMock.wx,
    screenCanvas: renderMock.state.screenCanvas,
    html: UI_HTML,
    fontFaces: { TestSans: TTF },
    fontFamily: 'TestSans',
  });
  try {
    assert.equal('renderPlanMode' in renderBoot.assembly, false, 'removed assembly.renderPlanMode getter is absent');
    assert.equal('renderPlanMode' in renderBoot.assembly.runtime, false, 'removed runtime.renderPlanMode getter is absent');
    assert.equal('styleKernelMode' in renderBoot.assembly, false, 'removed assembly.styleKernelMode getter is absent');
    assert.equal(renderBoot.assembly.runtime.getStats().renderPlan.mode, 'kernel', 'runtime render-plan telemetry reports kernel mode');
    const frame = renderBoot.renderFrame(16);
    assert.equal(frame.rendered, true, JSON.stringify(frame));
    assert.ok(frame.drawCalls >= 1, 'kernel-only frame submitted WebGL2 draws');
    const stats = renderBoot.assembly.getStats();
    assert.equal(stats.kernelPlanBuilds, 1, 'render plan built through the kernel adapter');
    assert.equal(stats.kernelFallbacks, 0, 'no silent JS fallback');
    assert.equal(stats.planBuilds, 1);
  } finally {
    renderBoot.dispose();
  }

  const styleMock = createMockWx();
  const styleBoot = await createWxAirBoot({
    wx: styleMock.wx,
    screenCanvas: styleMock.state.screenCanvas,
    html: UI_HTML,
    fontFaces: { TestSans: TTF },
    fontFamily: 'TestSans',
  });
  try {
    assert.equal('styleKernelMode' in styleBoot.assembly, false, 'removed assembly.styleKernelMode getter is absent');
    assert.equal('styleKernelMode' in styleBoot.assembly.styleResolver, false, 'removed styleResolver.styleKernelMode getter is absent');
    assert.equal('renderPlanMode' in styleBoot.assembly, false, 'removed assembly.renderPlanMode getter is absent');
    assert.ok(styleBoot.assembly.styleKernelFacade, 'style kernel facade built from the unified core binding');
    assert.equal(styleBoot.assembly.styleResolver.kernelFacade, styleBoot.assembly.styleKernelFacade, 'styleResolver view is backed by the kernel facade');
    assert.equal(styleBoot.assembly.styleKernelFacade.report().mode, 'unified-core', 'style kernel facade reports the unified core binding');
    assert.equal(styleBoot.assembly.styleKernelFacade.report().kernelKind, 'adapter');
    assert.equal(styleBoot.assembly.styleResolver.mode, 'unified-core');
    const styleFrame = styleBoot.renderFrame(16);
    assert.equal(styleFrame.rendered, true, JSON.stringify(styleFrame));
    assert.ok(styleBoot.assembly.styleResolver.stats.recomputedCount > 0, 'kernel style resolver resolved the tree');
    const styleCard = styleBoot.doc.getElementById('card');
    const styleCardV2 = styleBoot.assembly.styleResolver.getStyleRecordV2(styleCard);
    assert.ok(styleCardV2 instanceof Uint32Array && styleCardV2.length === 128, 'kernel resolver exposes the 128-word v2 row');
  } finally {
    styleBoot.dispose();
  }
});

test('M269/M226 bootGame -> real createWxAirBoot -> assembly: default kernel path end-to-end, removed mode keys fail closed', async () => {
  const setupEntry = () => {
    const mock = createMockWx();
    mock.wx.loadSubpackage = (request) => {
      if (request && typeof request.success === 'function') request.success({});
    };
    const bakedRules = bakeCssTextsToPrecompiledTable([UI_CSS_TEXT]);
    mock.state.files.set('games/audit-smoke/template.html', new Uint8Array(Buffer.from(UI_HTML, 'utf8')));
    mock.state.files.set('games/audit-smoke/rules.apr1', new Uint8Array(bakedRules.bytes));
    mock.state.files.set('games/audit-smoke/keyframes.json', new Uint8Array(Buffer.from(JSON.stringify({
      format: 'audit-wx-keyframes/1',
      version: 1,
      sourceCssSha256: bakedRules.sourceCssSha256,
      keyframes: bakedRules.keyframes,
    }), 'utf8')));
    mock.state.files.set('games/audit-smoke/font.faf1', new Uint8Array(TEST_FONT_ASSET_BYTES));
    const entry = createWxEntry({
      wx: mock.wx,
      subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
      createAirBoot: rawCreateWxAirBoot,
    });
    return { mock, entry };
  };

  const { mock, entry } = setupEntry();
  await entry.loadSubpackage('audit-smoke');

  const defaults = await entry.bootGame('audit-smoke', {
    screenCanvas: mock.state.screenCanvas,
    fontFamily: 'TestSans',
  });
  try {
    assert.equal('styleKernelMode' in defaults.assembly, false, 'removed assembly.styleKernelMode getter is absent');
    assert.equal('renderPlanMode' in defaults.assembly, false, 'removed assembly.renderPlanMode getter is absent');
    assert.equal('renderPlanMode' in defaults.assembly.runtime, false, 'removed runtime.renderPlanMode getter is absent');
    assert.ok(defaults.assembly.styleKernelFacade, 'bootGame default boot builds the style kernel facade');
    assert.equal(defaults.assembly.styleResolver.kernelFacade, defaults.assembly.styleKernelFacade, 'styleResolver view is backed by the kernel facade');
    assert.equal(defaults.assembly.styleKernelFacade.report().mode, 'unified-core', 'style kernel facade reports the unified core binding');
    assert.equal(defaults.assembly.runtime.getStats().renderPlan.mode, 'kernel', 'runtime render-plan telemetry reports kernel mode');
  } finally {
    defaults.dispose();
  }

  // Removed mode keys are unknown bootGame options: generic INVALID_OPTIONS
  // fail-closed before any package asset read.
  for (const key of ['styleKernelMode', 'renderPlanMode']) {
    await assert.rejects(
      entry.bootGame('audit-smoke', {
        screenCanvas: mock.state.screenCanvas,
        fontFamily: 'TestSans',
        [key]: 'kernel',
      }),
      (err) => err instanceof Error
        && err.code === 'WX_ENTRY_INVALID_OPTIONS'
        && /unknown option/.test(err.message)
        && err.message.includes(JSON.stringify(key))
        && !/is retired/.test(err.message),
      `${key} is rejected by the strict bootGame allowlist`,
    );
  }

  const kernel = await entry.bootGame('audit-smoke', {
    screenCanvas: mock.state.screenCanvas,
    fontFamily: 'TestSans',
  });
  try {
    assert.equal('styleKernelMode' in kernel.assembly, false, 'removed assembly.styleKernelMode getter is absent');
    assert.equal('renderPlanMode' in kernel.assembly, false, 'removed assembly.renderPlanMode getter is absent');
    assert.equal('renderPlanMode' in kernel.assembly.runtime, false, 'removed runtime.renderPlanMode getter is absent');
    assert.equal(kernel.assembly.runtime.getStats().renderPlan.mode, 'kernel');
    const frame = kernel.renderFrame(16);
    assert.equal(frame.rendered, true, JSON.stringify(frame));
    assert.ok(frame.drawCalls >= 1);
    assert.equal(kernel.assembly.getStats().kernelPlanBuilds, 1);
    assert.equal(kernel.assembly.getStats().kernelFallbacks, 0);
  } finally {
    kernel.dispose();
  }
});

// ---------------------------------------------------------------------------
// M306: wx animation kernel adapter binding (CAP_ANIM 0x400)
// ---------------------------------------------------------------------------
function readInstanceAttrib(draw, location, instanceIndex) {
  if (!draw || !Array.isArray(draw.vaoAttribs)) return null;
  const a = draw.vaoAttribs.find((entry) => entry.location === location);
  if (!a || !a.buffer || !a.buffer.bytes) return null;
  const divisor = a.divisor || 0;
  const element = divisor > 0 ? Math.floor(instanceIndex / divisor) : 0;
  const byteBase = a.offset + element * (a.stride || 0);
  if (byteBase + a.size * 4 > a.buffer.bytes.byteLength) return null;
  const f32 = new Float32Array(a.buffer.bytes.buffer, a.buffer.bytes.byteOffset + byteBase, a.size);
  return Array.from(f32);
}

function decodeInstancedDraws(draws) {
  const out = [];
  for (const draw of draws) {
    if (!draw || draw.type !== 'drawArraysInstanced') continue;
    for (let i = 0; i < draw.instances; i += 1) {
      const params = readInstanceAttrib(draw, 6, i);
      out.push({
        posSize: readInstanceAttrib(draw, 1, i),
        matLoc1: readInstanceAttrib(draw, 2, i),
        matLoc2: readInstanceAttrib(draw, 3, i),
        color: readInstanceAttrib(draw, 5, i),
        params,
        kind: params ? params[0] : null,
      });
    }
  }
  return out;
}

const ANIM_BOX_CSS = '@keyframes fade-move { from { opacity: 0; transform: translateX(0px); } to { opacity: 1; transform: translateX(10px); } }'
  + ' .box { width: 100px; height: 40px; background: #ff0000; animation: fade-move 2s linear; }';
const ANIM_BOX_HTML = `<html><head><style>${ANIM_BOX_CSS}</style></head><body><div class="box"></div></body></html>`;
const ANIM_BOX_RULES = bakeCssTextsToPrecompiledTable([ANIM_BOX_CSS]);

function animBoxInstances(draws) {
  return decodeInstancedDraws(draws).filter((inst) => inst.kind === 1
    && inst.posSize && inst.posSize[2] === 100 && inst.posSize[3] === 40);
}

test('M306 wx-air-boot binds the unified core as the module-level animation kernel adapter and clears it on dispose', async () => {
  assert.equal(getAnimKernelAdapter(), null, 'module-level adapter is unbound before boot');
  const mock = createMockWx();
  const boot = await createWxAirBoot({
    wx: mock.wx,
    screenCanvas: mock.state.screenCanvas,
    html: UI_HTML,
    fontFaces: { TestSans: TTF },
    fontFamily: 'TestSans',
  });
  let bound = null;
  try {
    bound = getAnimKernelAdapter();
    assert.ok(bound, 'boot binds the module-level animation kernel adapter');
    assert.equal(bound.namespace, 'anim');
    assert.equal(bound.abiVersion, 1);
    assert.equal(bound.coreAbiVersion, 5);
    assert.equal(bound.capabilityBit, 0x400);
    assert.equal(bound.capabilities, 0x7ffffffe);
    assert.equal(bound.hasCapability(), true);
    const animStats = boot.getStats().anim;
    assert.equal(animStats.bound, true);
    assert.equal(animStats.namespace, 'anim');
    assert.equal(animStats.abiVersion, 1);
    assert.equal(animStats.coreAbiVersion, 5);
    assert.equal(animStats.capabilities, 0x7ffffffe);
    assert.equal(animStats.capabilityBit, 0x400);
    assert.equal(boot.stats.anim.bound, true);
  } finally {
    boot.dispose();
  }
  assert.equal(getAnimKernelAdapter(), null, 'dispose clears the module-level binding when this boot owns it');
  assert.equal(boot.getStats().anim.bound, false);
  assert.equal(boot.getStats().anim.capabilities, 0x7ffffffe, 'adapter provenance stays reported after dispose');
});

test('M306 wx-air-boot fails closed when the injected core lacks CAP_ANIM and leaves no adapter bound', async () => {
  const v5Bytes = readCoreWasmBytes();
  const v5Exports = (await WebAssembly.instantiate(v5Bytes, {})).instance.exports;
  const noAnim = { ...v5Exports, air_core_capabilities: () => 0x7ffffffe & ~0x400 };
  assert.equal(getAnimKernelAdapter(), null);
  const mock = createMockWx();
  // ABI 5 requires all 30 linked capability bits, so a core missing CAP_ANIM is
  // rejected at the strict audit-core ABI validation before any adapter binds.
  await assert.rejects(
    createWxAirBoot({
      wx: mock.wx,
      screenCanvas: mock.state.screenCanvas,
      html: UI_HTML,
      fontFaces: { TestSans: TTF },
      fontFamily: 'TestSans',
      coreExports: noAnim,
    }),
    (err) => err instanceof WxAirBootError
      && err.code === WX_AIR_BOOT_ERROR_CODES.CORE_WASM_FAILED
      && err.cause && err.cause.code === 'WX_WASM_CORE_ABI_INVALID'
      && /lacks required capability bits/.test(err.cause.message),
  );
  assert.equal(getAnimKernelAdapter(), null, 'failed CAP_ANIM boot must not leave an adapter bound');
  assert.equal(mock.state.wasmCalls.length, 0, 'injected core path does not instantiate package wasm');
  assert.equal(liveTouchListeners(mock.state), 0);
});

test('M306 wx-air-boot samples @keyframes opacity/transform through the bound anim kernel adapter', async () => {
  const mock = createMockWx();
  const boot = await createWxAirBoot({
    wx: mock.wx,
    screenCanvas: mock.state.screenCanvas,
    html: ANIM_BOX_HTML,
    precompiledRules: ANIM_BOX_RULES.bytes,
    keyframes: JSON.parse(JSON.stringify(ANIM_BOX_RULES.keyframes)),
    fontFaces: { TestSans: TTF },
    fontFamily: 'TestSans',
  });
  let staticBoot = null;
  try {
    assert.ok(getAnimKernelAdapter(), 'adapter bound for the animated boot');
    assert.equal(boot.assembly.getStats().animation.keyframesProvider, 'explicit');

    const drawStart = mock.state.gl.state.draws.length;
    const frame500 = boot.renderFrame(500);
    assert.equal(frame500.rendered, true, JSON.stringify(frame500));
    const boxes500 = animBoxInstances(mock.state.gl.state.draws.slice(drawStart));
    assert.equal(boxes500.length, 1, `expected one 100x40 box instance, got ${JSON.stringify(boxes500)}`);
    assert.ok(Math.abs(boxes500[0].color[3] - 0.25) <= 1e-4, `opacity ${boxes500[0].color[3]} at 500ms != 0.25`);
    assert.ok(Math.abs(boxes500[0].matLoc2[0] - 2.5) <= 1e-4, `tx ${boxes500[0].matLoc2[0]} at 500ms != 2.5`);

    const drawMid = mock.state.gl.state.draws.length;
    const frame1000 = boot.renderFrame(1000);
    assert.equal(frame1000.rendered, true, JSON.stringify(frame1000));
    const boxes1000 = animBoxInstances(mock.state.gl.state.draws.slice(drawMid));
    assert.equal(boxes1000.length, 1, 'second frame draws one 100x40 box instance');
    assert.ok(Math.abs(boxes1000[0].color[3] - 0.5) <= 1e-4, `opacity ${boxes1000[0].color[3]} at 1000ms != 0.5`);
    assert.ok(Math.abs(boxes1000[0].matLoc2[0] - 5) <= 1e-4, `tx ${boxes1000[0].matLoc2[0]} at 1000ms != 5`);
    boot.dispose();
    assert.equal(getAnimKernelAdapter(), null);

    // Negative control: the same scene booted without the explicit keyframes
    // provider renders static opacity/transform (pre-M306 no-op), proving the
    // sampled values above come from the animation channel.
    const staticMock = createMockWx();
    staticBoot = await createWxAirBoot({
      wx: staticMock.wx,
      screenCanvas: staticMock.state.screenCanvas,
      html: ANIM_BOX_HTML,
      precompiledRules: ANIM_BOX_RULES.bytes,
      fontFaces: { TestSans: TTF },
      fontFamily: 'TestSans',
    });
    const staticDrawStart = staticMock.state.gl.state.draws.length;
    const staticFrame = staticBoot.renderFrame(500);
    assert.equal(staticFrame.rendered, true, JSON.stringify(staticFrame));
    const staticBoxes = animBoxInstances(staticMock.state.gl.state.draws.slice(staticDrawStart));
    assert.equal(staticBoxes.length, 1);
    assert.ok(Math.abs(staticBoxes[0].color[3] - 1) <= 1e-4, `no keyframes provider must render static opacity 1, got ${staticBoxes[0].color[3]}`);
    assert.ok(Math.abs(staticBoxes[0].matLoc2[0]) <= 1e-4, `no keyframes provider must render static transform 0, got ${staticBoxes[0].matLoc2[0]}`);
    staticBoot.dispose();
    staticBoot = null;
    assert.equal(getAnimKernelAdapter(), null);
  } finally {
    if (staticBoot) staticBoot.dispose();
    if (!boot.stats.disposed) boot.dispose();
  }
});

test('M306 wx-entry bootGame -> real createWxAirBoot: @keyframes sidecar animates through the bound anim kernel adapter', async () => {
  const mock = createMockWx();
  mock.wx.loadSubpackage = (request) => {
    if (request && typeof request.success === 'function') request.success({});
  };
  mock.state.files.set('games/anim-smoke/template.html', new Uint8Array(Buffer.from(ANIM_BOX_HTML, 'utf8')));
  mock.state.files.set('games/anim-smoke/rules.apr1', new Uint8Array(ANIM_BOX_RULES.bytes));
  mock.state.files.set('games/anim-smoke/keyframes.json', new Uint8Array(Buffer.from(JSON.stringify({
    format: 'audit-wx-keyframes/1',
    version: 1,
    sourceCssSha256: ANIM_BOX_RULES.sourceCssSha256,
    keyframes: ANIM_BOX_RULES.keyframes,
  }), 'utf8')));
  mock.state.files.set('games/anim-smoke/font.faf1', new Uint8Array(TEST_FONT_ASSET_BYTES));
  const entry = createWxEntry({
    wx: mock.wx,
    subpackages: [{ name: 'anim-smoke', root: 'games/anim-smoke' }],
    createAirBoot: rawCreateWxAirBoot,
  });
  await entry.loadSubpackage('anim-smoke');
  const controller = await entry.bootGame('anim-smoke', {
    screenCanvas: mock.state.screenCanvas,
    fontFamily: 'TestSans',
  });
  try {
    assert.ok(getAnimKernelAdapter(), 'bootGame binds the anim kernel adapter through wx-air-boot');
    assert.equal(controller.getStats().anim.bound, true);
    const drawStart = mock.state.gl.state.draws.length;
    const frame = controller.renderFrame(1000);
    assert.equal(frame.rendered, true, JSON.stringify(frame));
    const boxes = animBoxInstances(mock.state.gl.state.draws.slice(drawStart));
    assert.equal(boxes.length, 1, `expected one 100x40 box instance, got ${JSON.stringify(boxes)}`);
    assert.ok(Math.abs(boxes[0].color[3] - 0.5) <= 1e-4, `opacity ${boxes[0].color[3]} at 1000ms != 0.5`);
    assert.ok(Math.abs(boxes[0].matLoc2[0] - 5) <= 1e-4, `tx ${boxes[0].matLoc2[0]} at 1000ms != 5`);
  } finally {
    controller.dispose();
  }
  assert.equal(getAnimKernelAdapter(), null, 'entry controller dispose clears the anim kernel adapter binding');
});
