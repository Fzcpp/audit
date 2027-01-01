// M576: default game adapter font stack auto-discovers a system monospace face so CSS
// monospace font-family rules (e.g. kbd with var(--font-mono)) resolve to monospace
// FontAsset advances while CJK glyphs still fall back to the primary CJK font.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MONO_FALLBACK_CANDIDATES,
  buildGameAdapter,
  discoverDefaultMonospaceFont,
  parseArgs,
  resolveDefaultMonospaceFallback,
} from '../../tools/browser-adapter/build-game-adapter.mjs';
import { decodeFontAsset } from '../../tools/font-asset-bake/font-asset-format.mjs';
import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const ASCII_PRINTABLE = Array.from({ length: 0x7f - 0x20 }, (_, i) => 0x20 + i);

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeText(fileAbs, text) {
  fs.mkdirSync(path.dirname(fileAbs), { recursive: true });
  fs.writeFileSync(fileAbs, String(text).replace(/\r\n?/g, '\n'), 'utf8');
}

// Minimal valid TTF fixture (pure byte construction; no font binary is committed).
// cmap format 4 maps the given code points; hmtx carries per-code-point advance widths so
// the baked FAF1 distinguishes proportional CJK advances from monospace advances.
function makeTtf({ codePoints, advanceForCodePoint }) {
  const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
  const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
  const pushU32 = (arr, v) => {
    arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  };
  const bytesOf = (fn) => { const out = []; fn(out); return Uint8Array.from(out); };
  const cps = codePoints.slice().sort((a, b) => a - b);
  if (cps.length === 0) throw new Error('makeTtf: codePoints must be non-empty');
  const segments = [];
  for (const cp of cps) {
    const last = segments[segments.length - 1];
    if (last && cp === last.end + 1) last.end = cp;
    else segments.push({ start: cp, end: cp });
  }
  const glyphCount = cps.length + 1;
  const unitsPerEm = 1000;
  const segCount = segments.length + 1;
  // .notdef advance 600 differs from every fixture glyph advance (250/586/704/1000) so the
  // FontAsset coverage probe never mistakes a real glyph for .notdef.
  const advances = [600, ...cps.map((cp) => advanceForCodePoint(cp))];
  const maxAdvance = Math.max(...advances);
  const cmap = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 2);
    pushU16(b, 0); pushU16(b, 3); pushU32(b, 20);
    pushU16(b, 3); pushU16(b, 1); pushU32(b, 20);
    let entrySelector = 0;
    while ((1 << (entrySelector + 1)) <= segCount) entrySelector += 1;
    const searchRange = (1 << entrySelector) * 2;
    const rangeShift = segCount * 2 - searchRange;
    const subLen = 16 + segCount * 8;
    pushU16(b, 4); pushU16(b, subLen); pushU16(b, 0);
    pushU16(b, segCount * 2); pushU16(b, searchRange); pushU16(b, entrySelector); pushU16(b, rangeShift);
    for (const s of segments) pushU16(b, s.end);
    pushU16(b, 0xffff);
    pushU16(b, 0);
    for (const s of segments) pushU16(b, s.start);
    pushU16(b, 0xffff);
    let nextGlyph = 1;
    for (const s of segments) {
      pushI16(b, nextGlyph - s.start);
      nextGlyph += s.end - s.start + 1;
    }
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
    pushU16(b, maxAdvance); pushI16(b, 0); pushI16(b, 0); pushI16(b, maxAdvance);
    pushI16(b, 1); pushI16(b, 0); pushI16(b, 0);
    for (let i = 0; i < 4; i += 1) pushI16(b, 0);
    pushI16(b, 0); pushU16(b, glyphCount);
  });
  const maxp = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU16(b, glyphCount);
    for (let i = 0; i < 13; i += 1) pushU16(b, 0);
  });
  const hmtx = bytesOf((b) => {
    for (let i = 0; i < glyphCount; i += 1) { pushU16(b, advances[i]); pushI16(b, 0); }
  });
  const loca = bytesOf((b) => {
    for (let i = 0; i <= glyphCount; i += 1) pushU16(b, 0);
  });
  const tables = [
    ['cmap', cmap],
    ['glyf', new Uint8Array(0)],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
  ].sort((a, c) => (a[0] < c[0] ? -1 : a[0] > c[0] ? 1 : 0));
  const numTables = tables.length;
  let entrySelector = 0;
  while ((1 << (entrySelector + 1)) <= numTables) entrySelector += 1;
  const searchRange = (1 << entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;
  const headerSize = 12 + numTables * 16;
  const out = new Uint8Array(headerSize + tables.reduce((sum, [, data]) => sum + ((data.length + 3) & ~3), 0));
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000);
  dv.setUint16(4, numTables);
  dv.setUint16(6, searchRange);
  dv.setUint16(8, entrySelector);
  dv.setUint16(10, rangeShift);
  let offset = headerSize;
  for (let i = 0; i < numTables; i += 1) {
    const [tag, data] = tables[i];
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k += 1) out[rec + k] = tag.charCodeAt(k);
    dv.setUint32(rec + 4, 0);
    dv.setUint32(rec + 8, offset);
    dv.setUint32(rec + 12, data.length);
    out.set(data, offset);
    offset += (data.length + 3) & ~3;
  }
  return out;
}

test('M576 (a): platform monospace candidates resolve in order (Windows Cascadia/Consolas, Linux DejaVu/Liberation)', () => {
  assert.deepEqual(
    DEFAULT_MONO_FALLBACK_CANDIDATES.filter((c) => c.platform === 'win32').map((c) => [c.path, c.family]),
    [
      ['C:/Windows/Fonts/CascadiaCode.ttf', 'Cascadia Code'],
      ['C:/Windows/Fonts/consola.ttf', 'Consolas'],
    ],
  );
  assert.deepEqual(
    DEFAULT_MONO_FALLBACK_CANDIDATES.filter((c) => c.platform === 'linux').map((c) => [c.path, c.family]),
    [
      ['/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf', 'DejaVu Sans Mono'],
      ['/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf', 'Liberation Mono'],
    ],
  );
  const win = discoverDefaultMonospaceFont({
    platform: 'win32',
    env: {},
    existsSync: (p) => p === 'C:/Windows/Fonts/CascadiaCode.ttf' || p === 'C:/Windows/Fonts/consola.ttf',
  });
  assert.deepEqual(win, { path: 'C:/Windows/Fonts/CascadiaCode.ttf', family: 'Cascadia Code', source: 'win32' });
  const winConsolas = discoverDefaultMonospaceFont({
    platform: 'win32',
    env: {},
    existsSync: (p) => p === 'C:/Windows/Fonts/consola.ttf',
  });
  assert.equal(winConsolas.family, 'Consolas');
  const linux = discoverDefaultMonospaceFont({
    platform: 'linux',
    env: {},
    existsSync: (p) => p === '/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf',
  });
  assert.deepEqual(linux, {
    path: '/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf',
    family: 'Liberation Mono',
    source: 'linux',
  });
  assert.equal(discoverDefaultMonospaceFont({ platform: 'win32', env: {}, existsSync: () => false }), null);
});

test('M576 (b): --no-mono-fallback disables default monospace discovery and rejects inline values', () => {
  const def = parseArgs(['--game', 'g', '--games-root', '/g', '--out-root', '/o']);
  assert.equal(def.noMonoFallback, false);
  const off = parseArgs(['--game', 'g', '--games-root', '/g', '--out-root', '/o', '--no-mono-fallback']);
  assert.equal(off.noMonoFallback, true);
  assert.throws(
    () => parseArgs(['--game', 'g', '--games-root', '/g', '--out-root', '/o', '--no-mono-fallback=1']),
    /--no-mono-fallback 不接受取值/,
  );
});

test('M576 (c): default monospace supplement is skipped for explicit mono fallbacks, disabled builds, or non-monospace sites', (t) => {
  const root = makeTempDir(t, 'air-mono-default-gate-');
  const monoSite = path.join(root, 'mono-site');
  const plainSite = path.join(root, 'plain-site');
  writeText(
    path.join(monoSite, 'index.html'),
    '<!doctype html><html><head><style>:root { --font-mono: "Cascadia Code", SFMono-Regular, Consolas, monospace; } kbd { font-family: var(--font-mono); }</style></head><body><kbd>A\u2190</kbd></body></html>\n',
  );
  writeText(
    path.join(plainSite, 'index.html'),
    '<!doctype html><html><head><style>.box { width: 24px; color: #ffffff; }</style></head><body><div class="box">A V 1 2 3</div></body></html>\n',
  );
  const env = { AIR_MONO_FONT_PATH: '/synthetic/mono.ttf', AIR_MONO_FONT_FAMILY: 'Cascadia Code' };
  const existsSync = () => true;
  const base = { env, platform: 'win32', existsSync };
  assert.deepEqual(
    resolveDefaultMonospaceFallback({ ...base, siteDir: monoSite }),
    { path: '/synthetic/mono.ttf', family: 'Cascadia Code' },
  );
  assert.equal(resolveDefaultMonospaceFallback({ ...base, siteDir: plainSite }), null);
  assert.equal(resolveDefaultMonospaceFallback({ ...base, siteDir: monoSite, noMonoFallback: true }), null);
  assert.equal(resolveDefaultMonospaceFallback({
    ...base,
    siteDir: monoSite,
    fontFallbackPaths: ['/tmp/fb1.ttf'],
    fontFallbackFamilies: ['Cascadia Code'],
  }), null);
  assert.equal(resolveDefaultMonospaceFallback({
    ...base,
    siteDir: monoSite,
    fontFallbackPaths: ['/tmp/consola.ttf'],
    fontFallbackFamilies: [null],
  }), null);
  assert.deepEqual(resolveDefaultMonospaceFallback({
    ...base,
    siteDir: monoSite,
    fontFallbackPaths: ['/tmp/msyh.ttc'],
    fontFallbackFamilies: [null],
  }), { path: '/synthetic/mono.ttf', family: 'Cascadia Code' });
});

test('M576 (d): build-game-adapter bakes auto-discovered monospace fallback and M550 family matching uses its advances', (t) => {
  const tmp = makeTempDir(t, 'air-mono-default-build-');
  const gamesRoot = path.join(tmp, 'games');
  const outRoot = path.join(tmp, 'out');
  const id = 'mono-default-game';
  const gameDir = path.join(gamesRoot, id);
  writeText(path.join(gameDir, 'lowpoly.json'), `${JSON.stringify({ id, title: 'Mono Default Game', entry: 'index.html' })}\n`);
  writeText(
    path.join(gameDir, 'site', 'index.html'),
    '<!doctype html><html><head><style>:root { --font-mono: "Cascadia Code", SFMono-Regular, Consolas, monospace; } .box { width: 24px; height: 12px; color: #ffffff; } kbd { font-family: var(--font-mono); }</style></head><body><div class="box"><kbd>A\u2190\u2192</kbd> \u7a7a</div></body></html>\n',
  );
  const primaryPath = path.join(tmp, 'primary-cjk.ttf');
  const monoPath = path.join(tmp, 'mono-cascadia.ttf');
  fs.writeFileSync(primaryPath, makeTtf({
    codePoints: [...ASCII_PRINTABLE, 0x2190, 0x2192, 0x7a7a],
    advanceForCodePoint: (cp) => (cp === 0x20 ? 250 : (cp >= 0x4e00 || cp === 0x2190 || cp === 0x2192 ? 1000 : 704)),
  }));
  fs.writeFileSync(monoPath, makeTtf({
    codePoints: [...ASCII_PRINTABLE, 0x2190, 0x2192],
    advanceForCodePoint: (cp) => (cp === 0x20 ? 250 : 586),
  }));

  const previousPath = process.env.AIR_MONO_FONT_PATH;
  const previousFamily = process.env.AIR_MONO_FONT_FAMILY;
  process.env.AIR_MONO_FONT_PATH = monoPath;
  process.env.AIR_MONO_FONT_FAMILY = 'Cascadia Code';
  let built;
  try {
    built = buildGameAdapter({
      gameId: id,
      gamesRoot,
      engineRoot: AUDIT_ROOT,
      outRoot,
      fontPath: primaryPath,
      fontAssetFamily: 'Test CJK',
    });
  } finally {
    if (previousPath === undefined) delete process.env.AIR_MONO_FONT_PATH;
    else process.env.AIR_MONO_FONT_PATH = previousPath;
    if (previousFamily === undefined) delete process.env.AIR_MONO_FONT_FAMILY;
    else process.env.AIR_MONO_FONT_FAMILY = previousFamily;
  }
  assert.equal(built.ok, true);
  const gameOut = path.join(outRoot, id);
  const manifest = built.scene.prebake.fallbackFontAssets;
  assert.equal(Array.isArray(manifest), true);
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].file, 'font-fallback-1.faf1');
  assert.equal(manifest[0].family, 'Cascadia Code');
  assert.equal(manifest[0].monospace, true);
  assert.equal(fs.existsSync(path.join(gameOut, manifest[0].file)), true);

  const primaryBytes = new Uint8Array(fs.readFileSync(path.join(gameOut, 'font.faf1')));
  const fallbackBytes = new Uint8Array(fs.readFileSync(path.join(gameOut, manifest[0].file)));
  const primaryDecoded = decodeFontAsset(primaryBytes);
  const fallbackDecoded = decodeFontAsset(fallbackBytes);
  assert.equal(primaryDecoded.codePoints.includes(0x7a7a), true, 'primary CJK FAF1 must carry U+7A7A');
  assert.equal(fallbackDecoded.codePoints.includes(0x2190), true, 'monospace FAF1 must carry U+2190');
  assert.equal(fallbackDecoded.codePoints.includes(0x7a7a), false, 'monospace FAF1 must not fake CJK coverage');

  const engine = createAssemblyFontEngine({
    fontAsset: { family: 'Test CJK', asset: primaryBytes },
    fontAssets: [{
      family: manifest[0].family,
      monospace: manifest[0].monospace === true,
      asset: fallbackBytes,
    }],
  });
  try {
    const style = { family: '"Cascadia Code", SFMono-Regular, Consolas, monospace', sizePx: 10 };
    const laid = engine.layoutText({ text: 'A\u2190\u2192\u7a7a', font: style, whiteSpace: 'nowrap' });
    const glyphs = laid.lines[0].glyphs.map((glyph) => ({
      codePoint: glyph.codePoint,
      advancePx: Number(glyph.advancePx.toFixed(2)),
      fontId: glyph.fontId,
    }));
    assert.deepEqual(glyphs, [
      { codePoint: 0x41, advancePx: 5.86, fontId: 'Cascadia Code|400|normal|0' },
      { codePoint: 0x2190, advancePx: 5.86, fontId: 'Cascadia Code|400|normal|0' },
      { codePoint: 0x2192, advancePx: 5.86, fontId: 'Cascadia Code|400|normal|0' },
      { codePoint: 0x7a7a, advancePx: 10, fontId: 'Test CJK|400|normal|0' },
    ]);
    assert.ok(Math.abs(laid.width - (5.86 * 3 + 10)) <= 0.02, `line width should be monospace arrows + full-width CJK, got ${laid.width}`);
    const arrowAdvance = engine.metricsProvider.getAdvanceForCodePoint(
      { familyList: ['Cascadia Code', 'SFMono-Regular', 'Consolas', 'monospace'], sizePx: 10 },
      0x2190,
    ).advance;
    assert.ok(Math.abs(arrowAdvance - 5.86) <= 0.01, `monospace ← advance should be ~5.86px, got ${arrowAdvance}`);
  } finally {
    engine.dispose();
  }

  const disabledOutRoot = path.join(tmp, 'out-disabled');
  const disabled = buildGameAdapter({
    gameId: id,
    gamesRoot,
    engineRoot: AUDIT_ROOT,
    outRoot: disabledOutRoot,
    fontPath: primaryPath,
    fontAssetFamily: 'Test CJK',
    noMonoFallback: true,
  });
  assert.equal('fallbackFontAssets' in disabled.scene.prebake, false, '--no-mono-fallback must not bake a monospace fallback');
  assert.equal(fs.existsSync(path.join(disabledOutRoot, id, 'font-fallback-1.faf1')), false);
});
