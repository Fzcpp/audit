// M1491: Phase E cutover wx-entry / build-wx / engine bundle to wx-air-boot.
// Pure Node, L1-static-file-bytes-only + L1-static-host-shim / mock-wx smoke:
// no Chrome, no WeChat DevTools, no external assets (mock WebGL2 + mock wx host
// + committed crates wasm + synthetic TTF built in-test).
//
// Covers:
// (a) buildWxPackage canonical subpackage layout: tiny main launcher, engine
//     bundle in audit-engine/game.js (global slot __AUDIT_WX_AIR_ENGINE__), both
//     audit wasm in audit-wasm/ at loader paths, baked template.html, package
//     gate PASS with real per-package budget accounting;
// (b) vm execution with codeGeneration { strings: false, wasm: true }: engine
//     bundle + generated launcher + createWxEntry().bootGame() boot
//     createWxAirBoot on one VirtualDocument, render frames with drawCalls > 0
//     and dispose cleanly; (b5) retired legacy fontWasmPackagePath /
//     layoutWasmPackagePath options are rejected fail-closed through
//     createWxEntry().bootGame() and a legacy-only host (no unified core)
//     fails closed instead of falling back to the standalone layout/font wasm;
// (c) static & runtime proof the legacy mountir chain is gone (bundle source,
//     module list, wx-entry source contain no mountPipeline / wx-mount-pipeline
//     / prototypes/mountir / font-shaper-rs / text-l1 / kernel-session / ir-wx);
// (d) no eval / new Function is ever invoked (vm strings:false enforces it).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { brotliDecompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { parse as acornParse } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import { scanSourceText } from '../../tools/wx-ir-audit/check-wx-sources.mjs';
import {
  ENGINE_BUNDLE_GLOBAL_KEY,
  ENGINE_BUNDLE_PACKAGE_PATH,
} from '../../tools/wx-build/engine-bundle.mjs';
import {
  WX_BUILD_AIR_FONT_FAMILY,
  WX_BUILD_AIR_TEMPLATE_PATH,
  WX_BUILD_ENGINE_BUNDLE_PATH,
  WX_BUILD_ENGINE_SUBPACKAGE,
  WX_BUILD_WASM_SUBPACKAGE,
  buildMinimalAir1,
  buildWxPackage,
} from '../../tools/wx-build/build-wx.mjs';
import {
  AUDIT_CORE_WASM_PACKAGE_PATHS,
  inspectWxPackageDir,
  runPackageGate,
} from '../../tools/wx-package-gate/package-gate.mjs';
import { bakeFontAsset } from '../../tools/font-asset-bake/bake-font-asset.mjs';
import {
  WX_ENTRY_AUDIT_ENGINE_SUBPACKAGE,
  WX_ENTRY_AUDIT_CORE_WASM_PATHS,
  WX_ENTRY_AUDIT_WASM_SUBPACKAGE,
  WX_ENTRY_DEFAULT_FONT_FAMILY,
  WX_ENTRY_ENGINE_GLOBAL_KEY,
} from '../../src/platform/wx/wx-entry.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const LAYOUT_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const FONT_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const CORE_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const CORE_BR_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm.br');
const CORE_WASM_EXPORT_COUNT = WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(CORE_WASM_PATH))).length;
const WX_ENTRY_SRC_PATH = path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-entry.mjs');

const FIXTURE_HTML = [
  '<html><head><style>',
  'html, body { margin: 0; padding: 0; width: 100%; height: 100%; }',
  `#card { display: flex; flex-direction: column; gap: 8px; width: 100%; height: 140px; background: linear-gradient(90deg, rgb(20, 30, 60), rgb(10, 60, 90)); border-radius: 12px; font-family: ${WX_ENTRY_DEFAULT_FONT_FAMILY}; font-size: 16px; color: #ffffff; }`,
  '#grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; width: 180px; height: 40px; }',
  '#btn { width: 120px; height: 36px; color: #ffffff; background: #223344; border-radius: 8px; }',
  '#card.wide { width: 240px; height: 140px; }',
  '</style></head><body>',
  '<div id="card">',
  '<div id="grid"><span id="cell-a">A</span><span id="cell-b">V</span></div>',
  '<button id="btn">AV</button>',
  '</div>',
  '</body></html>',
  '',
].join('\n');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function tick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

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


// ---------------------------------------------------------------------------
// Mock wx host for the AIR1 cutover package layout
// ---------------------------------------------------------------------------
const TTF = buildTestTtf();
const CUTOVER_FAF1 = new Uint8Array((await bakeFontAsset({
  fontBytes: TTF,
  codePoints: [65, 86, 0x4e00],
  kernScope: 'all',
})).bytes);

function createCutoverWxEnv(options = {}) {
  const state = {
    info: { windowWidth: 390, windowHeight: 844, pixelRatio: 2 },
    gl: createMockGL2({}),
    wasmCalls: [],
    loadFontCalls: [],
    canvasCalls: [],
    files: new Map(),
    pendingSubpackages: [],
    touchHandlers: { touchstart: [], touchmove: [], touchend: [], touchcancel: [] },
    resizeHandlers: [],
    rafId: 0,
    rafQueue: new Map(),
    cancelLog: [],
    makeGlyphCanvas: null,
  };
  for (const [rel, bytes] of options.files || []) state.files.set(rel, bytes);
  const screenCanvas = {
    width: 390,
    height: 844,
    getContext(type) {
      state.canvasCalls.push(`screen:${type}`);
      return type === 'webgl2' ? state.gl : null;
    },
  };
  state.screenCanvas = screenCanvas;
  let screenReturned = false;
  const wx = {
    getWindowInfo: () => ({ ...state.info }),
    getFileSystemManager: () => ({
      mkdirSync() {},
      writeFileSync(filePath, bytes) {
        state.files.set(filePath, bytes);
      },
      readFileSync(filePath) {
        if (!state.files.has(filePath)) throw new Error(`missing file ${filePath}`);
        return state.files.get(filePath);
      },
    }),
    loadFont(filePath) {
      state.loadFontCalls.push(filePath);
      return null;
    },
    loadSubpackage(opts) {
      state.pendingSubpackages.push(opts);
      if (options.autoSuccess === true && typeof opts.success === 'function') opts.success({});
    },
    preDownloadSubpackage(opts) {
      if (opts && typeof opts.success === 'function') opts.success({});
    },
    createCanvas() {
      state.canvasCalls.push('createCanvas');
      if (!screenReturned) {
        screenReturned = true;
        return screenCanvas;
      }
      if (typeof state.makeGlyphCanvas === 'function') return state.makeGlyphCanvas();
      return createMockGlyphCanvas();
    },
    requestAnimationFrame(cb) {
      state.rafId += 1;
      state.rafQueue.set(state.rafId, cb);
      return state.rafId;
    },
    cancelAnimationFrame(id) {
      state.cancelLog.push(id);
      state.rafQueue.delete(id);
    },
    onWindowResize(fn) {
      state.resizeHandlers.push(fn);
    },
    offWindowResize(fn) {
      const idx = state.resizeHandlers.indexOf(fn);
      if (idx >= 0) state.resizeHandlers.splice(idx, 1);
    },
    WXWebAssembly: {
      instantiate(packagePath, imports) {
        state.wasmCalls.push(packagePath);
        const bytes = state.files.get(packagePath);
        if (!bytes) return Promise.reject(new Error(`mock WXWebAssembly: missing package wasm ${packagePath}`));
        const raw = /\.wasm\.br$/i.test(packagePath)
          ? new Uint8Array(brotliDecompressSync(new Uint8Array(bytes)))
          : new Uint8Array(bytes);
        return WebAssembly.instantiate(raw, imports || {});
      },
    },
  };
  for (const [onName, offName, key] of [
    ['onTouchStart', 'offTouchStart', 'touchstart'],
    ['onTouchMove', 'offTouchMove', 'touchmove'],
    ['onTouchEnd', 'offTouchEnd', 'touchend'],
    ['onTouchCancel', 'offTouchCancel', 'touchcancel'],
  ]) {
    wx[onName] = (fn) => state.touchHandlers[key].push(fn);
    wx[offName] = (fn) => {
      const list = state.touchHandlers[key];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    };
  }
  return { wx, state };
}

function liveTouchListeners(state) {
  return state.touchHandlers.touchstart.length
    + state.touchHandlers.touchmove.length
    + state.touchHandlers.touchend.length
    + state.touchHandlers.touchcancel.length;
}

// The wx runtime code executes inside the vm realm, so glyph pixel buffers
// returned from wx canvas getImageData must be vm-realm typed arrays (the
// runtime checks `imageData.data instanceof Uint8ClampedArray`). This fixture
// is injected into the vm context and used by the outer mock wx.canvas factory.
const VM_GLYPH_CANVAS_SOURCE = [
  'globalThis.__makeCutoverGlyphCanvas = function () {',
  "  var font = '';",
  "  var fillStyle = '';",
  '  var ctx = {',
  '    get font() { return font; },',
  '    set font(v) { font = v; },',
  "    textBaseline: '',",
  "    textAlign: '',",
  '    get fillStyle() { return fillStyle; },',
  '    set fillStyle(v) { fillStyle = v; },',
  '    measureText: function () {',
  '      var m = /([0-9.]+)px/.exec(font);',
  '      var size = m ? Number(m[1]) : 16;',
  '      var width = size * 0.6;',
  '      return { width: width, actualBoundingBoxLeft: 0, actualBoundingBoxRight: width, actualBoundingBoxAscent: 0.8 * size, actualBoundingBoxDescent: 0.2 * size };',
  '    },',
  '    clearRect: function () {},',
  '    fillText: function () {},',
  '    getImageData: function (x, y, w, h) {',
  '      var data = new Uint8ClampedArray(w * h * 4);',
  '      for (var i = 0; i < w * h; i += 1) data[i * 4 + 3] = (i * 17 + 1) & 0xff;',
  '      return { width: w, height: h, data: data };',
  '    },',
  '  };',
  '  return { width: 0, height: 0, getContext: function (type) { return type === \'2d\' ? ctx : null; } };',
  '};',
].join('\n');

function prepareVmContext(sandbox, ctx, env) {
  vm.runInContext(VM_GLYPH_CANVAS_SOURCE, ctx, { filename: 'vm-glyph-canvas-fixture.js' });
  env.state.makeGlyphCanvas = () => sandbox.__makeCutoverGlyphCanvas();
}

function collectPackageFiles(outDir) {
  const map = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        const rel = path.relative(outDir, abs).split(path.sep).join('/');
        map.set(rel, new Uint8Array(fs.readFileSync(abs)));
      }
    }
  };
  walk(outDir);
  return map;
}

function buildCutoverFixture(tmp) {
  const fontHost = path.join(tmp, 'ui.ttf');
  fs.writeFileSync(fontHost, TTF);
  const built = buildWxPackage({
    cwd: tmp,
    synthetic: true,
    gameId: 'audit-smoke',
    outDir: 'out/air1',
    fontSource: fontHost,
    templateHtml: FIXTURE_HTML,
    fontAssetBake: false,
    fontAssets: [{ bytes: CUTOVER_FAF1, fileName: 'font.faf1', subpackage: 'audit-smoke' }],
    engineBundle: true,
  });
  const outDir = built.outDir;
  const bundleSrc = fs.readFileSync(path.join(outDir, ENGINE_BUNDLE_PACKAGE_PATH), 'utf8');
  const launcherSrc = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
  const subSrc = fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', 'game.js'), 'utf8');
  const files = collectPackageFiles(outDir);
  return { built, outDir, bundleSrc, launcherSrc, subSrc, files };
}

// ---------------------------------------------------------------------------
// (a) package layout, package-gate and budgets
// ---------------------------------------------------------------------------
test('M1491 (a) canonical subpackage layout: tiny main launcher, audit-engine + audit-wasm subpackages, gate PASS with real budgets', () => {
  assert.equal(WX_BUILD_ENGINE_BUNDLE_PATH, 'audit-engine/game.js');
  assert.equal(ENGINE_BUNDLE_PACKAGE_PATH, 'audit-engine/game.js');
  assert.equal(ENGINE_BUNDLE_GLOBAL_KEY, '__AUDIT_WX_AIR_ENGINE__');
  assert.equal(WX_ENTRY_ENGINE_GLOBAL_KEY, ENGINE_BUNDLE_GLOBAL_KEY);
  assert.equal(WX_BUILD_ENGINE_SUBPACKAGE.name, WX_ENTRY_AUDIT_ENGINE_SUBPACKAGE);
  assert.equal(WX_BUILD_WASM_SUBPACKAGE.name, WX_ENTRY_AUDIT_WASM_SUBPACKAGE);
  assert.deepEqual({ ...AUDIT_CORE_WASM_PACKAGE_PATHS }, { core: WX_ENTRY_AUDIT_CORE_WASM_PATHS.core });
  assert.equal(AUDIT_CORE_WASM_PACKAGE_PATHS.core, 'audit-wasm/audit_core.wasm');

  withTempDir('m1491-cutover-build-', (tmp) => {
    const { built, outDir } = buildCutoverFixture(tmp);
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    assert.equal(built.gate.exitCode, 0);
    assert.deepEqual(built.gate.warnings, [], 'no main-package headroom warning expected');

    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'game.json'), 'utf8'));
    assert.deepEqual(manifest.subpackages, [
      { name: 'audit-smoke', root: 'games/audit-smoke' },
      { name: 'audit-engine', root: 'audit-engine' },
      { name: 'audit-wasm', root: 'audit-wasm' },
    ]);

    // Main package: tiny launcher only (no multi-MB engine JS, no wasm).
    const budgets = built.buildInfo.packageBudgets;
    assert.ok(budgets.mainBytes < 200_000, `main package ${budgets.mainBytes} B must stay tiny (<200 KB)`);
    assert.ok(budgets.mainBytes < 1 * 1024 * 1024, 'main package must be well under 1 MiB');
    assert.ok(budgets.mainBytes <= budgets.mainLimitBytes);
    assert.equal(budgets.mainLimitBytes, 4 * 1024 * 1024);
    assert.equal(budgets.mainWarningBytes, Math.floor(3.8 * 1024 * 1024));
    assert.equal(fs.existsSync(path.join(outDir, 'audit_layout_kernel.wasm')), false, 'wasm must not be staged at main root');
    assert.equal(fs.existsSync(path.join(outDir, 'audit_font_shaper.wasm')), false, 'wasm must not be staged at main root');
    assert.equal(fs.existsSync(path.join(outDir, 'shared', 'audit-engine.js')), false, 'legacy shared/audit-engine.js must not exist');

    // audit-engine subpackage carries the whole shared engine bundle.
    const engineSub = budgets.subpackages.find((s) => s.root === 'audit-engine');
    const wasmSub = budgets.subpackages.find((s) => s.root === 'audit-wasm');
    const gameSub = budgets.subpackages.find((s) => s.root === 'games/audit-smoke');
    assert.ok(engineSub && wasmSub && gameSub);
    assert.equal(engineSub.limitBytes, null, 'normal subpackage has no per-package cap after ADR-029');
    assert.equal(engineSub.pass, true);
    assert.ok(engineSub.bytes > 1_000_000, 'audit-engine subpackage must hold the real engine bundle');
    assert.equal(fs.statSync(path.join(outDir, 'audit-engine', 'game.js')).size, engineSub.bytes);
    assert.equal(built.buildInfo.engineBundle.dest, 'audit-engine/game.js');
    assert.equal(built.buildInfo.engineBundle.globalKey, ENGINE_BUNDLE_GLOBAL_KEY);
    assert.deepEqual(built.buildInfo.engineBundle.subpackage, { name: 'audit-engine', root: 'audit-engine' });

    // audit-wasm subpackage carries ONLY the unified core + its .wasm.br twin at canonical loader paths (M186).
    assert.equal(wasmSub.pass, true);
    assert.ok(wasmSub.bytes < 4 * 1024 * 1024);
    assert.equal(built.buildInfo.wasmFiles.length, 2);
    assert.equal(built.buildInfo.auditWasm.stagingMode, 'core');
    assert.equal(built.buildInfo.auditCore.validated, true);
    assert.equal(built.buildInfo.auditCore.exports, CORE_WASM_EXPORT_COUNT);
    assert.equal(built.buildInfo.auditCore.imports, 0);
    assert.equal(built.buildInfo.auditCore.br.matchesPlain, true);
    for (const [logicalName, distPath, canonical] of [
      ['core', CORE_WASM_PATH, WX_ENTRY_AUDIT_CORE_WASM_PATHS.core],
      ['core-br', CORE_BR_WASM_PATH, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr],
    ]) {
      const distBytes = fs.readFileSync(distPath);
      const entry = built.buildInfo.wasmFiles.find((f) => f.logicalName === logicalName);
      assert.ok(entry, `wasmFiles must list ${logicalName}`);
      assert.equal(entry.packagePath, canonical);
      assert.equal(entry.dest, canonical);
      assert.equal(entry.path, canonical);
      assert.equal(entry.auditWasm, true);
      assert.equal(entry.bytes, distBytes.byteLength);
      assert.equal(entry.sha256, sha256Hex(distBytes));
      const disk = fs.readFileSync(path.join(outDir, canonical));
      assert.equal(disk.byteLength, distBytes.byteLength);
      assert.equal(sha256Hex(disk), sha256Hex(distBytes));
      assert.ok(built.buildInfo.files.includes(canonical));
    }
    assert.equal(fs.existsSync(path.join(outDir, 'audit-wasm', 'audit_layout_kernel.wasm')), false, 'retired layout kernel must not be staged');
    assert.equal(fs.existsSync(path.join(outDir, 'audit-wasm', 'audit_font_shaper.wasm')), false, 'retired font shaper must not be staged');
    assert.equal(budgets.wasmBytes, fs.statSync(CORE_WASM_PATH).size + fs.statSync(CORE_BR_WASM_PATH).size);
    assert.ok(fs.existsSync(path.join(outDir, 'audit-wasm', 'game.js')));

    // Baked HTML template shipped next to package.bin (same document contract as Web).
    assert.ok(fs.existsSync(path.join(outDir, 'games', 'audit-smoke', WX_BUILD_AIR_TEMPLATE_PATH)));
    assert.equal(fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', WX_BUILD_AIR_TEMPLATE_PATH), 'utf8'), FIXTURE_HTML);
    assert.equal(built.buildInfo.templateHtml.source, '(inline)');
    assert.equal(built.buildInfo.templateHtml.bytes, Buffer.byteLength(FIXTURE_HTML, 'utf8'));
    assert.equal(built.buildInfo.air1[0].templateHtml.relPath, 'games/audit-smoke/template.html');
    assert.equal(built.buildInfo.air1[0].templateHtml.bytes, Buffer.byteLength(FIXTURE_HTML, 'utf8'));

    // Phase F precompiled rules + @keyframes sidecar ship inside the game subpackage.
    const rulesRel = 'games/audit-smoke/rules.apr1';
    const keyframesRel = 'games/audit-smoke/keyframes.json';
    assert.ok(fs.existsSync(path.join(outDir, rulesRel)));
    assert.ok(fs.existsSync(path.join(outDir, keyframesRel)));
    assert.equal(fs.readFileSync(path.join(outDir, rulesRel), 'utf8').slice(0, 4), 'APR1');
    const rulesManifest = built.buildInfo.air1[0].precompiledRules;
    assert.equal(rulesManifest.relPath, rulesRel);
    assert.equal(rulesManifest.bytes, fs.statSync(path.join(outDir, rulesRel)).size);
    assert.equal(rulesManifest.sha256, sha256Hex(fs.readFileSync(path.join(outDir, rulesRel))));
    assert.equal(rulesManifest.keyframes.relPath, keyframesRel);
    assert.equal(rulesManifest.keyframes.bytes, fs.statSync(path.join(outDir, keyframesRel)).size);
    assert.equal(rulesManifest.keyframes.sha256, sha256Hex(fs.readFileSync(path.join(outDir, keyframesRel))));
    assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, keyframesRel), 'utf8')).version, 1);
    assert.equal(built.buildInfo.precompiledRules.sha256, rulesManifest.sha256);

    // Independent re-inspection: package-gate PASS with the audit-placement
    // check enabled and validating the single unified core pair (M223).
    const again = runPackageGate({
      dir: outDir,
      wasmManifestEntries: built.buildInfo.wasmFiles,
    });
    assert.equal(again.pass, true, JSON.stringify(again.failures));
    assert.equal(again.auditWasmPlacement.enabled, true);
    assert.equal(again.auditWasmPlacement.mode, 'core');
    assert.deepEqual(
      again.auditWasmPlacement.checks.map((c) => c.logicalName).sort(),
      ['core', 'core-br'],
    );
    assert.equal(again.auditWasmPlacement.checks.every((c) => c.pass === true), true, JSON.stringify(again.auditWasmPlacement.checks));
    const inspection = inspectWxPackageDir(outDir);
    assert.equal(inspection.manifest.subpackageCount, 3);
    assert.deepEqual(inspection.stats.subpackages.map((s) => s.root).sort(), ['audit-engine', 'audit-wasm', 'games/audit-smoke']);

    // Syntax / WeChat source policy: launcher stays ES5, bundle ES2018, both scan-clean.
    assert.doesNotThrow(() => acornParse(fs.readFileSync(path.join(outDir, 'game.js'), 'utf8'), { ecmaVersion: 5, sourceType: 'script' }));
    assert.doesNotThrow(() => acornParse(fs.readFileSync(path.join(outDir, ENGINE_BUNDLE_PACKAGE_PATH), 'utf8'), { ecmaVersion: 2018, sourceType: 'script' }));
    assert.deepEqual(scanSourceText(fs.readFileSync(path.join(outDir, 'game.js'), 'utf8'), 'game.js'), []);
    assert.deepEqual(scanSourceText(fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', 'game.js'), 'utf8'), 'games/audit-smoke/game.js'), []);
  });
});

// ---------------------------------------------------------------------------
// (c) legacy chain zero-reference proof + (d) no eval/new Function in sources
// ---------------------------------------------------------------------------
test('M1491 (c/d) legacy mountir chain has zero references in bundle, module list and wx-entry source', () => {
  withTempDir('m1491-cutover-grep-', (tmp) => {
    const { built, bundleSrc } = buildCutoverFixture(tmp);
    const entrySrc = fs.readFileSync(WX_ENTRY_SRC_PATH, 'utf8');

    const forbiddenTokens = [
      'mountPipeline',
      'wx-mount-pipeline',
      'prototypes/mountir',
      'OwnRustKernelMountController',
      'font-shaper-rs',
      'text-l1',
      'kernel/session',
      'ir-wx',
      'ir-loader',
      'eval(',
      'new Function',
    ];
    for (const token of forbiddenTokens) {
      assert.equal(bundleSrc.includes(token), false, `bundle must not contain legacy/codegen token ${token}`);
      assert.equal(entrySrc.includes(token), false, `wx-entry.mjs must not contain legacy/codegen token ${token}`);
    }
    assert.equal(bundleSrc.includes('require("node:'), false, 'bundle must not require node: builtins');
    assert.equal(bundleSrc.includes("require('node:"), false, 'bundle must not require node: builtins');
    assert.equal(bundleSrc.includes('__require("node:'), false);
    assert.equal(entrySrc.includes("from 'node:"), false);
    assert.equal(entrySrc.includes('from "node:'), false);
    assert.equal(/\beval\s*\(/.test(bundleSrc), false, 'bundle must not call eval');
    assert.equal(/new\s+Function\s*\(/.test(bundleSrc), false, 'bundle must not call new Function');
    assert.equal(/\beval\s*\(/.test(entrySrc), false, 'wx-entry must not call eval');
    assert.equal(/new\s+Function\s*\(/.test(entrySrc), false, 'wx-entry must not call new Function');

    // wx-entry is a dependency-free pure runtime module (no static imports at all).
    assert.equal(/^\s*import\s/m.test(entrySrc), false, 'wx-entry must stay self-contained (no static imports)');
    assert.equal(/\bimport\s*\(/.test(entrySrc), false, 'wx-entry must not use dynamic import');

    // Bundle module closure: AIR1 stack present, legacy chain modules absent.
    const modulePaths = built.buildInfo.engineBundle.modules.map((m) => m.path);
    for (const rel of [
      'tools/wx-build/engine-entry.mjs',
      'src/platform/wx/wx-air-boot.mjs',
      'src/platform/wx/wx-entry.mjs',
      'src/platform/wx/wx-air-host.mjs',
      'src/platform/wx/wx-air-font.mjs',
      'src/platform/wx/wx-wasm-loader.mjs',
      'src/air-assembly/assembly.mjs',
      'src/air-vnode/html-builder.mjs',
      'src/air-input/bridge.mjs',
    ]) {
      assert.ok(modulePaths.includes(rel), `engine bundle must include ${rel}`);
    }
    for (const rel of [
      'kernel/session.mjs',
      'src/font-shaper-rs/index.mjs',
      'src/platform/wx/wx-mount-pipeline.mjs',
      'src/platform/wx/wx-mount-renderer.mjs',
      'src/platform/wx/wx-engine-boot.mjs',
      'src/platform/wx/wx-engine-mount-timing.mjs',
      'src/ir-loader/format.mjs',
      'prototypes/mountir/mountir.mjs',
      'src/text-l1/pen-run.mjs',
    ]) {
      assert.equal(modulePaths.includes(rel), false, `engine bundle must not include legacy module ${rel}`);
    }
    const removedExports = [
      'mountPipeline',
      'mountRenderer',
      'mountTiming',
      'kernel',
      'fontShaper',
      'loader',
      'textL1',
      'ir',
      'createWxMountPipeline',
      'withMountTiming',
      'createAuditKernelSessionSync',
      'loadFontShaper',
      'penRun',
    ];
    const sandbox = { module: { exports: {} }, exports: {} };
    const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
    vm.runInContext(bundleSrc, ctx, { filename: 'audit-engine/game.js' });
    const exportsObj = sandbox.module.exports;
    for (const name of removedExports) {
      assert.equal(Object.prototype.hasOwnProperty.call(exportsObj, name), false, `legacy export ${name} must be gone`);
    }
    for (const name of ['createWxEntry', 'createWxAirBoot', 'createWxAirHost', 'createWxFontShaper', 'bootWxAuditEngine']) {
      assert.equal(typeof exportsObj[name], 'function', `AIR1 export ${name} must be present`);
    }
    assert.equal(Object.prototype.hasOwnProperty.call(exportsObj, 'createWxFontMetricsProvider'), false, 'retired createWxFontMetricsProvider must be gone');
    // Scan via wx source rules (bundle uses only short internal module-loader helpers).
    assert.deepEqual(scanSourceText(bundleSrc, 'audit-engine/game.js'), []);
  });
});

// ---------------------------------------------------------------------------
// (b) vm execution with codeGeneration { strings: false, wasm: true }
// ---------------------------------------------------------------------------
test('M1491 (b) engine bundle + createWxEntry().bootGame() renders AIR1 frames in vm strings:false and disposes cleanly', async () => {
  await withTempDir('m1491-cutover-boot-', async (tmp) => {
    const { built, bundleSrc, files } = buildCutoverFixture(tmp);
    assert.equal(built.gate.pass, true, JSON.stringify(built.gate.failures));
    const env = createCutoverWxEnv({ files, autoSuccess: true });
    const logs = [];
    const sandbox = {
      console: {
        log: (...args) => logs.push({ level: 'log', text: args.map(String).join(' ') }),
        error: (...args) => logs.push({ level: 'error', text: args.map(String).join(' ') }),
      },
      module: { exports: {} },
      exports: {},
      wx: env.wx,
      // M359: the bundle attach shim targets the WeChat GameGlobal only (no
      // globalThis fallback); the export namespace is also on module.exports.
      GameGlobal: {},
    };
    const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
    prepareVmContext(sandbox, ctx, env);
    vm.runInContext(bundleSrc, ctx, { filename: 'audit-engine/game.js' });

    const engine = sandbox.module.exports;
    assert.equal(sandbox.GameGlobal[ENGINE_BUNDLE_GLOBAL_KEY], engine, 'bundle must attach its export namespace to the documented GameGlobal slot');
    assert.equal(typeof engine.createWxAirBoot, 'function');
    assert.equal(typeof engine.createWxEntry, 'function');
    assert.equal(typeof engine.bootWxAuditEngine, 'function');
    assert.equal(typeof engine.wxAirHost.createWxAirHost, 'function');
    assert.equal(typeof engine.wxAirFont.createWxFontShaper, 'function');
    assert.equal(typeof engine.wxWasmLoader.instantiateWxWasm, 'function');
    assert.equal(typeof engine.penRun, 'undefined');
    assert.equal(typeof engine.createWxMountPipeline, 'undefined');

    const entry = engine.createWxEntry({
      wx: env.wx,
      subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    });
    await entry.loadSubpackage('audit-smoke');
    const controller = await entry.bootGame('audit-smoke', {});
    try {
      // Phase F: bootGame injected the packaged rules.apr1 bytes; the assembly
      // decoded them directly (no CSS text compile for the static stylesheets).
      const cssStats = controller.assembly.getStats().css;
      assert.equal(cssStats.precompiled, true, 'bootGame must consume the packaged rules.apr1');
      assert.equal(cssStats.sourceCount, 0, 'precompiled path must not collect/compile CSS text');
      assert.ok(cssStats.ruleCount >= 5, `precompiled ruleCount ${cssStats.ruleCount}`);
      // Single VirtualDocument tree (Phase A contract shared with Web).
      assert.equal(typeof controller.doc.querySelectorAll, 'function');
      assert.equal(controller.doc.querySelectorAll('style').length, 1);
      assert.equal(controller.assembly.doc, controller.doc);
      assert.equal(controller.doc.getElementById('card').ownerDocument, controller.doc);
      assert.equal(controller.platform.getScreenCanvas(), env.state.screenCanvas);

      // Unified core loaded once from the audit-wasm subpackage path; the same
      // exports feed font (unified ABI v3 audit-core exports) and layout.
      assert.ok(env.state.wasmCalls.includes(WX_ENTRY_AUDIT_CORE_WASM_PATHS.core), `core must load from ${WX_ENTRY_AUDIT_CORE_WASM_PATHS.core}: ${env.state.wasmCalls.join(',')}`);
      assert.equal(controller.coreWasm.path, WX_ENTRY_AUDIT_CORE_WASM_PATHS.core);
      assert.equal(controller.coreWasm.profile, 'audit-core');
      assert.equal(controller.coreWasm.exportCount, CORE_WASM_EXPORT_COUNT);
      // M336: the duplicate fontWasm provenance record is collapsed into the
      // single coreWasm record; the font shaper reports only openedFaces.
      assert.equal(Object.prototype.hasOwnProperty.call(controller, 'fontWasm'), false, 'no duplicate fontWasm provenance');
      assert.deepEqual(Object.keys(controller.stats.font), ['openedFaces']);
      // Final form: metrics come from baked games/<id>/font.faf1 (FontAsset);
      // the legacy .ttf fontPath path is gone so no raw shaper face is opened.
      assert.equal(controller.stats.font.openedFaces.length, 0);
      assert.equal(controller.assembly.fontEngine.fontAssetBacked, true);
      assert.equal(controller.assembly.getStats().font.metricsSource, 'font-asset');

      const first = controller.renderFrame(16);
      assert.equal(first.rendered, true, JSON.stringify(first));
      assert.ok(first.drawCalls >= 1, `drawCalls must be > 0, got ${first.drawCalls}`);
      assert.ok(first.instanceCount > 0, 'render plan must carry instances');
      // Honest AIR1 frame timing reported by the shared runtime (replaces the
      // retired mountPipeline mountTiming fields): frameMs/layoutMs/drawMs are
      // measured on the real assembly.renderFrame call.
      assert.equal(typeof first.frameMs, 'number', 'AIR1 frame must report a measured frameMs');
      assert.ok(first.frameMs >= 0);
      assert.equal(typeof first.drawMs, 'number', 'AIR1 frame must report a measured drawMs');
      assert.ok(first.drawMs >= 0);
      assert.equal(first.layoutMs === null || typeof first.layoutMs === 'number', true, 'layoutMs is measured or null when no layout pass ran');
      assert.ok(env.state.gl.state.draws.length >= 1, 'mock WebGL2 recorded draws');
      assert.ok(env.state.gl.state.clearCalls.length >= 1, 'renderer cleared the frame');

      // Live single-tree mutation: same VirtualDocument node, no mirror; layout follows.
      const card = controller.doc.getElementById('card');
      const firstBox = controller.runtime.getLayoutBox(card);
      assert.ok(firstBox && firstBox.w === 390 && firstBox.h === 140, `card box ${JSON.stringify(firstBox)}`);
      card.classList.add('wide');
      const second = controller.renderFrame(32);
      assert.equal(second.rendered, true, JSON.stringify(second));
      assert.equal(controller.stats.frames, 2, 'two frames driven through the single tree');
      assert.equal(controller.stats.lastFrame, second);
      const cardBox = controller.runtime.getLayoutBox(card);
      assert.ok(cardBox && cardBox.w === 240 && cardBox.h === 140, `card box after mutation ${JSON.stringify(cardBox)}`);
      assert.equal(card.ownerDocument, controller.doc);
      // M481 S6-4a: the kernel resolver no longer stamps `styleRecord` on
      // document nodes; the v2 row is served through the assembly resolver
      // view (getStyleRecordV2) for the same live card node.
      const cardRow = controller.assembly.styleResolver.getStyleRecordV2(card);
      assert.notEqual(cardRow, null);
      assert.notEqual(cardRow, undefined);
      assert.ok(cardRow.length >= 128, `card v2 style row length ${cardRow && cardRow.length}`);

      const disposeResult = controller.dispose();
      assert.equal(disposeResult.disposed, true);
      assert.equal(disposeResult.alreadyDisposed, false);
      const secondDispose = controller.dispose();
      assert.equal(secondDispose.disposed, true);
      assert.equal(secondDispose.alreadyDisposed, true);
      assert.equal(liveTouchListeners(env.state), 0);
      assert.equal(env.state.resizeHandlers.length, 0);
      const afterDispose = controller.renderFrame(48);
      assert.equal(afterDispose.rendered, false);
      assert.equal(afterDispose.reason, 'disposed');
    } finally {
      controller.dispose();
    }
    assert.deepEqual(logs.filter((l) => l.level === 'error'), []);
    assert.equal(env.wx.loadFont !== undefined, true);
  });
});

test('M1491 (b2) generated launcher loads audit-engine + audit-wasm, prewarms, boots AIR1 per game subpackage and renders first frame (vm strings:false)', async () => {
  await withTempDir('m1491-cutover-launcher-', async (tmp) => {
    const { built, bundleSrc, launcherSrc, files } = buildCutoverFixture(tmp);
    assert.equal(built.gate.pass, true, JSON.stringify(built.gate.failures));
    const env = createCutoverWxEnv({ files });
    const logs = [];
    const sandbox = {
      console: {
        log: (...args) => logs.push({ level: 'log', text: args.map(String).join(' ') }),
        error: (...args) => logs.push({ level: 'error', text: args.map(String).join(' ') }),
      },
      module: { exports: {} },
      exports: {},
      wx: env.wx,
      // M341: generated launcher/engine-entry resolve the engine namespace from
      // the WeChat game global `GameGlobal` (no globalThis fallback; globalThis
      // is ES2020 and banned by the wx ES2018 source rules).
      GameGlobal: {},
    };
    const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
    prepareVmContext(sandbox, ctx, env);
    vm.runInContext(launcherSrc, ctx, { filename: 'game.js' });

    const order = [];
    let engineLoaded = false;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      while (env.state.pendingSubpackages.length > 0) {
        const req = env.state.pendingSubpackages.shift();
        order.push(`load:${req.name}`);
        if (req.name === 'audit-engine' && !engineLoaded) {
          vm.runInContext(bundleSrc, ctx, { filename: 'audit-engine/game.js' });
          engineLoaded = true;
        }
        if (typeof req.success === 'function') req.success({});
      }
      if (logs.some((l) => l.text.includes(' air boot ok game=audit-smoke')) || logs.some((l) => l.level === 'error')) break;
      await tick(5);
    }

    const errors = logs.filter((l) => l.level === 'error');
    assert.deepEqual(errors, [], `launcher must not log errors: ${JSON.stringify(errors)}`);
    const text = logs.map((l) => l.text).join('\n');
    assert.ok(order.includes('load:audit-engine'), 'launcher must load audit-engine subpackage');
    assert.ok(order.includes('load:audit-wasm'), 'launcher must load audit-wasm subpackage');
    assert.ok(order.includes('load:audit-smoke'), 'launcher must load game subpackage after boot prewarm');
    assert.equal(order.indexOf('load:audit-engine') < order.indexOf('load:audit-wasm'), true, 'engine subpackage loads before wasm subpackage');
    assert.equal(order.indexOf('load:audit-wasm') < order.indexOf('load:audit-smoke'), true, 'wasm subpackage loads before game subpackage');

    assert.ok(text.includes('[audit-wx-build] subpackage loaded: audit-engine'));
    assert.ok(text.includes('[audit-wx-build] subpackage loaded: audit-wasm'));
    assert.ok(text.includes('[audit-wx-build] subpackage loaded: audit-smoke'));
    assert.match(text, /\[audit-wx-engine\] boot prewarm ok bootPrewarmMs=\d+(?:\.\d+)? wasmCoreMs=\d+(?:\.\d+)? moduleLoadMs=\d+(?:\.\d+)? clock=(?:performance|date|injected)/);
    const airLine = logs.find((l) => l.text.includes('[audit-wx-engine] air boot ok game=audit-smoke'));
    assert.ok(airLine, `air boot ok line missing: ${text}`);
    assert.match(airLine.text, /drawCalls=[1-9]\d*/, 'launcher AIR1 first frame must have drawCalls > 0');
    assert.match(airLine.text, /disposed=true/, 'launcher probe disposes the AIR1 controller cleanly');
    assert.match(airLine.text, /stack=air1/);
    assert.ok(!text.includes('air boot failed'), 'successful AIR1 boot must not log a failed line');
    assert.ok(!text.includes('boot prewarm failed'), 'successful prewarm must not log a failed line');
    assert.ok(text.includes('[audit-wx-build] air1 sections='));
    assert.ok(text.includes('probe canvas2d ok'));

    // Ordering: engine loaded -> wasm loaded -> prewarm ok -> game loaded -> air boot ok.
    const idx = (needle) => text.indexOf(needle);
    const iEngine = idx('subpackage loaded: audit-engine');
    const iWasm = idx('subpackage loaded: audit-wasm');
    const iPrewarm = idx('boot prewarm ok');
    const iGame = idx('subpackage loaded: audit-smoke');
    const iAir = idx('air boot ok game=audit-smoke');
    for (const [a, b, label] of [
      [iEngine, iWasm, 'engine subpackage before wasm subpackage'],
      [iWasm, iPrewarm, 'wasm subpackage before prewarm ok'],
      [iPrewarm, iGame, 'prewarm ok before game subpackage'],
      [iGame, iAir, 'game subpackage before air boot ok'],
    ]) {
      assert.ok(a >= 0 && b >= 0 && a < b, `order violation: ${label} (${a} vs ${b})`);
    }

    // Wasm was instantiated from the canonical single-core subpackage paths (prewarm + AIR1 boot + probe).
    assert.ok(env.state.wasmCalls.includes(WX_ENTRY_AUDIT_CORE_WASM_PATHS.core), 'unified core instantiated via prewarm/AIR1 boot/probe');
    assert.equal(
      env.state.wasmCalls.every((p) => p === WX_ENTRY_AUDIT_CORE_WASM_PATHS.core || p === WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr),
      true,
      `unexpected wasm calls: ${JSON.stringify(env.state.wasmCalls)}`,
    );

    // M359: engine bundle attached its namespace at the documented GameGlobal slot.
    assert.equal(sandbox.GameGlobal[ENGINE_BUNDLE_GLOBAL_KEY], sandbox.module.exports);

    // Launcher's AIR1 probe disposed its controller: host listeners cleaned up.
    assert.equal(liveTouchListeners(env.state), 0);
    assert.equal(env.state.resizeHandlers.length, 0);
  });
});

test('M1491 (b3) launcher prewarm failure is fail-closed: one structured error line, no game subpackage load, no forged ok', async () => {
  await withTempDir('m1491-cutover-launcher-fail-', async (tmp) => {
    const { launcherSrc } = buildCutoverFixture(tmp);
    const env = createCutoverWxEnv({});
    // wasm path present in FS map but mock instantiate rejects for the core wasm (+ br twin).
    env.state.files.set(WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, new Uint8Array([0, 0x61, 0x73, 0x6d]));
    env.wx.WXWebAssembly = {
      instantiate(packagePath) {
        env.state.wasmCalls.push(packagePath);
        return Promise.reject(new Error('mock WXWebAssembly: only support file type .wasm or .wasm.br'));
      },
    };
    const logs = [];
    const sandbox = {
      console: {
        log: (...args) => logs.push({ level: 'log', text: args.map(String).join(' ') }),
        error: (...args) => logs.push({ level: 'error', text: args.map(String).join(' ') }),
      },
      module: { exports: {} },
      exports: {},
      wx: env.wx,
      GameGlobal: {},
    };
    const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
    prepareVmContext(sandbox, ctx, env);
    vm.runInContext(launcherSrc, ctx, { filename: 'game.js' });
    let engineSrc = null;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      while (env.state.pendingSubpackages.length > 0) {
        const req = env.state.pendingSubpackages.shift();
        if (req.name === 'audit-engine' && engineSrc === null) {
          // Minimal stub engine: exposes bootWxAuditEngine only (no createWxEntry).
          engineSrc = 'GameGlobal.__AUDIT_WX_AIR_ENGINE__ = { bootWxAuditEngine: function (opts) { return opts; } };';
          sandbox.__stubBoot = null;
          vm.runInContext(engineSrc, ctx);
        }
        if (typeof req.success === 'function') req.success({});
      }
      if (logs.some((l) => l.level === 'error')) break;
      await tick(5);
    }
    const errors = logs.filter((l) => l.level === 'error');
    const text = logs.map((l) => l.text).join('\n');
    assert.ok(!text.includes('subpackage loaded: audit-smoke'), 'game subpackage must not load when prewarm fails');
    assert.ok(!text.includes('boot prewarm ok'), 'must not forge ok');
    assert.ok(!text.includes('air boot ok'), 'must not forge air boot ok');
    assert.equal(text.includes('boot prewarm failed'), true, `expected prewarm failed line: ${text}`);
  });
});

test('M1491 (b4) subpackage factory boots AIR1 via global engine slot without cross-subpackage require', async () => {
  await withTempDir('m1491-cutover-subpkg-', async (tmp) => {
    const { built, bundleSrc, subSrc, files } = buildCutoverFixture(tmp);
    assert.equal(built.gate.pass, true, JSON.stringify(built.gate.failures));
    assert.equal(subSrc.includes('require('), false, 'subpackage factory must not require across subpackages');
    assert.equal(subSrc.includes('shared/audit-engine.js'), false, 'legacy shared require must be gone');
    assert.equal(subSrc.includes('mountEntries'), false);

    const env = createCutoverWxEnv({ files, autoSuccess: true });
    const sandbox = {
      console: { log: () => undefined, error: () => undefined },
      module: { exports: {} },
      exports: {},
      wx: env.wx,
      GameGlobal: {},
    };
    const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
    prepareVmContext(sandbox, ctx, env);
    vm.runInContext(bundleSrc, ctx, { filename: 'audit-engine/game.js' });
    vm.runInContext(subSrc, ctx, { filename: 'games/audit-smoke/game.js' });
    const factory = sandbox.module.exports;
    assert.equal(typeof factory, 'function');
    const started = factory({ wx: env.wx });
    assert.equal(started.gameId, 'audit-smoke');
    assert.equal(started.root, 'games/audit-smoke');
    assert.equal(started.engine, sandbox.GameGlobal[ENGINE_BUNDLE_GLOBAL_KEY]);
    const controller = await started.boot({});
    try {
      const frame = controller.renderFrame(0);
      assert.equal(frame.rendered, true);
      assert.ok(frame.drawCalls >= 1);
    } finally {
      controller.dispose();
    }
    assert.equal(liveTouchListeners(env.state), 0);
  });
});

test('M223 (b5) retired legacy fontWasmPackagePath is rejected fail-closed through createWxEntry().bootGame() on a legacy-only host', async () => {
  await withTempDir('m223-cutover-legacy-', async (tmp) => {
    const { built, bundleSrc, files } = buildCutoverFixture(tmp);
    assert.equal(built.gate.pass, true, JSON.stringify(built.gate.failures));
    // Legacy-only host package: the unified core is absent; only the retired
    // standalone layout + font wasm exist at their old canonical paths.
    const legacyFiles = new Map(files);
    legacyFiles.delete(WX_ENTRY_AUDIT_CORE_WASM_PATHS.core);
    legacyFiles.delete(WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr);
    legacyFiles.set('audit-wasm/audit_font_shaper.wasm', new Uint8Array(fs.readFileSync(FONT_WASM_PATH)));
    legacyFiles.set('audit-wasm/audit_layout_kernel.wasm', new Uint8Array(fs.readFileSync(LAYOUT_WASM_PATH)));

    const env = createCutoverWxEnv({ files: legacyFiles, autoSuccess: true });
    const sandbox = {
      console: { log: () => undefined, error: () => undefined },
      module: { exports: {} },
      exports: {},
      wx: env.wx,
      GameGlobal: {},
    };
    const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
    prepareVmContext(sandbox, ctx, env);
    vm.runInContext(bundleSrc, ctx, { filename: 'audit-engine/game.js' });
    const engine = sandbox.GameGlobal[ENGINE_BUNDLE_GLOBAL_KEY];
    const entry = engine.createWxEntry({
      wx: env.wx,
      subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    });
    await entry.loadSubpackage('audit-smoke');
    // M323 strict bootGame option allowlist: retired/unknown option keys fail
    // closed as unknown keys with WX_ENTRY_INVALID_OPTIONS before any asset read.
    const before = env.state.wasmCalls.length;
    await assert.rejects(
      () => entry.bootGame('audit-smoke', { fontWasmPackagePath: 'audit-wasm/audit_font_shaper.wasm' }),
      (err) => err && err.code === 'WX_ENTRY_INVALID_OPTIONS',
    );
    await assert.rejects(
      () => entry.bootGame('audit-smoke', { layoutWasmPackagePath: 'audit-wasm/audit_layout_kernel.wasm' }),
      (err) => err && err.code === 'WX_ENTRY_INVALID_OPTIONS',
    );
    await assert.rejects(
      () => entry.bootGame('audit-smoke', { legacyTwoWasm: true }),
      (err) => err && err.code === 'WX_ENTRY_INVALID_OPTIONS',
    );
    assert.equal(env.state.wasmCalls.length, before, 'rejected legacy options must not instantiate any wasm');
    assert.equal(entry.currentController, null, 'rejected legacy options must not create a controller');
    assert.equal(liveTouchListeners(env.state), 0);
    assert.equal(env.state.resizeHandlers.length, 0);

    // Without the unified core the single-core boot path still fails closed
    // (never falls back to the retired standalone modules).
    await assert.rejects(
      () => entry.bootGame('audit-smoke', {}),
      (err) => err && err.code === 'WX_AIR_BOOT_CORE_WASM_FAILED',
    );
  });
});
