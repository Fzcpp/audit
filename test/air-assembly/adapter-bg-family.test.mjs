// M702: 主 FAF1 family 在未显式 --font-family 时从 TTF/TTC name 表自动派生；
// 适配宿主页 solid body 背景色从站点 CSS 保守提取（无合法纯色时回退 #05080f）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildGameAdapter,
  deriveHostBodyBackgroundColor,
  deriveTtfFamilyName,
  main,
  renderGameIndexHtml,
} from '../../tools/browser-adapter/build-game-adapter.mjs';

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

// Pure-byte minimal TTF fixture with a name table. `names` entries:
// { platformId, encodingId, languageId, nameId, value }.
// `ttc: true` wraps the face in a one-font TTC collection (first face offset 16).
function makeTtf({ codePoints, advanceForCodePoint, names = [], ttc = false }) {
  const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
  const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
  const pushU32 = (arr, v) => {
    arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  };
  const bytesOf = (fn) => { const out = []; fn(out); return Uint8Array.from(out); };
  const cps = codePoints.slice().sort((a, b) => a - b);
  const segments = [];
  for (const cp of cps) {
    const last = segments[segments.length - 1];
    if (last && cp === last.end + 1) last.end = cp;
    else segments.push({ start: cp, end: cp });
  }
  const glyphCount = cps.length + 1;
  const unitsPerEm = 1000;
  const segCount = segments.length + 1;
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
  const name = bytesOf((b) => {
    pushU16(b, 0);
    pushU16(b, names.length);
    pushU16(b, 6 + names.length * 12);
    const strings = [];
    let stringOffset = 0;
    for (const entry of names) {
      pushU16(b, entry.platformId);
      pushU16(b, entry.encodingId ?? 0);
      pushU16(b, entry.languageId ?? 0);
      pushU16(b, entry.nameId);
      const utf16 = entry.platformId === 3 || entry.platformId === 0;
      const encoded = [];
      if (utf16) {
        for (const ch of entry.value) encoded.push((ch.charCodeAt(0) >>> 8) & 0xff, ch.charCodeAt(0) & 0xff);
      } else {
        for (const ch of entry.value) encoded.push(ch.charCodeAt(0) & 0xff);
      }
      pushU16(b, encoded.length);
      pushU16(b, stringOffset);
      strings.push(...encoded);
      stringOffset += encoded.length;
    }
    for (const byte of strings) b.push(byte);
  });
  const tables = [
    ['cmap', cmap],
    ['glyf', new Uint8Array(0)],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['name', name],
  ].sort((a, c) => (a[0] < c[0] ? -1 : a[0] > c[0] ? 1 : 0));
  const numTables = tables.length;
  let entrySelector = 0;
  while ((1 << (entrySelector + 1)) <= numTables) entrySelector += 1;
  const searchRange = (1 << entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;
  const headerSize = 12 + numTables * 16;
  const bodySize = tables.reduce((sum, [, data]) => sum + ((data.length + 3) & ~3), 0);
  const base = ttc ? 16 : 0;
  const out = new Uint8Array(base + headerSize + bodySize);
  const dv = new DataView(out.buffer);
  if (ttc) {
    out.set([0x74, 0x74, 0x63, 0x66], 0);
    dv.setUint32(4, 0x00010000);
    dv.setUint32(8, 1);
    dv.setUint32(12, 16);
  }
  dv.setUint32(base, 0x00010000);
  dv.setUint16(base + 4, numTables);
  dv.setUint16(base + 6, searchRange);
  dv.setUint16(base + 8, entrySelector);
  dv.setUint16(base + 10, rangeShift);
  let offset = base + headerSize;
  for (let i = 0; i < numTables; i += 1) {
    const [tag, data] = tables[i];
    const rec = base + 12 + i * 16;
    for (let k = 0; k < 4; k += 1) out[rec + k] = tag.charCodeAt(k);
    dv.setUint32(rec + 4, 0);
    dv.setUint32(rec + 8, offset);
    dv.setUint32(rec + 12, data.length);
    out.set(data, offset);
    offset += (data.length + 3) & ~3;
  }
  return out;
}

function makePrintableTtf(options = {}) {
  return makeTtf({
    codePoints: ASCII_PRINTABLE,
    advanceForCodePoint: (cp) => (cp === 0x20 ? 250 : 704),
    ...options,
  });
}

function runMainCaptured(argv) {
  const chunks = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    const code = main(argv);
    return { code, stdout: chunks.join('') };
  } finally {
    process.stdout.write = originalWrite;
  }
}

function makeGameFixture(t, { id, html, fontBytes }) {
  const tmp = makeTempDir(t, 'air-bg-family-');
  const gamesRoot = path.join(tmp, 'games');
  const outRoot = path.join(tmp, 'out');
  const gameDir = path.join(gamesRoot, id);
  writeText(path.join(gameDir, 'lowpoly.json'), `${JSON.stringify({ id, title: 'M702 Fixture', entry: 'index.html' })}\n`);
  writeText(path.join(gameDir, 'site', 'index.html'), html);
  const fontPath = path.join(tmp, 'primary.ttf');
  fs.writeFileSync(fontPath, fontBytes);
  return { tmp, gamesRoot, outRoot, id, fontPath };
}

test('M702 (a): deriveTtfFamilyName reads family from name table (Windows UTF-16BE, nameID 16/1, TTC first face, failures -> null)', (t) => {
  const tmp = makeTempDir(t, 'air-ttf-family-');
  const brandPath = path.join(tmp, 'brand.ttf');
  fs.writeFileSync(brandPath, makePrintableTtf({
    names: [
      { platformId: 1, encodingId: 0, languageId: 0, nameId: 1, value: 'Mac Fallback Name' },
      { platformId: 3, encodingId: 1, languageId: 0x409, nameId: 1, value: 'Test Brand Sans' },
    ],
  }));
  assert.equal(deriveTtfFamilyName(brandPath), 'Test Brand Sans', 'Windows platform 3 record beats Mac record');

  const typoPath = path.join(tmp, 'typo.ttf');
  fs.writeFileSync(typoPath, makePrintableTtf({
    names: [
      { platformId: 3, encodingId: 1, languageId: 0x409, nameId: 1, value: 'Legacy Family' },
      { platformId: 3, encodingId: 1, languageId: 0x409, nameId: 16, value: 'Typographic Family' },
    ],
  }));
  assert.equal(deriveTtfFamilyName(typoPath), 'Typographic Family', 'nameID 16 wins over nameID 1');

  const macOnlyPath = path.join(tmp, 'mac.ttf');
  fs.writeFileSync(macOnlyPath, makePrintableTtf({
    names: [{ platformId: 1, encodingId: 0, languageId: 0, nameId: 1, value: 'Mac Only Family' }],
  }));
  assert.equal(deriveTtfFamilyName(macOnlyPath), 'Mac Only Family', 'Mac platform 1 latin1 fallback');

  const ttcPath = path.join(tmp, 'collection.ttc');
  fs.writeFileSync(ttcPath, makePrintableTtf({
    ttc: true,
    names: [{ platformId: 3, encodingId: 1, languageId: 0x409, nameId: 1, value: 'TTC First Face Sans' }],
  }));
  assert.equal(deriveTtfFamilyName(ttcPath), 'TTC First Face Sans', 'TTC resolves first face name table');

  const noNamePath = path.join(tmp, 'no-name.ttf');
  const noNameBytes = makePrintableTtf();
  // Strip the name table tag so the table directory has no name record.
  for (let i = 0; i + 4 <= noNameBytes.length; i += 1) {
    if (String.fromCharCode(...noNameBytes.subarray(i, i + 4)) === 'name') {
      noNameBytes.set([0x78, 0x78, 0x78, 0x78], i);
      break;
    }
  }
  fs.writeFileSync(noNamePath, noNameBytes);
  assert.equal(deriveTtfFamilyName(noNamePath), null, 'missing name table returns null');

  const garbagePath = path.join(tmp, 'garbage.ttf');
  fs.writeFileSync(garbagePath, Buffer.from('not a font at all'));
  assert.equal(deriveTtfFamilyName(garbagePath), null, 'invalid font returns null');
  assert.equal(deriveTtfFamilyName(path.join(tmp, 'missing.ttf')), null, 'missing file returns null');
  assert.equal(deriveTtfFamilyName(''), null);
  assert.equal(deriveTtfFamilyName(undefined), null);
});

test('M702 (b): deriveHostBodyBackgroundColor extracts solid html/body backgrounds with later-rule precedence and conservative fallbacks', () => {
  assert.equal(deriveHostBodyBackgroundColor('body { background: #101820; }'), '#101820');
  assert.equal(deriveHostBodyBackgroundColor('html, body { background-color: #abcdef; }'), '#abcdef');
  assert.equal(deriveHostBodyBackgroundColor('html{background:#111111} body{background:#222222}'), '#222222');
  assert.equal(deriveHostBodyBackgroundColor('body{background:rgb(10, 20, 30)}'), 'rgb(10, 20, 30)');
  assert.equal(deriveHostBodyBackgroundColor('body{background:rgba(10,20,30,0.5)}'), 'rgba(10,20,30,0.5)');
  assert.equal(
    deriveHostBodyBackgroundColor('html,body{margin:0}body{background:#05080f}body{background:#123456}'),
    '#123456',
    'later declaration wins',
  );
  assert.equal(
    deriveHostBodyBackgroundColor('body{background:#05080f} body{background:linear-gradient(#000,#fff)}'),
    '#05080f',
    'gradient value is skipped, earlier solid color kept',
  );
  assert.equal(deriveHostBodyBackgroundColor('body{background:linear-gradient(#000,#fff)}'), '#05080f');
  assert.equal(deriveHostBodyBackgroundColor('body{background:url(bg.png) #123456}'), '#05080f', 'url() complex value skipped');
  assert.equal(deriveHostBodyBackgroundColor('body{background:var(--bg)}'), '#05080f', 'var() skipped');
  assert.equal(deriveHostBodyBackgroundColor('.panel{background:#123456}'), '#05080f', 'non html/body selector ignored');
  assert.equal(deriveHostBodyBackgroundColor('html body{background:#123456}'), '#05080f', 'descendant selector is not an exact html/body selector');
  assert.equal(deriveHostBodyBackgroundColor('body{background:#123456} .card{background:#fff}'), '#123456');
  assert.equal(deriveHostBodyBackgroundColor(''), '#05080f');
  assert.equal(deriveHostBodyBackgroundColor(undefined), '#05080f');
  assert.equal(deriveHostBodyBackgroundColor('/* body{background:#123456} */ body{background:#654321}'), '#654321');
});

test('M702 (c): renderGameIndexHtml injects derived background color while keeping the rest of the host style verbatim', () => {
  const scene = { gameId: 'g', title: 'T' };
  const baseHtml = renderGameIndexHtml({ title: 'T', scene });
  assert.ok(
    baseHtml.includes('<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#05080f}canvas#air-canvas{display:block;width:100vw !important;height:100vh !important}</style>'),
    'default host style unchanged with #05080f fallback',
  );
  const customHtml = renderGameIndexHtml({ title: 'T', scene, backgroundColor: '#102030' });
  assert.ok(
    customHtml.includes('<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#102030}canvas#air-canvas{display:block;width:100vw !important;height:100vh !important}</style>'),
  );
  assert.equal(customHtml.replace('background:#102030}', 'background:#05080f}'), baseHtml, 'only background color differs');
  const invalidHtml = renderGameIndexHtml({ title: 'T', scene, backgroundColor: 'linear-gradient(#000,#fff)' });
  assert.equal(invalidHtml, baseHtml, 'non-pure background falls back to #05080f');
});

test('M702 (d): buildGameAdapter derives host background from site CSS and CLI derives primary FAF1 family from TTF name table', (t) => {
  const fontBytes = makePrintableTtf({
    names: [{ platformId: 3, encodingId: 1, languageId: 0x409, nameId: 1, value: 'Test Brand Sans' }],
  });
  const htmlWithBg = '<!doctype html><html><head><style>html,body{margin:0;background:#102030} .box{width:24px;height:12px;color:#ffffff}</style></head><body><div class="box">A V 1 2 3</div></body></html>\n';
  const fx = makeGameFixture(t, { id: 'm702-bg-game', html: htmlWithBg, fontBytes });

  const built = buildGameAdapter({
    gameId: fx.id,
    gamesRoot: fx.gamesRoot,
    engineRoot: AUDIT_ROOT,
    outRoot: fx.outRoot,
    fontPath: fx.fontPath,
    fontAssetFamily: 'Explicit Family',
  });
  assert.equal(built.ok, true);
  const indexHtml = fs.readFileSync(path.join(fx.outRoot, fx.id, 'index.html'), 'utf8');
  assert.ok(indexHtml.includes('overflow:hidden;background:#102030}canvas#air-canvas'), 'host page background derives from site body rule');
  assert.ok(indexHtml.includes('margin:0;padding:0;width:100%;height:100%;overflow:hidden'), 'host style structure preserved');

  const plainFx = makeGameFixture(t, {
    id: 'm702-plain-game',
    html: '<!doctype html><html><head><style>.box{width:24px;height:12px;color:#ffffff}</style></head><body><div class="box">A V 1 2 3</div></body></html>\n',
    fontBytes,
  });
  buildGameAdapter({
    gameId: plainFx.id,
    gamesRoot: plainFx.gamesRoot,
    engineRoot: AUDIT_ROOT,
    outRoot: plainFx.outRoot,
    fontPath: plainFx.fontPath,
    fontAssetFamily: 'Explicit Family',
  });
  const plainHtml = fs.readFileSync(path.join(plainFx.outRoot, plainFx.id, 'index.html'), 'utf8');
  assert.ok(plainHtml.includes('overflow:hidden;background:#05080f}canvas#air-canvas'), 'no solid site background falls back to #05080f');

  const cliFx = makeGameFixture(t, { id: 'm702-cli-game', html: htmlWithBg, fontBytes });
  const derived = runMainCaptured([
    '--game', cliFx.id,
    '--games-root', cliFx.gamesRoot,
    '--engine-root', AUDIT_ROOT,
    '--out-root', cliFx.outRoot,
    '--font', cliFx.fontPath,
  ]);
  assert.equal(derived.code, 0, derived.stdout);
  const derivedScene = JSON.parse(fs.readFileSync(path.join(cliFx.outRoot, cliFx.id, 'scene.json'), 'utf8'));
  assert.equal(derivedScene.prebake.fontAsset.family, 'Test Brand Sans', '--font-family omitted derives family from TTF name table');

  const explicitOutRoot = path.join(cliFx.tmp, 'out-explicit');
  const explicit = runMainCaptured([
    '--game', cliFx.id,
    '--games-root', cliFx.gamesRoot,
    '--engine-root', AUDIT_ROOT,
    '--out-root', explicitOutRoot,
    '--font', cliFx.fontPath,
    '--font-family', 'Explicit Family',
  ]);
  assert.equal(explicit.code, 0, explicit.stdout);
  const explicitScene = JSON.parse(fs.readFileSync(path.join(explicitOutRoot, cliFx.id, 'scene.json'), 'utf8'));
  assert.equal(explicitScene.prebake.fontAsset.family, 'Explicit Family', 'explicit --font-family still wins');
});

test('M702 (e): deriveTtfFamilyName resolves a real system TTC when available', (t) => {
  const systemTtc = 'C:/Windows/Fonts/msyh.ttc';
  if (!fs.existsSync(systemTtc)) {
    t.skip('C:/Windows/Fonts/msyh.ttc not present on this host');
    return;
  }
  const family = deriveTtfFamilyName(systemTtc);
  assert.equal(typeof family, 'string');
  assert.ok(family.length > 0, `expected a non-empty family name for ${systemTtc}, got ${JSON.stringify(family)}`);
});
