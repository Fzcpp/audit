import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as glyphAtlasModule from '../../src/air-font/glyph-atlas.mjs';

const { createGlyphAtlas, emitGlyphQuads } = glyphAtlasModule;

const BASELINE_SHA = '59f966d4744a5747b04e895d41c37f916d8f128d';
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const INFO_ENUM = ['pageIndex', 'x', 'y', 'u0', 'v0', 'u1', 'v1', 'width', 'height'];
const INFO_META = [
  'key', 'bearingX', 'anchorX', 'anchorY', 'penOffsetX', 'baselineY',
  'advancePx', 'advanceSource', 'codePoint', 'char', 'preset',
];
const QUAD_ENUM = ['x', 'y', 'w', 'h', 'u0', 'v0', 'u1', 'v1', 'color', 'clipRect'];
const QUAD_META = ['pageIndex', 'key', 'codePoint'];

async function loadBaselineModule() {
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-font/glyph-atlas.mjs`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const rewritten = source.replace(/from '(\.\.\/[^']+)'/g, (_all, rel) => {
    const abs = path.resolve(REPO_ROOT, 'src/air-font', rel);
    return `from '${pathToFileURL(abs).href}'`;
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1020-glyph-atlas-baseline-'));
  const tmpFile = path.join(tmpDir, 'glyph-atlas-baseline.mjs');
  try {
    fs.writeFileSync(tmpFile, rewritten, 'utf8');
    return await import(pathToFileURL(tmpFile).href);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const baselinePromise = loadBaselineModule();

function forInKeys(obj) {
  const keys = [];
  for (const k in obj) keys.push(k);
  return keys;
}

function symbolSummary(obj) {
  return Object.getOwnPropertySymbols(obj).map((sym) => {
    const desc = Object.getOwnPropertyDescriptor(obj, sym);
    return {
      description: sym.description,
      enumerable: desc.enumerable,
      writable: desc.writable,
      configurable: desc.configurable,
      valueIsObject: desc.value !== null && typeof desc.value === 'object',
      keys: desc.value && typeof desc.value === 'object' ? Object.keys(desc.value) : null,
    };
  });
}

function ownKeyShape(obj) {
  return Reflect.ownKeys(obj).map((k) => (typeof k === 'symbol' ? `sym:${k.description}` : k));
}

function snapshotGlyphInfo(info) {
  const meta = {};
  for (const field of INFO_META) meta[field] = info[field];
  return {
    keys: Object.keys(info),
    ownNames: Object.getOwnPropertyNames(info),
    symbols: symbolSummary(info),
    ownKeyShape: ownKeyShape(info),
    forIn: forInKeys(info),
    json: JSON.stringify(info),
    spread: { ...info },
    assign: Object.assign({}, info),
    meta,
  };
}

function snapshotQuad(quad) {
  const meta = {};
  for (const field of QUAD_META) meta[field] = quad[field];
  return {
    keys: Object.keys(quad),
    ownNames: Object.getOwnPropertyNames(quad),
    symbols: symbolSummary(quad),
    ownKeyShape: ownKeyShape(quad),
    forIn: forInKeys(quad),
    json: JSON.stringify(quad),
    spread: { ...quad },
    assign: Object.assign({}, quad),
    meta,
    hasStroke: Object.prototype.hasOwnProperty.call(quad, 'textStroke'),
    strokeVisible: quad.strokeVisible === undefined ? '<undefined>' : quad.strokeVisible,
    textStroke: quad.textStroke === undefined ? '<undefined>' : quad.textStroke,
  };
}

function safeLookupSnapshot(atlas, key) {
  let infoRes;
  let hasRes;
  let err = null;
  try {
    infoRes = atlas.getGlyph(key);
    hasRes = atlas.hasGlyph(key);
  } catch (e) {
    err = String(e && e.message ? e.message : e);
  }
  if (err !== null) return { err };
  return {
    has: hasRes,
    info: infoRes === null ? null : snapshotGlyphInfo(infoRes),
  };
}

function runSequence(mod) {
  const { createGlyphAtlas: makeAtlas, emitGlyphQuads: emitQuads } = mod;
  const log = [];
  const atlas = makeAtlas({ maxWidth: 128, maxHeight: 128, padding: 2, maxPages: 8 });

  const entries = [
    { key: 'A', codePoint: 65, width: 10, height: 12, bearingX: 1, baselineY: 10, advancePx: 11, advanceSource: 'explicit' },
    { key: 'B', codePoint: 66, width: 9, height: 11, bearingX: -1.5, baselineY: 9, advancePx: 10.5, advanceSource: 'explicit' },
    { key: 'emoji-raw', codePoint: 0x1f600, char: '😀', width: 14, height: 14, bearingX: 2, baselineY: 13, advancePx: 15 },
    { key: 'nul-key', codePoint: 0, char: '\0', width: 0, height: 0 },
    { key: 'bare-str-code', width: 6, height: 7, bearingX: 0.5, advancePx: null },
    { key: 'F', codePoint: 70, width: 8, height: 9, bearingX: 1, baselineY: 8, advancePx: 9 },
    { key: '😀', codePoint: 0x1f601, width: 12, height: 12, bearingX: 1, baselineY: 11, advancePx: 13 },
  ];
  for (const entry of entries) {
    log.push({ op: 'addGlyph', key: String(entry.key), out: snapshotGlyphInfo(atlas.addGlyph(entry)) });
  }
  assert.equal(log.length, entries.length);

  atlas.loadPresetPage({
    width: 32,
    height: 32,
    data: new Uint8Array(32 * 32),
    glyphs: [{ key: 'preset-x', codePoint: 120, x: 1, y: 1, width: 4, height: 4, bearingX: 1, baselineY: 4, advancePx: 5 }],
  });

  const lookupKeys = [
    'A', 'B', 'preset-x', 'missing-key', '', 'ab', 'a\u0301',
    '\0', '0', 0, -0, 65, 66, 0x1f600, 0x1f601,
    '😀', '\ud83d\ude00', '\ude00\ud83d', '\ud800', '\udc00',
    1, -1, 1.5, 0x10ffff, 0x110000, NaN, Infinity, -Infinity,
    null, undefined, true, false, 65n, Symbol('sym-key'),
    ['A'], { toString() { return 'A'; } }, 'bare-str-code', 'cp:70',
  ];
  // 'bare-str-code' key contains multiple code points -> only direct hit; add a single-char direct key 'F' above.
  for (const key of lookupKeys) {
    log.push({ op: 'lookup', key: typeof key === 'symbol' ? key.toString() : String(key), res: safeLookupSnapshot(atlas, key) });
  }

  // Force fallbackKeyMemo to cross its 4096-entry FIFO cap with mixed hits and misses.
  for (let i = 0; i < 4200; i += 1) {
    const k = i % 3 === 0 ? `miss-${i}` : (i % 3 === 1 ? 'A' : 'B');
    if (i % 17 === 0 || i >= 4180) {
      log.push({ op: 'memo', i, res: safeLookupSnapshot(atlas, k) });
    } else {
      atlas.getGlyph(k);
      atlas.hasGlyph(k);
    }
  }
  atlas.clear();
  log.push({ op: 'afterClear', A: safeLookupSnapshot(atlas, 'A'), cp65: safeLookupSnapshot(atlas, 65) });
  atlas.addGlyph(entries[0]);
  atlas.addGlyph(entries[1]);
  log.push({ op: 'afterReadd', A: safeLookupSnapshot(atlas, 'A'), a: safeLookupSnapshot(atlas, 'a'), cp65: safeLookupSnapshot(atlas, '65') });

  // Plain and stroked quad emission.
  const font = { family: 'Inter', weight: 400, style: 'normal', sizePx: 14 };
  atlas.addGlyph({ key: 'Inter|400|normal|14|65', codePoint: 65, width: 10, height: 12, bearingX: 1, baselineY: 10, advancePx: 11 });
  const lines = [{
    baselineY: 20,
    glyphs: [
      { key: 'A', codePoint: 65, x: 0 },
      { key: 'B', codePoint: 66, x: 12 },
      { key: 'A', codePoint: 65, x: 24 },
      { key: 'missing-quad', codePoint: 9999, x: 40 },
    ],
  }];
  const plainQuads = emitQuads({ lines, atlas, originX: 5, originY: 7, color: [0.25, 0.5, 0.75, 1], clipRect: [0, 0, 50, 50] });
  log.push({ op: 'plainQuads', quads: plainQuads.map(snapshotQuad) });
  const strokedQuads = emitQuads({
    lines, atlas, originX: 5, originY: 7,
    color: [1, 0, 0, 1],
    textStroke: { width: 2, color: { r: 0, g: 0, b: 1, a: 0.8 } },
  });
  log.push({ op: 'strokedQuads', quads: strokedQuads.map(snapshotQuad) });
  log.push({ op: 'fontQuads', quads: emitQuads({ lines, atlas, font }).map(snapshotQuad) });

  // LRU red-line oracle: 1 page of exact pixel capacity, touch specific keys via
  // getGlyph/hasGlyph/direct/codePoint/alias, then overflow to force eviction.
  const lruAtlas = makeAtlas({ maxWidth: 32, maxHeight: 32, padding: 1, maxPages: 1, overflowPolicy: 'evict-lru' });
  for (let i = 0; i < 4; i += 1) {
    lruAtlas.addGlyph({ key: `lru-${i}`, codePoint: 1000 + i, width: 14, height: 14, advancePx: 15 });
  }
  // Touch lru-3 via codePoint string and lru-2 via hasGlyph so lru-0 becomes oldest.
  lruAtlas.getGlyph(1003);
  lruAtlas.hasGlyph('lru-2');
  // Miss lookups must not touch anything.
  lruAtlas.getGlyph('nonexistent-long-key');
  lruAtlas.hasGlyph('also-missing');
  const lruInsert = lruAtlas.addGlyph({ key: 'lru-new', codePoint: 2000, width: 14, height: 14, advancePx: 15 });
  log.push({
    op: 'lruEvict',
    inserted: lruInsert ? snapshotGlyphInfo(lruInsert) : null,
    survivors: ['lru-0', 'lru-1', 'lru-2', 'lru-3', 'lru-new'].map((k) => [k, lruAtlas.hasGlyph(k)]),
    stats: lruAtlas.getStats(),
  });

  return log;
}

function assertMatchesBaselineObject(actual, expected, label) {
  assert.deepEqual(actual, expected, label);
}

test('M1020: GlyphInfo/Quad full property, metadata and serialization contract matches fixed-sha baseline byte for byte', async () => {
  const baselineMod = await baselinePromise;
  const baselineLog = runSequence(baselineMod);
  const optLog = runSequence({ createGlyphAtlas, emitGlyphQuads });

  assertMatchesBaselineObject(optLog, baselineLog, 'full operation log deepStrictEqual vs baseline');
  assert.equal(JSON.stringify(optLog), JSON.stringify(baselineLog), 'byte-for-byte JSON log equality vs baseline');
});

test('M1020: baseline itself carries 1 non-enumerable symbol slot; Reflect.ownKeys, Object.keys, spread, JSON match baseline', async () => {
  const baselineMod = await baselinePromise;
  const bAtlas = baselineMod.createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  const oAtlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  const entry = { key: 'k', codePoint: 107, width: 8, height: 9, bearingX: 1, baselineY: 9, advancePx: 10 };

  const bInfo = bAtlas.addGlyph(entry);
  const oInfo = oAtlas.addGlyph(entry);
  assert.equal(Object.getOwnPropertySymbols(bInfo).length, 1, 'baseline GlyphInfo has 1 symbol own key');
  assert.equal(Reflect.ownKeys(bInfo).length, 10, 'baseline Reflect.ownKeys has 9 strings + 1 symbol');

  for (const [bObj, oObj, enumKeys, metaFields] of [
    [bInfo, oInfo, INFO_ENUM, INFO_META],
    [bAtlas.getGlyph('k'), oAtlas.getGlyph('k'), INFO_ENUM, INFO_META],
    [
      baselineMod.emitGlyphQuads({ lines: [{ baselineY: 20, glyphs: [{ key: 'k', codePoint: 107, x: 0 }] }], atlas: bAtlas })[0],
      emitGlyphQuads({ lines: [{ baselineY: 20, glyphs: [{ key: 'k', codePoint: 107, x: 0 }] }], atlas: oAtlas })[0],
      QUAD_ENUM,
      QUAD_META,
    ],
  ]) {
    assert.deepEqual(Object.keys(oObj), Object.keys(bObj));
    assert.deepEqual(Object.keys(oObj), enumKeys);
    assert.deepEqual(Object.getOwnPropertyNames(oObj), Object.getOwnPropertyNames(bObj));
    assert.deepEqual(forInKeys(oObj), forInKeys(bObj));
    assert.equal(JSON.stringify(oObj), JSON.stringify(bObj));
    assert.deepEqual({ ...oObj }, { ...bObj });
    assert.deepEqual(Object.assign({}, oObj), Object.assign({}, bObj));
    assert.equal(Object.getOwnPropertySymbols({ ...oObj }).length, 0);
    assert.equal(Reflect.ownKeys(oObj).length, Reflect.ownKeys(bObj).length);

    const oSyms = Object.getOwnPropertySymbols(oObj);
    const bSyms = Object.getOwnPropertySymbols(bObj);
    assert.equal(oSyms.length, bSyms.length);
    assert.equal(oSyms.length, 1);
    assert.equal(oSyms[0].description, bSyms[0].description);
    const oDesc = Object.getOwnPropertyDescriptor(oObj, oSyms[0]);
    const bDesc = Object.getOwnPropertyDescriptor(bObj, bSyms[0]);
    assert.equal(oDesc.enumerable, false);
    assert.equal(oDesc.writable, true);
    assert.equal(oDesc.configurable, true);
    assert.equal(oDesc.writable, bDesc.writable);
    assert.equal(oDesc.configurable, bDesc.configurable);
    assert.deepEqual(Object.keys(oDesc.value).sort(), metaFields.slice().sort());

    const proto = Object.getPrototypeOf(oObj);
    const bProto = Object.getPrototypeOf(bObj);
    assert.equal(Object.getPrototypeOf(proto), Object.prototype);
    for (const field of metaFields) {
      const d = Object.getOwnPropertyDescriptor(proto, field);
      const bd = Object.getOwnPropertyDescriptor(bProto, field);
      assert.equal(typeof d.get, 'function', `${field} getter`);
      assert.equal(typeof d.set, 'function', `${field} setter`);
      assert.equal(d.enumerable, false);
      assert.equal(d.configurable, true);
      assert.equal(d.enumerable, bd.enumerable);
      assert.equal(d.configurable, bd.configurable);
      assert.equal(Object.prototype.hasOwnProperty.call(oObj, field), false, `${field} not own`);
    }
  }
});

test('M1020: every metadata getter/setter round-trips with strict instance isolation and slot-level semantics', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  const a = atlas.addGlyph({ key: 'A', codePoint: 65, width: 10, height: 12, bearingX: 1, baselineY: 10, advancePx: 11, advanceSource: 'explicit' });
  const b = atlas.getGlyph('A');
  assert.notEqual(a, b);

  const infoValues = {
    key: 'mut-key',
    bearingX: -42.5,
    anchorX: 17,
    anchorY: -3,
    penOffsetX: 9.25,
    baselineY: 88,
    advancePx: 123.5,
    advanceSource: 'mut-source',
    codePoint: 0x1f642,
    char: '🙂',
    preset: true,
  };
  const originalB = {};
  for (const field of INFO_META) originalB[field] = b[field];
  for (const field of INFO_META) {
    a[field] = infoValues[field];
    assert.equal(a[field], infoValues[field], `roundtrip ${field}`);
  }
  // Fresh reads from atlas must be unaffected by mutations on a, and b untouched.
  const fresh = atlas.getGlyph('A');
  assert.equal(fresh.key, 'A');
  assert.equal(fresh.advancePx, 11);
  assert.equal(fresh.bearingX, 1);
  assert.equal(fresh.preset, false);
  for (const field of INFO_META) {
    assert.equal(b[field], originalB[field], `b.${field} unaffected by a mutation`);
    assert.equal(fresh[field], originalB[field], `fresh.${field} unaffected by a mutation`);
  }
  assert.deepEqual(Object.keys(a), INFO_ENUM);
  assert.equal(JSON.stringify(a).includes('mut-key'), false);

  // Hidden symbol slot replacement, direct slot field write and deletion behave identically to baseline contract.
  const sym = Object.getOwnPropertySymbols(a)[0];
  a[sym].advancePx = 77;
  assert.equal(a.advancePx, 77);
  assert.equal(b.advancePx, 11);
  a[sym] = { key: 'slot-replaced', bearingX: 5 };
  assert.equal(a.key, 'slot-replaced');
  assert.equal(a.bearingX, 5);
  assert.equal(a.advancePx, undefined);
  assert.equal(delete a[sym], true);
  assert.equal(Object.getOwnPropertySymbols(a).length, 0);
  assert.throws(() => a.key, TypeError, 'accessor reads through missing symbol slot throws TypeError like baseline');

  const quads = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: [{ key: 'A', codePoint: 65, x: 0 }, { key: 'A', codePoint: 65, x: 12 }] }],
    atlas,
  });
  assert.equal(quads.length, 2);
  const [q0, q1] = quads;
  q0.pageIndex = 9;
  q0.key = 'q-mut';
  q0.codePoint = 999;
  assert.equal(q0.pageIndex, 9);
  assert.equal(q0.key, 'q-mut');
  assert.equal(q0.codePoint, 999);
  assert.equal(q1.pageIndex, 0);
  assert.equal(q1.key, 'A');
  assert.equal(q1.codePoint, 65);
  assert.deepEqual(Object.keys(q0), QUAD_ENUM);
});

test('M1020: construction never uses defineProperties and keeps single non-enumerable symbol slot contract', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  atlas.addGlyph({ key: 'A', codePoint: 65, width: 10, height: 12, bearingX: 1, baselineY: 10, advancePx: 11 });

  const origDefineProperties = Object.defineProperties;
  let definePropertiesCalls = 0;
  Object.defineProperties = function (...args) {
    definePropertiesCalls += 1;
    return origDefineProperties.apply(Object, args);
  };
  try {
    for (let i = 0; i < 50; i += 1) {
      const g = atlas.getGlyph('A');
      assert.equal(g.key, 'A');
      assert.equal(Object.keys(g).length, 9);
      assert.equal(Object.getOwnPropertySymbols(g).length, 1);
      const quads = emitGlyphQuads({ lines: [{ baselineY: 20, glyphs: [{ key: 'A', codePoint: 65, x: i }] }], atlas });
      assert.equal(quads.length, 1);
      assert.equal(quads[0].key, 'A');
      assert.equal(Object.getOwnPropertySymbols(quads[0]).length, 1);
    }
  } finally {
    Object.defineProperties = origDefineProperties;
  }
  assert.equal(definePropertiesCalls, 0);
});

test('M1020: lookupCodePoint inline charCodeAt fast path matches baseline across surrogate, number and hostile key edges', async () => {
  const baselineMod = await baselinePromise;

  function buildAndProbe(mod) {
    const atlas = mod.createGlyphAtlas({ maxWidth: 256, maxHeight: 256, padding: 1, maxPages: 16 });
    const codePointsToSeed = [
      0, 1, 65, 0x7f, 0x80, 0x7ff, 0x800,
      0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000,
      0xffff, 0x10000, 0x10001, 0x1f600, 0x10fffe, 0x10ffff,
    ];
    for (const cp of codePointsToSeed) {
      atlas.addGlyph({ key: `seed-${cp}`, codePoint: cp, width: 4, height: 4, advancePx: 5 });
    }
    atlas.addGlyph({ key: '0', width: 3, height: 3, advancePx: 4 });

    const probes = [];
    for (let cp = 0; cp <= 0x1f0; cp += 1) probes.push(String.fromCharCode(cp));
    for (const code of [0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0xffff]) {
      probes.push(String.fromCharCode(code));
    }
    for (const hi of [0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff]) {
      for (const lo of [0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff]) {
        probes.push(String.fromCharCode(hi, lo));
      }
    }
    probes.push('\ud800\udc00', '\udbff\udfff', '😀', '\ud800a', 'a\ud800', '\udc00\ud800', '', 'ab', '0', '65', 'a\u0301');
    for (const n of [-Infinity, Infinity, NaN, -1, -0, 0, 1, 1.5, 65, 65.5, 0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0xffff, 0x10000, 0x10ffff, 0x110000, -0x10ffff, Number.MAX_SAFE_INTEGER]) {
      probes.push(n);
    }
    probes.push(null, undefined, true, false, 65n, -0n, Symbol('65'), ['a'], { toString() { return 'a'; } }, new Number(65));

    return probes.map((p) => {
      const desc = typeof p === 'string' ? { t: 's', v: Array.from(p).map((c) => c.charCodeAt(0)), raw: p } : { t: typeof p, v: String(p) };
      const has = atlas.hasGlyph(p);
      const g = atlas.getGlyph(p);
      return {
        desc,
        has,
        key: g ? g.key : null,
        cp: g ? g.codePoint : null,
      };
    });
  }

  const expected = buildAndProbe(baselineMod);
  const actual = buildAndProbe({ createGlyphAtlas });
  assert.deepEqual(actual, expected);
});

test('M1020: negative-case guards catch shared-metadata and enumerable-symbol regressions', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  const a = atlas.addGlyph({ key: 'iso-a', codePoint: 65, width: 8, height: 8 });
  const b = atlas.getGlyph('iso-a');
  a.advancePx = 4321;
  assert.notEqual(b.advancePx, 4321, 'would fail if meta object were shared across instances');
  a.key = 'poison';
  assert.equal(atlas.getGlyph('iso-a').key, 'iso-a', 'would fail if instance edits leaked into atlas record');

  for (const obj of [a, emitGlyphQuads({ lines: [{ baselineY: 20, glyphs: [{ key: 'iso-a', x: 0 }] }], atlas })[0]]) {
    assert.equal(Object.getOwnPropertySymbols(obj).length, 1, 'would fail if symbol slot removed or duplicated');
    assert.equal(Object.getOwnPropertyDescriptor(obj, Object.getOwnPropertySymbols(obj)[0]).enumerable, false, 'would fail if symbol slot became enumerable');
    assert.equal(Object.getOwnPropertySymbols({ ...obj }).length, 0, 'spread must not copy symbol slot');
    assert.equal(JSON.stringify(obj).includes('airGlyphInfoMeta'), false);
  }
});

test('M1020: public exports unchanged and source stays browser-safe ESM', async () => {
  const baselineMod = await baselinePromise;
  assert.deepEqual(Object.keys(glyphAtlasModule).sort(), Object.keys(baselineMod).sort());
  assert.equal(glyphAtlasModule.default, glyphAtlasModule.createGlyphAtlas);
  const srcPath = fileURLToPath(new URL('../../src/air-font/glyph-atlas.mjs', import.meta.url));
  const text = fs.readFileSync(srcPath, 'utf8');
  assert.equal(text.includes('\r'), false, 'pure LF line endings');
  assert.equal(/from\s+['"]node:/.test(text), false, 'no node: imports');
  assert.equal(/\beval\s*\(/.test(text), false, 'no eval');
  assert.equal(/new\s+Function\s*\(/.test(text), false, 'no new Function');
});
