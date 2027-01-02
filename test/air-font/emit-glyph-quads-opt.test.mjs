import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';

const BASELINE_SHA = '89c9dec76c05e223db80c56f5157e22b3bdda8d9';
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function loadBaselineModule() {
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-font/glyph-atlas.mjs`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const mirrorRoot = path.join(REPO_ROOT, 'out', `m1038-baseline-mirror-${process.pid}`);
  const mirrorFontDir = path.join(mirrorRoot, 'src', 'air-font');
  const mirrorTextureDir = path.join(mirrorRoot, 'src', 'air-texture');
  fs.mkdirSync(mirrorFontDir, { recursive: true });
  fs.mkdirSync(mirrorTextureDir, { recursive: true });
  for (const file of ['atlas-dirty.mjs', 'atlas-plan-kernel.mjs']) {
    fs.copyFileSync(path.join(REPO_ROOT, 'src', 'air-texture', file), path.join(mirrorTextureDir, file));
  }
  const mirrorFile = path.join(mirrorFontDir, 'glyph-atlas.mjs');
  try {
    fs.writeFileSync(mirrorFile, source, 'utf8');
    return import(pathToFileURL(mirrorFile).href).finally(() => {
      fs.rmSync(mirrorRoot, { recursive: true, force: true });
    });
  } catch (err) {
    fs.rmSync(mirrorRoot, { recursive: true, force: true });
    throw err;
  }
}

const baselinePromise = loadBaselineModule();

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

const PRIMARY = { family: 'OptPrimary', weight: 400, style: 'normal', sizePx: 16 };
const PRIMARY_BOLD = { family: 'OptPrimary', weight: 700, style: 'italic', sizePx: 16, keyPrefix: 'opb' };
const FALLBACK_A = { family: 'OptFallbackA', weight: 400, style: 'normal', sizePx: 16 };
const FALLBACK_B = { family: 'OptFallbackB', weight: 400, style: 'normal', sizePx: 20, cacheKey: 'ofb-cache' };

const PRIMARY_KEY = (cp) => `OptPrimary|400|normal|16|${cp}`;
const FALLBACK_A_KEY = (cp) => `OptFallbackA|400|normal|16|${cp}`;
const FALLBACK_B_KEY = (cp) => `ofb-cache|${cp}`;
const EXPLICIT_KEYS = ['explicit-a', 'explicit-b', 'explicit-missing', 777, FALLBACK_A_KEY(0x4e2d)];

const GLYPH_CPS = [
  65, 66, 67, 97, 98, 0x4e2d, 0x6587, 0x1f600, 0x1f680, 0x0301, 10, 13,
  0, 0x10ffff, 0x110000, -1, NaN, 97.5, 'A', '中', '😀', 'ab', '', null,
];

function seedAtlas(atlas) {
  for (const cp of [65, 66, 67, 97, 0x4e2d, 0x1f600, 0x0301]) {
    atlas.addGlyph({
      key: PRIMARY_KEY(cp), codePoint: cp, width: 9, height: 11,
      bearingX: 1, baselineY: 9, advancePx: 10,
    });
  }
  for (const phase of [0, 1, 2, 3]) {
    for (const cp of [65, 66, 0x4e2d]) {
      atlas.addGlyph({
        key: `${PRIMARY_KEY(cp)}|p${phase}`, codePoint: cp, width: 8 + phase, height: 10,
        bearingX: phase - 1, baselineY: 8, advancePx: 9,
      });
    }
    for (const cp of [0x4e2d, 0x6587]) {
      atlas.addGlyph({
        key: `${FALLBACK_A_KEY(cp)}|p${phase}`, codePoint: cp, width: 11 + phase, height: 12,
        bearingX: 1, baselineY: 10, advancePx: 12,
      });
    }
  }
  for (const cp of [65, 0x4e2d, 0x6587, 0x1f680]) {
    atlas.addGlyph({
      key: FALLBACK_A_KEY(cp), codePoint: cp, width: 10, height: 12,
      bearingX: 2, baselineY: 10, advancePx: 11,
    });
  }
  for (const cp of [0x6587, 0x1f600, 97]) {
    atlas.addGlyph({
      key: FALLBACK_B_KEY(cp), codePoint: cp, width: 13, height: 14,
      bearingX: 0, baselineY: 12, advancePx: 14,
    });
  }
  atlas.addGlyph({ key: 'opb|65', codePoint: 65, width: 12, height: 13, bearingX: 1, baselineY: 11, advancePx: 13 });
  atlas.addGlyph({ key: 'explicit-a', codePoint: 999, width: 7, height: 8, bearingX: 0, baselineY: 6, advancePx: 8 });
  atlas.addGlyph({ key: 'explicit-b', codePoint: 888, width: 6, height: 7, bearingX: 1, baselineY: 5, advancePx: 7 });
  atlas.addGlyph({ key: 'A', codePoint: 65, width: 9, height: 10, bearingX: 0, baselineY: 8, advancePx: 9 });
  atlas.addGlyph({ key: '😀', codePoint: 0x1f600, width: 12, height: 12, bearingX: 1, baselineY: 10, advancePx: 13 });
}

function cloneFont(font) {
  return font && typeof font === 'object' ? { ...font } : font;
}

function makeCaseSpec(rng, index) {
  const lineCount = index % 7 === 0 ? 0 : 1 + Math.floor(rng() * 3);
  const lines = [];
  for (let li = 0; li < lineCount; li += 1) {
    const glyphCount = index % 11 === 3 ? 0 : 2 + Math.floor(rng() * 14);
    const glyphs = [];
    let pen = 0;
    for (let gi = 0; gi < glyphCount; gi += 1) {
      const kind = rng();
      const g = { x: pen };
      pen += 7 + rng() * 7;
      if (kind < 0.55) {
        g.codePoint = pick(rng, GLYPH_CPS);
      } else if (kind < 0.7) {
        const cp = pick(rng, [65, 66, 97, 0x4e2d, 0x6587, 0x1f600]);
        g.codePoint = cp;
        g.char = String.fromCodePoint(cp);
      } else if (kind < 0.8) {
        g.char = pick(rng, ['A', 'B', '中', '😀', 'a', '🚀']);
      } else if (kind < 0.9) {
        g.key = pick(rng, EXPLICIT_KEYS);
        if (rng() < 0.5) g.codePoint = pick(rng, [65, 97, 0x4e2d]);
      } else {
        g.codePoint = pick(rng, [65, 66, 0x4e2d, 0x6587]);
        g.key = rng() < 0.5 ? null : undefined;
      }
      if (rng() < 0.2) g.penX = g.x + pick(rng, [-0.3, 0.25, 0.5, 0.75, 1.1]);
      if (rng() < 0.1) g.hidden = true;
      if (rng() < 0.08) g.collapsed = true;
      if (rng() < 0.12) g.blockRelative = false;
      if (rng() < 0.12) {
        g.textStroke = pick(rng, [
          { width: 0.75, color: [0, 0, 0, 1] },
          { width: 1.25, color: { r: 0.2, g: 0.3, b: 0.4, a: 0.9 } },
          { width: 0 },
          null,
        ]);
      }
      glyphs.push(g);
    }
    if (index % 13 === 5 && glyphs.length > 1) glyphs[1].key = 'missing-key-xyz';
    const line = { glyphs };
    if (rng() < 0.8) line.baselineY = 14 + li * 19;
    if (rng() < 0.35) line.x = pick(rng, [-4, 0, 6.5, 12]);
    if (rng() < 0.25) line.baselineMode = pick(rng, ['line-relative', 'block-relative']);
    if (line.baselineMode === 'line-relative') {
      line.top = li * 21 + pick(rng, [0, 2, -1]);
      line.height = 20;
    }
    if (rng() < 0.12) line.baselineScreenY = 30 + li * 18;
    lines.push(line);
  }

  const color = pick(rng, [
    [1, 0.5, 0.25, 1],
    [0.1, 0.2, 0.3, 0.4],
    new Float32Array([0.25, 0.5, 0.75, 1]),
    new Uint8Array([255, 128, 64, 255]),
    { r: 0.4, g: 0.5, b: 0.6, a: 1 },
    '#ffcc00',
    undefined,
  ]);
  const clipRect = pick(rng, [
    null, undefined, [0, 0, 200, 100], { x: 1, y: 2, width: 30, height: 40 },
    new Float32Array([0, 0, 64, 64]), false, '',
  ]);
  const fallbackFonts = pick(rng, [
    undefined,
    [],
    ['OptFallbackA'],
    ['OptMissingFb', 'OptFallbackA'],
    ['OptFallbackA', 'OptFallbackB'],
    [FALLBACK_A, FALLBACK_B],
    [FALLBACK_A, { family: 'OptFallbackB', sizePx: 20, cacheKey: 'ofb-cache' }],
    ['OptFallbackA', FALLBACK_A],
    ['', null, {}, { family: '' }, 'OptFallbackA'],
    [PRIMARY],
    ['OptPrimary'],
  ]);
  const font = pick(rng, [PRIMARY, PRIMARY, PRIMARY_BOLD, cloneFont(PRIMARY), FALLBACK_A, null, undefined]);
  const phases = pick(rng, [1, 1, 1, 4, 4, 0, 2]);
  const textStroke = pick(rng, [
    undefined,
    undefined,
    { width: 1.5, color: [0, 0, 0, 1] },
    { width: 2 },
    { width: 0.8, color: { r: 0.1, g: 0.1, b: 0.9, a: 1 } },
    { width: 0 },
    [1, 2],
  ]);
  const useKeyResolver = rng() < 0.16;
  return {
    label: `case-${index}`,
    lines,
    originX: pick(rng, [0, 5, -12.5, 100, '14', undefined]),
    originY: pick(rng, [0, 7, -3.25, '9', undefined]),
    color,
    clipRect,
    font: cloneFont(font),
    fallbackFonts: Array.isArray(fallbackFonts) ? fallbackFonts.slice() : fallbackFonts,
    phases,
    skipMissing: rng() < 0.55,
    advanceMissing: rng() < 0.5,
    textStroke,
    useKeyResolver,
    baselineMode: rng() < 0.15 ? 'line-relative' : undefined,
    mutateFallbackRound: index % 9 === 0,
  };
}

function buildRunContext(spec, atlas) {
  const tags = new WeakMap();
  const tag = (obj, label) => {
    if (obj && (typeof obj === 'object' || typeof obj === 'function')) tags.set(obj, label);
    return obj;
  };
  const lines = spec.lines.map((line, li) => {
    const glyphs = line.glyphs.map((g, gi) => tag({ ...g }, `glyph:${li}:${gi}`));
    return tag({ ...line, glyphs }, `line:${li}`);
  });
  const font = tag(cloneFont(spec.font), 'font');
  const fallbackFonts = Array.isArray(spec.fallbackFonts)
    ? spec.fallbackFonts.map((fb, i) => tag(cloneFont(fb), `fb:${i}`))
    : spec.fallbackFonts;
  if (Array.isArray(fallbackFonts)) {
    for (let i = 0; i < fallbackFonts.length; i += 1) tag(fallbackFonts[i], `fb:${i}`);
  }
  const resolverLog = [];
  const keyResolver = spec.useKeyResolver
    ? (g, line, f) => {
      const cp = g && g.codePoint;
      const result = g && g.codePoint === 66
        ? 'explicit-b'
        : (typeof cp === 'number' && Number.isInteger(cp) && cp > 0 && cp < 0x10000 && g.codePoint !== 67
          ? PRIMARY_KEY(cp)
          : (g && g.codePoint === 67 ? null : undefined));
      resolverLog.push([
        tags.get(g) ?? typeof g,
        tags.get(line) ?? typeof line,
        tags.get(f) ?? (f === undefined ? 'undef' : typeof f),
        result,
      ]);
      if (g && g.key === 'explicit-missing') throw new Error('resolver boom');
      return result;
    }
    : undefined;

  const options = {
    lines,
    atlas,
    originX: spec.originX,
    originY: spec.originY,
    color: spec.color,
    clipRect: spec.clipRect,
    font,
    fallbackFonts,
    phases: spec.phases,
    skipMissing: spec.skipMissing,
    advanceMissing: spec.advanceMissing,
    textStroke: spec.textStroke,
    baselineMode: spec.baselineMode,
  };
  if (keyResolver) options.keyResolver = keyResolver;
  return { options, fallbackFonts, resolverLog, tags };
}

function quadSnapshot(q) {
  const out = {};
  for (const key of [
    'x', 'y', 'w', 'h', 'u0', 'v0', 'u1', 'v1', 'pageIndex', 'key', 'codePoint', 'missing', 'strokeVisible',
  ]) {
    if (key in q) out[key] = q[key];
  }
  out.color = Array.isArray(q.color) ? q.color.slice() : q.color;
  out.clipRect = q.clipRect && typeof q.clipRect === 'object' ? JSON.parse(JSON.stringify(q.clipRect)) : q.clipRect;
  out.textStroke = q.textStroke === undefined
    ? undefined
    : { width: q.textStroke.width, color: q.textStroke.color.slice() };
  out.keys = Object.keys(q);
  out.ownNames = Object.getOwnPropertyNames(q);
  out.symbolCount = Object.getOwnPropertySymbols(q).length;
  out.protoIsObject = Object.getPrototypeOf(q) === Object.prototype || Object.getPrototypeOf(q) === null
    ? 'plain'
    : 'custom';
  return out;
}

function shareMatrix(quads, pickField) {
  const n = quads.length;
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    const row = [];
    for (let j = 0; j < n; j += 1) {
      row.push(pickField(quads[i]) === pickField(quads[j]) ? 1 : 0);
    }
    rows.push(row.join(''));
  }
  return rows;
}

function relationSnapshot(quads) {
  return {
    colorMatrix: shareMatrix(quads, (q) => q.color),
    clipMatrix: shareMatrix(quads, (q) => q.clipRect),
    strokeMatrix: shareMatrix(quads, (q) => (q.textStroke === undefined ? undefined : q.textStroke)),
    strokeColorMatrix: shareMatrix(quads, (q) => (q.textStroke ? q.textStroke.color : undefined)),
    colorFrozen: quads.map((q) => Object.isFrozen(q.color)),
    clipFrozen: quads.map((q) => Object.isFrozen(q.clipRect)),
    firstColorIsArray: quads.length ? Array.isArray(quads[0].color) : null,
    firstClipIsArray: quads.length ? Array.isArray(quads[0].clipRect) : null,
  };
}

function compareRuns(baseRun, optRun, label) {
  assert.equal(optRun.quads.length, baseRun.quads.length, `${label}: quad count`);
  assert.deepStrictEqual(
    optRun.quads.map(quadSnapshot),
    baseRun.quads.map(quadSnapshot),
    `${label}: quad fields`,
  );
  assert.deepStrictEqual(relationSnapshot(optRun.quads), relationSnapshot(baseRun.quads), `${label}: reference sharing`);
  assert.deepStrictEqual(optRun.resolverLog, baseRun.resolverLog, `${label}: keyResolver call sequence`);
  assert.deepStrictEqual(optRun.getGlyphLog, baseRun.getGlyphLog, `${label}: getGlyph call sequence`);
  assert.deepStrictEqual(optRun.stats, baseRun.stats, `${label}: atlas cache stats`);
}

function runRealAtlas(mod, spec, mock) {
  if (mock) {
    const log = [];
    const proto = createGlyphAtlas({ maxWidth: 256, maxHeight: 256, padding: 1 });
    seedAtlas(proto);
    const byKey = new Map();
    for (const cp of [65, 66, 67, 97, 0x4e2d, 0x6587, 0x1f600, 0x1f680, 0x0301]) {
      for (const k of [
        PRIMARY_KEY(cp), FALLBACK_A_KEY(cp), FALLBACK_B_KEY(cp),
        `${PRIMARY_KEY(cp)}|p0`, `${PRIMARY_KEY(cp)}|p1`, `${PRIMARY_KEY(cp)}|p2`, `${PRIMARY_KEY(cp)}|p3`,
        `${FALLBACK_A_KEY(cp)}|p0`, `${FALLBACK_A_KEY(cp)}|p1`, `${FALLBACK_A_KEY(cp)}|p2`, `${FALLBACK_A_KEY(cp)}|p3`,
      ]) {
        const rec = proto.getGlyph(k);
        if (rec) byKey.set(k, rec);
      }
    }
    for (const k of EXPLICIT_KEYS) {
      const rec = proto.getGlyph(k);
      if (rec) byKey.set(k, rec);
    }
    for (const k of ['A', '😀', 'opb|65']) {
      const rec = proto.getGlyph(k);
      if (rec) byKey.set(k, rec);
    }
    const mockAtlas = {
      getGlyph(key) {
        log.push(typeof key === 'symbol' ? `sym:${key.description}` : key);
        if (key === 'explode') throw new Error('atlas boom');
        return byKey.get(key) || null;
      },
      keyForCodePoint(cp) {
        log.push(`kfcp:${String(cp)}`);
        return `cp:${cp}`;
      },
    };
    const ctx = buildRunContext(spec, mockAtlas);
    const quads = mod.emitGlyphQuads(ctx.options);
    return { quads, resolverLog: ctx.resolverLog, getGlyphLog: log, stats: null };
  }

  const atlas = mod.createGlyphAtlas({ maxWidth: 512, maxHeight: 512, padding: 1, maxPages: 16 });
  seedAtlas(atlas);
  const getGlyphOrig = atlas.getGlyph.bind(atlas);
  const getGlyphLog = [];
  atlas.getGlyph = (key) => {
    getGlyphLog.push(typeof key === 'symbol' ? `sym:${key.description}` : key);
    return getGlyphOrig(key);
  };
  const ctx = buildRunContext(spec, atlas);
  const quads = mod.emitGlyphQuads(ctx.options);

  if (spec.mutateFallbackRound && Array.isArray(ctx.fallbackFonts)) {
    const extraLog = [];
    ctx.options.lines = ctx.options.lines.slice(0, 1);
    const r1 = mod.emitGlyphQuads(ctx.options);
    extraLog.push({ quads: r1.map(quadSnapshot), rel: relationSnapshot(r1) });
    if (ctx.fallbackFonts.length > 0) {
      ctx.fallbackFonts[0] = { family: 'OptFallbackB', weight: 400, style: 'normal', sizePx: 20, cacheKey: 'ofb-cache' };
      ctx.tags.set(ctx.fallbackFonts[0], 'fb-mutated-0');
    }
    const r2 = mod.emitGlyphQuads(ctx.options);
    extraLog.push({ quads: r2.map(quadSnapshot), rel: relationSnapshot(r2) });
    ctx.fallbackFonts.push('OptFallbackA');
    const r3 = mod.emitGlyphQuads(ctx.options);
    extraLog.push({ quads: r3.map(quadSnapshot), rel: relationSnapshot(r3) });
    if (ctx.fallbackFonts[0] && typeof ctx.fallbackFonts[0] === 'object') {
      ctx.fallbackFonts[0].sizePx = 22;
    }
    const r4 = mod.emitGlyphQuads(ctx.options);
    extraLog.push({ quads: r4.map(quadSnapshot), rel: relationSnapshot(r4) });
    return {
      quads,
      extraRounds: extraLog,
      resolverLog: ctx.resolverLog,
      getGlyphLog,
      stats: atlas._glyphKeyCacheStats(),
    };
  }

  return {
    quads,
    resolverLog: ctx.resolverLog,
    getGlyphLog,
    stats: atlas._glyphKeyCacheStats(),
  };
}

test('M1038 baseline sanity: default/fill colors are per-quad arrays while non-array colors and null clips share references', async () => {
  const base = await baselinePromise;
  for (const mod of [base, { createGlyphAtlas, emitGlyphQuads }]) {
    const atlas = mod.createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
    atlas.addGlyph({ key: 'F|400|normal|16|97', codePoint: 97, width: 8, height: 9, bearingX: 1, baselineY: 8, advancePx: 8 });
    const lines = [{ baselineY: 10, glyphs: [{ codePoint: 97, x: 0 }, { codePoint: 97, x: 12 }] }];
    const font = { family: 'F', weight: 400, style: 'normal', sizePx: 16 };

    const arr = mod.emitGlyphQuads({ lines, atlas, font, color: [1, 0, 0, 1] });
    assert.equal(arr.length, 2);
    assert.notEqual(arr[0].color, arr[1].color);
    assert.equal(Object.isFrozen(arr[0].color), false);
    arr[0].color[0] = 0.123;
    assert.equal(arr[1].color[0], 1);

    const typed = mod.emitGlyphQuads({ lines, atlas, font, color: new Float32Array([0, 1, 0, 1]) });
    assert.ok(Array.isArray(typed[0].color));
    assert.notEqual(typed[0].color, typed[1].color);

    const sharedObj = { r: 1, g: 1, b: 1, a: 1 };
    const obj = mod.emitGlyphQuads({ lines, atlas, font, color: sharedObj });
    assert.equal(obj[0].color, sharedObj);
    assert.equal(obj[0].color, obj[1].color);

    const defaulted = mod.emitGlyphQuads({ lines, atlas, font });
    assert.notEqual(defaulted[0].color, defaulted[1].color);
    assert.deepStrictEqual(defaulted[0].color, [1, 1, 1, 1]);

    const clipped = mod.emitGlyphQuads({ lines, atlas, font, clipRect: [0, 0, 50, 50] });
    assert.notEqual(clipped[0].clipRect, clipped[1].clipRect);
    const unclipped = mod.emitGlyphQuads({ lines, atlas, font, clipRect: null });
    assert.equal(unclipped[0].clipRect, unclipped[1].clipRect);
    assert.equal(unclipped[0].clipRect, null);
  }
});

test('M1038 differential: 240 randomized specs match fixed-sha baseline quads, reference sharing and call logs', async () => {
  const base = await baselinePromise;
  const current = { createGlyphAtlas, emitGlyphQuads };
  const rng = makeRng(0x10381038);
  let totalQuads = 0;
  for (let i = 0; i < 240; i += 1) {
    const spec = makeCaseSpec(rng, i);
    for (const mock of [false, true]) {
      const b = runRealAtlas(base, spec, mock);
      const c = runRealAtlas(current, spec, mock);
      assert.deepStrictEqual(c.extraRounds, b.extraRounds, `${spec.label} mock=${mock} extra rounds`);
      compareRuns(b, c, `${spec.label} mock=${mock}`);
      totalQuads += c.quads.length;
    }
  }
  assert.ok(totalQuads > 1000, `compared ${totalQuads} quads`);
});

test('M1038 differential: fallback chain lookup order and getGlyph call sequence on foreign mock atlas', async () => {
  const base = await baselinePromise;
  const current = { createGlyphAtlas, emitGlyphQuads };
  const rng = makeRng(0xfa11bacc);
  const chains = [
    [],
    ['OptFallbackA'],
    ['OptFallbackB', 'OptFallbackA'],
    [{ family: 'OptFallbackB', sizePx: 20, cacheKey: 'ofb-cache' }, 'OptFallbackA'],
    [PRIMARY, FALLBACK_A],
    [null, '', {}, '   ', 'OptFallbackA'],
    ['OptFallbackA', 'OptFallbackA'],
  ];
  let checked = 0;
  for (let round = 0; round < 48; round += 1) {
    const spec = makeCaseSpec(rng, 1000 + round);
    spec.fallbackFonts = chains[round % chains.length].map((fb) => cloneFont(fb));
    spec.font = round % 5 === 0 ? null : cloneFont(round % 3 === 0 ? PRIMARY : FALLBACK_A);
    spec.phases = round % 2 === 0 ? 4 : 1;
    spec.skipMissing = round % 3 !== 0;
    spec.advanceMissing = round % 4 === 0;
    spec.useKeyResolver = round % 6 === 0;
    const b = runRealAtlas(base, spec, true);
    const c = runRealAtlas(current, spec, true);
    compareRuns(b, c, `fallback-chain round ${round}`);
    checked += c.getGlyphLog.length;
  }
  assert.ok(checked > 500, `compared ${checked} getGlyph calls`);
});

test('M1038 differential: hostile getters, throwing keyResolver and non-array lines stay identical', async () => {
  const base = await baselinePromise;
  const current = { createGlyphAtlas, emitGlyphQuads };

  function runHostile(mod) {
    const atlas = mod.createGlyphAtlas({ maxWidth: 128, maxHeight: 128, padding: 1 });
    seedAtlas(atlas);
    const font = { family: 'OptPrimary', weight: 400, style: 'normal', sizePx: 16 };
    const throwing = (prop, baseObj) => {
      const o = { ...baseObj };
      Object.defineProperty(o, prop, { get() { throw new Error(`throw ${prop}`); } });
      return o;
    };
    const throwingGlyphGetter = {};
    Object.defineProperty(throwingGlyphGetter, 'glyphs', { get() { throw new Error('glyphs'); } });
    const throwingLineIndex = [throwing('glyphs', { baselineY: 10 }), { baselineY: 20, glyphs: [{ codePoint: 65, x: 1 }] }];
    const hostileGlyphs = [
      null, undefined, 42, 'str', true,
      throwing('hidden', { codePoint: 65, x: 1 }),
      { codePoint: 65, hidden: true, x: 2 },
      throwing('collapsed', { codePoint: 65, x: 3 }),
      { codePoint: 65, collapsed: true, x: 4 },
      throwing('codePoint', { char: 'A', x: 5 }),
      { codePoint: Symbol('cp'), char: 'A', x: 6 },
      { codePoint: 65n, char: 'A', x: 7 },
      throwing('x', { codePoint: 65 }),
      throwing('penX', { codePoint: 65, x: 8 }),
      throwing('key', { codePoint: 65, x: 9 }),
      throwing('textStroke', { codePoint: 65, x: 10 }),
      { key: 'explicit-a', codePoint: 0x10ffff, x: 11 },
      { key: 0, x: 12 },
      { codePoint: 10, x: 13 },
      { codePoint: 13, x: 14 },
      { char: '😀', x: 15 },
      { char: 'ab', x: 16 },
      { codePoint: 65, char: 'B', x: 17 },
      { codePoint: 0x1f600, char: '😀', x: 18 },
      { codePoint: 65, x: 19, blockRelative: false },
    ];
    const throwingLinesLength = new Proxy({ length: 1 }, { get(t, k) { if (k === 'length') throw new Error('len'); return t[k]; } });
    const throwingFont = {};
    Object.defineProperty(throwingFont, 'family', { get() { throw new Error('fam'); } });

    const inputs = [
      { lines: hostileGlyphs.length ? [{ baselineY: 15, x: 3, glyphs: hostileGlyphs }] : [], atlas, font, skipMissing: false, color: [1, 0, 0, 1], clipRect: [0, 0, 10, 10] },
      { lines: throwingLineIndex, atlas, font, skipMissing: false },
      { lines: [throwingLinesLength], atlas, font },
      { lines: null, atlas, font },
      { lines: 'nope', atlas, font },
      { lines: [{ baselineY: 15, glyphs: [{ codePoint: 65, x: 0 }] }], atlas, font: throwingFont },
      { lines: [{ baselineY: 15, glyphs: [{ codePoint: 65, x: 0 }, { codePoint: 66, x: 5 }] }], atlas, font, keyResolver() { throw new Error('kr'); } },
      { lines: [{ baselineY: 15, glyphs: [{ codePoint: 65, x: 0 }] }], atlas, font, originX: Symbol('ox'), originY: Symbol('oy') },
      { lines: [{ baselineY: 15, glyphs: [{ codePoint: 65, x: 0 }] }], atlas, font, phases: 4, penX: 'x' },
    ];
    return inputs.map((opts) => {
      const quads = mod.emitGlyphQuads(opts);
      return { quads: quads.map(quadSnapshot), rel: relationSnapshot(quads) };
    });
  }

  assert.deepStrictEqual(runHostile(current), runHostile(base));
});
