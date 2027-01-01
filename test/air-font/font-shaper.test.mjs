import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  FONT_SHAPER_REQUIRED_EXPORTS,
  FONT_SHAPER_REQUIRED_FUNCTIONS,
  FONT_SHAPER_ERROR,
  FontShaperError,
  AirFontShaper,
  validateFontShaperExports,
  createFontShaper,
  createFontShaperAsync,
  createFontMetricsProvider,
} from '../../src/air-font/font-shaper.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import * as fontShaperModule from '../../src/air-font/font-shaper.mjs';
import * as textLayoutModule from '../../src/air-font/text-layout.mjs';
import * as glyphAtlasModule from '../../src/air-font/glyph-atlas.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);

function readWasmBytes() {
  return new Uint8Array(fs.readFileSync(WASM_URL));
}

// 纯 JS 最小合法 TrueType 字体构造器（零外部二进制依赖，可在任意干净目录生成）
// 映射：A(65)->glyph1 adv=600, V(86)->glyph2 adv=620, 中(0x4e00)->glyph3 adv=1000
// hhea: ascent=800, descent=-200, lineGap=0；kern 表含 (1,2) = -50 units。
function buildTestTtf({ unitsPerEm = 1000 } = {}) {
  const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
  const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
  const pushU32 = (arr, v) => {
    arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  };
  const bytesOf = (fn) => { const out = []; fn(out); return Uint8Array.from(out); };

  const cmap = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 2);
    pushU16(b, 3); pushU16(b, 1); pushU32(b, 20);
    pushU16(b, 0); pushU16(b, 3); pushU32(b, 20);
    pushU16(b, 4); pushU16(b, 48); pushU16(b, 0);
    pushU16(b, 8); pushU16(b, 2); pushU16(b, 2); pushU16(b, 0);
    const starts = [65, 86, 0x4e00];
    const deltas = [1 - 65, 2 - 86, 3 - 0x4e00];
    for (const e of [...starts, 0xffff]) pushU16(b, e);
    pushU16(b, 0);
    for (const s of [...starts, 0xffff]) pushU16(b, s);
    for (const d of [...deltas, 1]) pushI16(b, d);
    for (let i = 0; i < 4; i += 1) pushU16(b, 0);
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
    pushI16(b, 0); pushU16(b, 4);
  });

  const maxp = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU16(b, 4);
    for (let i = 0; i < 13; i += 1) pushU16(b, 0);
  });

  const hmtx = bytesOf((b) => {
    for (const adv of [500, 600, 620, 1000]) { pushU16(b, adv); pushI16(b, 0); }
  });

  const loca = bytesOf((b) => {
    for (let i = 0; i <= 4; i += 1) pushU16(b, 0);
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
  ].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const numTables = tables.length;
  const headerSize = 12 + numTables * 16;
  let total = headerSize;
  const offsets = [];
  for (const [, data] of tables) {
    const aligned = (data.byteLength + 3) & ~3;
    offsets.push(total);
    total += aligned;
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
    dv.setUint32(rec + 12, data.byteLength, false);
    out.set(data, offsets[i]);
  });
  return out;
}

test('committed unified dist core exposes all expected fs_* exports and memory', () => {
  const bytes = readWasmBytes();
  const mod = new WebAssembly.Module(bytes);
  const names = WebAssembly.Module.exports(mod).map((e) => e.name);
  for (const name of FONT_SHAPER_REQUIRED_EXPORTS) {
    assert.ok(names.includes(name), `wasm module missing export ${name}`);
  }
  const inst = new WebAssembly.Instance(mod, {});
  const check = validateFontShaperExports(inst.exports);
  assert.equal(check.ok, true);
  assert.deepEqual(check.missing, []);
});

test('createFontShaper instantiates from wasmBytes synchronously and opens a real face', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  assert.ok(shaper instanceof AirFontShaper);
  const face = shaper.openFace(buildTestTtf(), { family: 'TestSans', fontSizePx: 20 });
  assert.equal(face.family, 'TestSans');
  assert.equal(face.unitsPerEm, 1000);
  const m = shaper.fontMetrics(face);
  assert.equal(m.unitsPerEm, 1000);
  assert.ok(Math.abs(m.ascent - 16) < 1e-3);
  assert.ok(Math.abs(m.descent - 4) < 1e-3);
  assert.ok(Math.abs(m.lineGap) < 1e-3);

  // 20px 下 advance = units * 20 / 1000：A(600)=12, V(620)=12.4
  assert.ok(Math.abs(shaper.getAdvance(face, 65) - 12) < 1e-4);
  assert.ok(Math.abs(shaper.glyphAdvance(face, 86) - 12.4) < 1e-3);
  // kern (1,2) = -50 units → -1.0 px
  assert.ok(Math.abs(shaper.getKern(face, 65, 86) - (-1)) < 1e-3);
  assert.equal(shaper.kern(face, 65, 86), shaper.getKern(face, 65, 86));
});

test('createFontShaper accepts WebAssemblyModule (Module object) and injected WebAssembly namespace', () => {
  const bytes = readWasmBytes();
  const mod = new WebAssembly.Module(bytes);
  const s1 = createFontShaper({ WebAssemblyModule: mod });
  s1.openFace(buildTestTtf(), { fontSizePx: 10 });
  assert.ok(Math.abs(s1.getAdvance(65) - 6) < 1e-4);

  const s2 = createFontShaper({ wasmBytes: bytes, WebAssembly });
  s2.openFace(buildTestTtf(), { fontSizePx: 10 });
  assert.ok(Math.abs(s2.getAdvance(65) - 6) < 1e-4);
});

test('createFontShaper supports injected synchronous instantiate function returning Instance or exports', () => {
  const bytes = readWasmBytes();
  let receivedInput = null;
  const s = createFontShaper({
    wasmBytes: bytes,
    instantiate(input, imports) {
      receivedInput = input;
      assert.ok(imports && typeof imports === 'object');
      return new WebAssembly.Instance(new WebAssembly.Module(input), imports);
    },
  });
  assert.ok(receivedInput instanceof Uint8Array);
  s.openFace(buildTestTtf(), { fontSizePx: 10 });
  assert.ok(Math.abs(s.getAdvance(65) - 6) < 1e-4);

  // 返回裸 exports 对象的形式
  const mod = new WebAssembly.Module(bytes);
  const exportsObj = new WebAssembly.Instance(mod, {}).exports;
  const s2 = createFontShaper({ instantiate: () => exportsObj });
  s2.openFace(buildTestTtf(), { fontSizePx: 10 });
  assert.ok(Math.abs(s2.getAdvance(65) - 6) < 1e-4);
});

test('createFontShaperAsync instantiates from bytes and from Promise wasmBytes', async () => {
  const bytes = readWasmBytes();
  const s1 = await createFontShaperAsync({ wasmBytes: bytes });
  s1.openFace(buildTestTtf(), { fontSizePx: 20 });
  assert.ok(Math.abs(s1.getAdvance(65) - 12) < 1e-4);

  const s2 = await createFontShaperAsync({ wasmBytes: Promise.resolve(bytes) });
  s2.openFace(buildTestTtf(), { fontSizePx: 20 });
  assert.ok(Math.abs(s2.getAdvance(65) - 12) < 1e-4);
});

test('createFontShaper supports already-instantiated exports or Instance without wasmBytes', () => {
  const mod = new WebAssembly.Module(readWasmBytes());
  const instance = new WebAssembly.Instance(mod, {});
  const s1 = createFontShaper({ instance });
  const s2 = createFontShaper({ exports: instance.exports });
  s1.openFace(buildTestTtf(), { fontSizePx: 16 });
  s2.openFace(buildTestTtf(), { fontSizePx: 16 });
  assert.equal(s1.getAdvance(65), s2.getAdvance(65));
});

test('font shaper re-opens at different sizes and restores earlier face metrics accurately', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  const f1 = shaper.openFace(buildTestTtf(), { family: 'F1', fontSizePx: 20 });
  const f2 = shaper.openFace(buildTestTtf({ unitsPerEm: 2000 }), { family: 'F2', fontSizePx: 10 });
  assert.ok(Math.abs(shaper.getAdvance(f2, 65) - 3) < 1e-4); // 600 * 10 / 2000 = 3
  assert.ok(Math.abs(shaper.getAdvance(f1, 65) - 12) < 1e-4); // 切回 F1
  // 同一家族不同 sizePx 也可直接用 font spec 查询
  assert.ok(Math.abs(shaper.getAdvance({ family: 'F1', sizePx: 40 }, 65) - 24) < 1e-4);
  // fontMetrics(face) 始终只返回 unitsPerEm/ascent/descent/lineGap 四个键
  assert.deepEqual(Object.keys(shaper.fontMetrics(f1)).sort(), ['ascent', 'descent', 'lineGap', 'unitsPerEm']);
});

test('getAdvances batch query works with code point arrays and strings', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  shaper.openFace(buildTestTtf(), { family: 'T', fontSizePx: 10 });
  const arr = shaper.getAdvances([65, 86]);
  assert.equal(arr.length, 2);
  assert.ok(Math.abs(arr[0] - 6) < 1e-4);
  assert.ok(Math.abs(arr[1] - 6.2) < 1e-3);
  const arr2 = shaper.getAdvances('AV');
  assert.ok(Math.abs(arr2[0] - 6) < 1e-4);
  // 批量查询之后单字查询依然正确（input 缓冲被复用后自动恢复 face）
  assert.ok(Math.abs(shaper.getAdvance(65) - 6) < 1e-4);
});

test('createFontMetricsProvider / toMetricsProvider produce standard FontMetricsProvider for layoutText', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  shaper.openFace(buildTestTtf(), { family: 'TestSans', fontSizePx: 20 });
  const provider = shaper.toMetricsProvider({ family: 'TestSans', sizePx: 20 });
  assert.equal(typeof provider.getAdvance, 'function');
  assert.equal(typeof provider.getKern, 'function');
  assert.equal(typeof provider.getMetrics, 'function');
  assert.ok(Math.abs(provider.getAdvance({ family: 'TestSans', sizePx: 20 }, 65) - 12) < 1e-4);

  const p2 = createFontMetricsProvider(shaper, { family: 'TestSans', sizePx: 20 });
  const result = layoutText({
    text: 'AV 中文',
    font: { family: 'TestSans', sizePx: 20 },
    letterSpacing: 1,
    lineHeightPx: 24,
    maxWidth: 30,
    metricsProvider: provider,
  });
  assert.equal(p2.getMetrics().unitsPerEm, 1000);
  assert.ok(result.lines.length >= 2);
  assert.ok(result.lines[0].text.startsWith('AV'));
  // baseline = 0 + (24 - (16 + 4))/2 + 16 = 18
  assert.ok(Math.abs(result.lines[0].baselineY - 18) < 1e-4);

  // AirFontShaper 自身也直接满足 FontMetricsProvider 三方法接口
  const direct = layoutText({
    text: 'AV',
    font: { family: 'TestSans', sizePx: 20 },
    lineHeightPx: 24,
    metricsProvider: shaper,
  });
  assert.ok(Math.abs(direct.lines[0].width - (12 + 12.4 - 1)) < 1e-3);
});

test('AirFontShaper without openFace throws NO_OPEN_FACE error (fail-closed)', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  assert.throws(() => shaper.getAdvance(65), (err) => err instanceof FontShaperError && err.code === FONT_SHAPER_ERROR.NO_OPEN_FACE);
  assert.throws(() => shaper.getMetrics(), (err) => err.code === FONT_SHAPER_ERROR.NO_OPEN_FACE);
});

test('missing wasm source / missing WebAssembly / invalid bytes produce clear FontShaperError codes', () => {
  assert.throws(() => createFontShaper({}), (err) => err instanceof FontShaperError && err.code === FONT_SHAPER_ERROR.INVALID_WASM_SOURCE);
  assert.throws(() => createFontShaper({ wasmBytes: null }), (err) => err.code === FONT_SHAPER_ERROR.INVALID_WASM_SOURCE);
  assert.throws(() => createFontShaper({ wasmBytes: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]) , WebAssembly: { Module: undefined } }), (err) => err.code === FONT_SHAPER_ERROR.WASM_UNAVAILABLE);
  assert.throws(() => createFontShaper({ wasmBytes: new Uint8Array([1, 2, 3, 4]) }), (err) => err instanceof FontShaperError && err.code === FONT_SHAPER_ERROR.WASM_COMPILE_FAILED);

  // 无 WebAssembly 全局且未注入时：构造不依赖 WASM 的实例包装仍然可测（用 mock exports）
  assert.throws(() => createFontShaper({ wasmBytes: new Uint8Array([1, 2, 3]), WebAssembly: {} }), (err) => err.code === FONT_SHAPER_ERROR.WASM_UNAVAILABLE);
});

test('WebAssemblyModule + wasmBytes bad compile wraps error as WASM_COMPILE_FAILED', () => {
  class FakeModule {
    constructor() { throw new Error('bad wasm magic'); }
  }
  assert.throws(
    () => createFontShaper({ wasmBytes: new Uint8Array([1, 2, 3]), WebAssemblyModule: FakeModule }),
    (err) => err.code === FONT_SHAPER_ERROR.WASM_COMPILE_FAILED,
  );
});

test('async instantiate required error when injected instantiate returns a Promise in sync createFontShaper', () => {
  const bytes = readWasmBytes();
  assert.throws(
    () => createFontShaper({ wasmBytes: bytes, instantiate: async (input, imports) => WebAssembly.instantiate(input, imports) }),
    (err) => err.code === FONT_SHAPER_ERROR.ASYNC_INSTANTIATE_REQUIRED,
  );
});

test('invalid exports objects are rejected with MISSING_EXPORT and detailed missing list', () => {
  assert.throws(
    () => new AirFontShaper({ memory: { buffer: new ArrayBuffer(16) }, fs_parse_face: () => 0 }),
    (err) => err.code === FONT_SHAPER_ERROR.MISSING_EXPORT && Array.isArray(err.missing) && err.missing.includes('fs_advance_of'),
  );
  const v = validateFontShaperExports(null);
  assert.equal(v.ok, false);
  assert.ok(v.missing.includes('memory'));
});

test('openFace rejects empty bytes, non-byte input and fs_parse_face failure codes', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  assert.throws(() => shaper.openFace(new Uint8Array(0)), (err) => err.code === FONT_SHAPER_ERROR.INVALID_FONT_BYTES);
  assert.throws(() => shaper.openFace('not-bytes'), (err) => err instanceof FontShaperError);
  assert.throws(() => shaper.openFace(new Uint8Array(128).fill(7), { fontSizePx: 16 }), (err) => {
    assert.equal(err.code, FONT_SHAPER_ERROR.FACE_PARSE_FAILED);
    assert.equal(typeof err.nativeCode, 'number');
    assert.notEqual(err.nativeCode, 0);
    return true;
  });
});

test('invalid codePoint and fontSizePx values are rejected with typed errors', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  shaper.openFace(buildTestTtf(), { family: 'T', fontSizePx: 16 });
  assert.throws(() => shaper.getAdvance(-1), (err) => err.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT);
  assert.throws(() => shaper.getAdvance(0x110000), (err) => err.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT);
  assert.throws(() => shaper.getAdvance(NaN), (err) => err.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT);
  assert.throws(() => shaper.getKern(65, -5), (err) => err.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT);
  assert.throws(() => shaper.getAdvance({ family: 'T', sizePx: -2 }, 65), (err) => err.code === FONT_SHAPER_ERROR.INVALID_FONT_SIZE);
  assert.throws(() => shaper.getAdvance({ family: 'UnknownFamily', sizePx: 16 }, 65), (err) => err.code === FONT_SHAPER_ERROR.FACE_NOT_FOUND);
});

test('checkShaping returns structured { code, ok, reason } and dispose invalidates further calls', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  shaper.openFace(buildTestTtf(), { fontSizePx: 16 });
  const res = shaper.checkShaping([65, 86]);
  assert.equal(res.ok, true);
  assert.equal(res.code, 0);
  assert.equal(res.reason, 'ok');

  shaper.dispose();
  assert.throws(() => shaper.getAdvance(65), (err) => err.code === FONT_SHAPER_ERROR.DISPOSED);
});

test('air-font leaf modules export the full public surface and the index barrel is retired', () => {
  const surfaceByLeaf = [
    [fontShaperModule, 'font-shaper.mjs', ['createFontShaper', 'createFontShaperAsync', 'createFontMetricsProvider', 'AirFontShaper', 'FontShaperError']],
    [textLayoutModule, 'text-layout.mjs', ['layoutText']],
    [glyphAtlasModule, 'glyph-atlas.mjs', ['createGlyphAtlas', 'emitGlyphQuads']],
  ];
  for (const [mod, file, names] of surfaceByLeaf) {
    for (const name of names) {
      assert.equal(typeof mod[name], 'function', `${name} must be exported from ${file}`);
    }
    assert.equal(typeof mod.WHITE_SPACE === 'undefined', true); // 只导出 air-font 自身接口，不污染 style 常量
  }
  assert.equal(fs.existsSync(new URL('../../src/air-font/index.mjs', import.meta.url)), false, 'the test-only index.mjs barrel must stay deleted');
});

test('air-font runtime source files are browser/wx safe (no node:, DOM globals, eval, new Function, drive letters, CRLF)', () => {
  const files = ['font-shaper.mjs', 'text-layout.mjs', 'glyph-atlas.mjs'];
  const forbidden = [
    /\bfrom\s+['"]node:/,
    /\bimport\s*\(\s*['"]node:/,
    /\brequire\s*\(\s*['"]node:/,
    /\bdocument\b/,
    /\bwindow\b/,
    /\bHTMLElement\b/,
    /\bgetComputedStyle\b/,
    /\belementFromPoint\b/,
    /\bMutationObserver\b/,
    /\bcustomElements\b/,
    /\.measureText\s*\(/,
    /\bctx\.measureText\b/,
    /\bHTMLCanvasElement\b/,
    /\bgetContext\s*\(/,
    /eval\s*\(/,
    /new\s+Function\b/,
    /[A-Za-z]:[\\/]/,
  ];
  for (const name of files) {
    const url = new URL(`../../src/air-font/${name}`, import.meta.url);
    const raw = fs.readFileSync(url, 'utf8');
    assert.equal(raw.includes('\r'), false, `${name} must use LF line endings`);
    for (const re of forbidden) {
      assert.equal(re.test(raw), false, `${name} contains forbidden pattern ${re}`);
    }
  }
});

test('FONT_SHAPER_REQUIRED_FUNCTIONS lists the 14 fs_* ABI functions used by the bridge', () => {
  assert.equal(FONT_SHAPER_REQUIRED_FUNCTIONS.length, 14);
  for (const fn of FONT_SHAPER_REQUIRED_FUNCTIONS) assert.ok(fn.startsWith('fs_'));
});

test('WebAssemblyModule can be an injected factory function returning Module or Instance', () => {
  const bytes = readWasmBytes();
  const factoryMod = (input) => new WebAssembly.Module(input);
  const s1 = createFontShaper({ wasmBytes: bytes, WebAssemblyModule: factoryMod });
  s1.openFace(buildTestTtf(), { fontSizePx: 10 });
  assert.ok(Math.abs(s1.getAdvance(65) - 6) < 1e-4);

  const factoryInst = (input) => WebAssembly.Instance
    ? new WebAssembly.Instance(new WebAssembly.Module(input), {})
    : null;
  const s2 = createFontShaper({ wasmBytes: bytes, WebAssemblyModule: factoryInst });
  s2.openFace(buildTestTtf(), { fontSizePx: 10 });
  assert.ok(Math.abs(s2.getAdvance(65) - 6) < 1e-4);
});

test('AirFontShaper supports getKerning alias, (codePoint, fontSpec) order, and fontMetrics(fontBytes, options)', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  shaper.openFace(buildTestTtf(), { family: 'OrderFace', fontSizePx: 20 });
  assert.equal(shaper.getKerning(65, 86), shaper.getKern(65, 86));
  assert.ok(Math.abs(shaper.getAdvance(65, { family: 'OrderFace', sizePx: 20 }) - 12) < 1e-4);

  const m = shaper.fontMetrics(buildTestTtf(), { fontSizePx: 40 });
  assert.equal(m.unitsPerEm, 1000);
  assert.ok(Math.abs(m.ascent - 32) < 1e-3);
  assert.ok(Math.abs(m.descent - 8) < 1e-3);
});

test('AirFontShaper exposes lineHeight and ascenderPx/descenderPx aliases on getMetrics result', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  shaper.openFace(buildTestTtf(), { family: 'AliasFace', fontSizePx: 20 });
  const m = shaper.getMetrics({ family: 'AliasFace', sizePx: 20 });
  assert.equal(m.lineHeight, m.lineHeightPx);
  assert.equal(m.ascenderPx, m.ascentPx);
  assert.equal(m.descenderPx, m.descentPx);
  assert.equal(m.ascent, m.ascentPx);
  assert.equal(m.descent, m.descentPx);
});

// ---------- P2-1.6 回归：codePoint 归一化 / fontMetrics 非变更式与签名 / 共享 wasm 实例状态 ----------

test('P2-1.6: multi-character strings are rejected as code points instead of silently taking the first char', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  shaper.openFace(buildTestTtf(), { family: 'T', fontSizePx: 20 });
  assert.throws(() => shaper.getAdvance('AV'), (err) => err instanceof FontShaperError && err.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT);
  assert.throws(() => shaper.getKern('AV', 86), (err) => err.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT);
  assert.throws(() => shaper.getKern(65, 'AV'), (err) => err.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT);
  assert.throws(() => shaper.getAdvances(['AV']), (err) => err.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT);
  // 单个 code point（含 astral 代理对）仍被接受，且与整数 codePoint 结果一致
  assert.ok(Math.abs(shaper.getAdvance('A') - 12) < 1e-4);
  assert.equal(typeof shaper.getAdvance('😀'), 'number');
  assert.equal(shaper.getAdvance('\u4e00'), shaper.getAdvance(0x4e00));
  assert.ok(Math.abs(shaper.getAdvance('\u4e00') - 20) < 1e-4);
});

test('P2-1.6: getAdvance accepts an openFace handle in (codePoint, face) order', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  const face = shaper.openFace(buildTestTtf(), { family: 'T', fontSizePx: 20 });
  assert.ok(Math.abs(shaper.getAdvance(65, face) - 12) < 1e-4);
  assert.equal(shaper.getAdvance(65, face), shaper.getAdvance(face, 65));
  assert.equal(shaper.glyphAdvance(86, face), shaper.getAdvance(face, 86));
});

test('P2-1.6: fontMetrics(fontBytes) temporarily parses without registering a face or hijacking the default face', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  const faceA = shaper.openFace(buildTestTtf(), { family: 'F1', fontSizePx: 20 });
  const facesBefore = shaper._faces.length;
  const defaultBefore = shaper._defaultFace;
  const publicFaceBefore = shaper.face;

  const mB = shaper.fontMetrics(buildTestTtf({ unitsPerEm: 2000 }), { fontSizePx: 40 });
  assert.deepEqual(mB, { unitsPerEm: 2000, ascent: 16, descent: 4, lineGap: 0 });
  // 不追加 _faces、不改 _defaultFace / this.face
  assert.equal(shaper._faces.length, facesBefore);
  assert.equal(shaper._defaultFace, defaultBefore);
  assert.equal(shaper.face, publicFaceBefore);
  assert.equal(shaper.hasFamily('face-2'), false);

  // 临时解析覆写了 wasm 全局 face 状态；之后对已打开 face 的查询仍返回正确度量
  assert.ok(Math.abs(shaper.getAdvance(faceA, 65) - 12) < 1e-4);
  assert.ok(Math.abs(shaper.getAdvance(65) - 12) < 1e-4);
  assert.equal(shaper.getMetrics(faceA).unitsPerEm, 1000);
  assert.equal(shaper._faces.length, facesBefore);
});

test('P2-1.6: fontMetrics supports the (unitsPerEm, ascent, descent, lineGap) tuple form', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  const m = shaper.fontMetrics(1000, 800, -200, 0);
  assert.deepEqual(m, { unitsPerEm: 1000, ascent: 800, descent: 200, lineGap: 0 });
  const m2 = shaper.fontMetrics(2048, -1600, 400, 0);
  assert.deepEqual(m2, { unitsPerEm: 2048, ascent: 1600, descent: 400, lineGap: 0 });
});

test('P2-1.6: shapers wrapping the same wasm instance do not cross-talk loaded face state', () => {
  const bytes = readWasmBytes();
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const s1 = createFontShaper({ instance });
  const s2 = createFontShaper({ exports: instance.exports });
  const fontA = buildTestTtf(); // unitsPerEm 1000 -> at 20px, A=600 units = 12px
  const fontB = buildTestTtf({ unitsPerEm: 2000 }); // unitsPerEm 2000 -> at 20px, A=600 units = 6px
  const fa = s1.openFace(fontA, { family: 'SharedA', fontSizePx: 20 });
  const fb = s2.openFace(fontB, { family: 'SharedB', fontSizePx: 20 });

  // 交替查询：每次都必须得到自己 face 的度量，而不是另一个包装最近解析的字体
  assert.ok(Math.abs(s1.getAdvance(fa, 65) - 12) < 1e-4);
  assert.ok(Math.abs(s2.getAdvance(fb, 65) - 6) < 1e-4);
  assert.ok(Math.abs(s1.getAdvance(fa, 65) - 12) < 1e-4);
  assert.ok(Math.abs(s2.getAdvance(fb, 65) - 6) < 1e-4);
  assert.equal(s1.getMetrics(fa).unitsPerEm, 1000);
  assert.equal(s2.getMetrics(fb).unitsPerEm, 2000);
  assert.ok(Math.abs(s1.getKern(fa, 65, 86) - (-1)) < 1e-3);
  assert.ok(Math.abs(s2.getKern(fb, 65, 86) - (-0.5)) < 1e-3);

  // 批量查询覆写输入缓冲后，跨包装的下一回单字查询也能自动恢复
  s1.getAdvances(fa, [65, 86]);
  assert.ok(Math.abs(s2.getAdvance(fb, 65) - 6) < 1e-4);
  assert.ok(Math.abs(s1.getAdvance(fa, 65) - 12) < 1e-4);
});
