import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createResilientFontLoader,
  loadSystemFontFaces,
  normalizeSystemFontDescriptor,
  systemFontFaceDescriptors,
} from '../../tools/air-sample-runner/browser-boot.mjs';
import {
  SYSTEM_FONTS_SCHEMA,
  SYSTEM_FONT_DESCRIPTORS,
  resolveSystemFontsConfig,
} from '../../tools/air-sample-runner/serve-sample.mjs';

const BASE = 'http://127.0.0.1:9/game/brick-breaker/';
const FAMILY_WEIGHT_STYLE = /^(?<family>.+?) w(?<weight>\d+) (?<style>normal|italic)$/;

function descriptorKey(descriptor) {
  return `${descriptor.family} w${descriptor.weight} ${descriptor.style}`;
}

function hasDescriptor(family, weight, style = 'normal') {
  return SYSTEM_FONT_DESCRIPTORS.some(
    (d) => d.family === family && d.weight === weight && d.style === style,
  );
}

function fakeResponse(body, status = 200) {
  const bytes = body instanceof Uint8Array ? body : Uint8Array.from(Buffer.from(String(body), 'utf8'));
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(body instanceof Uint8Array ? Buffer.from(body).toString('utf8') : String(body)),
    arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
  };
}

test('serve-sample: SYSTEM_FONT_DESCRIPTORS covers the M937 game-stack weights and families', () => {
  // Fruit-ninja stacks: `900 <size>px "Bahnschrift", "Arial Black", "Microsoft YaHei",
  // sans-serif` and `700 12px "Cascadia Code", Consolas, monospace` must land on a real
  // declared face instead of falling back to a lone 400 face in the stack matcher.
  assert.equal(hasDescriptor('Bahnschrift', 400), true);
  assert.equal(hasDescriptor('Bahnschrift', 700), true);
  assert.equal(hasDescriptor('Bahnschrift', 900), true);
  assert.equal(hasDescriptor('Arial Black', 900), true);
  assert.equal(hasDescriptor('Cascadia Code', 400), true);
  assert.equal(hasDescriptor('Cascadia Code', 700), true);
  assert.equal(hasDescriptor('Cascadia Mono', 400), true);
  assert.equal(hasDescriptor('Arial', 400), true);
  assert.equal(hasDescriptor('Arial', 700), true);
  assert.equal(hasDescriptor('Segoe UI', 400, 'italic'), true);
  assert.equal(hasDescriptor('Segoe UI', 700, 'italic'), true);
  assert.equal(hasDescriptor('Segoe UI', 300), true, 'Segoe UI Light is weight 300');
  assert.equal(hasDescriptor('Microsoft YaHei Light', 300), true);
  assert.equal(hasDescriptor('Consolas', 700, 'italic'), true);

  // Variable fonts share one file across weights; the existing 400 entries and the
  // collection faceIndex routing must survive the broadening untouched.
  const bahnschrift = SYSTEM_FONT_DESCRIPTORS.filter((d) => d.family === 'Bahnschrift');
  assert.deepEqual(bahnschrift.map((d) => [d.file, d.weight]), [
    ['bahnschrift.ttf', 400],
    ['bahnschrift.ttf', 700],
    ['bahnschrift.ttf', 900],
  ]);
  const cascadia = SYSTEM_FONT_DESCRIPTORS.filter((d) => d.family === 'Cascadia Code');
  assert.deepEqual(cascadia.map((d) => [d.file, d.weight]), [
    ['CascadiaCode.ttf', 400],
    ['CascadiaCode.ttf', 700],
  ]);
  assert.deepEqual(
    SYSTEM_FONT_DESCRIPTORS.filter((d) => d.file === 'msyh.ttc').map((d) => [d.family, d.faceIndex]),
    [['Microsoft YaHei', 0], ['Microsoft YaHei UI', 1]],
  );
  assert.equal(
    SYSTEM_FONT_DESCRIPTORS.find((d) => d.family === 'Microsoft YaHei Light').file,
    'msyhl.ttc',
  );

  // File names stay inside the serving whitelist (the same class the /fonts route and
  // resolveSystemFontsConfig enforce) and no descriptor carries a weight outside 1-1000.
  const seen = new Set();
  for (const descriptor of SYSTEM_FONT_DESCRIPTORS) {
    assert.match(descriptor.file, /^[A-Za-z0-9._-]+$/, `whitelisted file name: ${descriptor.file}`);
    assert.notEqual(descriptor.file, '.');
    assert.notEqual(descriptor.file, '..');
    assert.ok(Number.isInteger(descriptor.weight) && descriptor.weight >= 1 && descriptor.weight <= 1000);
    assert.ok(['normal', 'italic', 'oblique'].includes(descriptor.style));
    assert.ok(Number.isInteger(descriptor.faceIndex) && descriptor.faceIndex >= 0);
    const key = FAMILY_WEIGHT_STYLE.exec(descriptorKey(descriptor))?.groups;
    assert.ok(key, `descriptor key parses: ${descriptorKey(descriptor)}`);
    const identity = `${descriptor.family}|${descriptor.weight}|${descriptor.style}|${descriptor.faceIndex}`;
    assert.equal(seen.has(identity), false, `no duplicate family+weight+style+faceIndex: ${identity}`);
    seen.add(identity);
  }
  assert.equal(Object.isFrozen(SYSTEM_FONT_DESCRIPTORS), true);
});

test('serve-sample: resolveSystemFontsConfig serves the broadened defaults and dedupes shared files', () => {
  const fontsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-sample-m999-fonts-'));
  try {
    const presentFiles = new Set([
      'msyh.ttc', 'msyhbd.ttc', 'msyhl.ttc', 'segoeui.ttf', 'segoeuib.ttf', 'segoeuii.ttf',
      'segoeuiz.ttf', 'segoeuil.ttf', 'segoeuisl.ttf', 'bahnschrift.ttf', 'ariblk.ttf',
      'arial.ttf', 'arialbd.ttf', 'ariali.ttf', 'consola.ttf', 'consolab.ttf', 'consolai.ttf',
      'consolaz.ttf', 'CascadiaCode.ttf', 'CascadiaMono.ttf', 'simhei.ttf',
      'seguisym.ttf', 'seguiemj.ttf',
    ]);
    for (const file of presentFiles) {
      fs.writeFileSync(path.join(fontsDir, file), Uint8Array.from([0x00, 0x01, 0x00, 0x00, 1, 2, 3]));
    }
    const config = resolveSystemFontsConfig({ systemFonts: true, fontsDir });
    assert.equal(config.enabled, true);
    assert.equal(config.manifest.schema, SYSTEM_FONTS_SCHEMA);
    assert.equal(config.manifest.fonts.length, SYSTEM_FONT_DESCRIPTORS.length);
    // Files are deduped by file name: 3 Bahnschrift weights share one bahnschrift.ttf
    // record, 2 Arial Black weights share one ariblk.ttf record, and so on.
    assert.equal(config.files.size, presentFiles.size);
    assert.equal(config.files.has('bahnschrift.ttf'), true);
    assert.equal(config.files.has('ariblk.ttf'), true);
    assert.equal(config.files.has('CascadiaCode.ttf'), true);
    assert.equal(config.files.has('msyhl.ttc'), true);

    const byKey = new Map(config.entries.map((entry) => [`${entry.family}|${entry.weight}|${entry.style}`, entry]));
    assert.equal(byKey.get('Bahnschrift|900|normal').url, '/fonts/bahnschrift.ttf');
    assert.equal(byKey.get('Bahnschrift|700|normal').url, '/fonts/bahnschrift.ttf');
    assert.equal(byKey.get('Arial Black|900|normal').url, '/fonts/ariblk.ttf');
    assert.equal(byKey.get('Arial|400|normal').url, '/fonts/arial.ttf');
    assert.equal(byKey.get('Arial|700|normal').url, '/fonts/arialbd.ttf');
    assert.equal(byKey.get('Cascadia Code|700|normal').url, '/fonts/CascadiaCode.ttf');
    assert.equal(byKey.get('Cascadia Mono|400|normal').url, '/fonts/CascadiaMono.ttf');
    assert.equal(byKey.get('Segoe UI|400|italic').url, '/fonts/segoeuii.ttf');
    assert.equal(byKey.get('Segoe UI|700|italic').url, '/fonts/segoeuiz.ttf');
    assert.equal(byKey.get('Microsoft YaHei Light|300|normal').url, '/fonts/msyhl.ttc');
    assert.equal(byKey.get('Microsoft YaHei|400|normal').faceIndex, 0);
    assert.equal(byKey.get('Microsoft YaHei UI|400|normal').faceIndex, 1);

    // The manifest never leaks absolute filesystem paths.
    const manifestJson = JSON.stringify(config.manifest);
    assert.equal(manifestJson.includes(fontsDir), false);
    assert.equal(manifestJson.includes('C:'), false);

    // Missing optional family files are skipped without dropping the rest (the existsSync
    // safety that makes listing standard Windows Fonts entries safe on other machines).
    fs.rmSync(path.join(fontsDir, 'CascadiaCode.ttf'));
    fs.rmSync(path.join(fontsDir, 'ariblk.ttf'));
    const trimmed = resolveSystemFontsConfig({ systemFonts: true, fontsDir });
    assert.equal(trimmed.entries.some((entry) => entry.family === 'Cascadia Code'), false);
    assert.equal(trimmed.entries.some((entry) => entry.family === 'Arial Black'), false);
    assert.equal(trimmed.entries.some((entry) => entry.family === 'Bahnschrift' && entry.weight === 900), true);
  } finally {
    fs.rmSync(fontsDir, { recursive: true, force: true });
  }
});

test('browser-boot: normalizeSystemFontDescriptor and systemFontFaceDescriptors clamp manifest values', () => {
  assert.deepEqual(normalizeSystemFontDescriptor({ weight: 900, style: 'italic', faceIndex: 1 }), {
    weight: 900, style: 'italic', faceIndex: 1,
  });
  assert.deepEqual(normalizeSystemFontDescriptor({ weight: '700' }), { weight: 700, style: 'normal', faceIndex: 0 });
  assert.deepEqual(normalizeSystemFontDescriptor({ weight: 0 }), { weight: 400, style: 'normal', faceIndex: 0 });
  assert.deepEqual(normalizeSystemFontDescriptor({ weight: 1001 }), { weight: 400, style: 'normal', faceIndex: 0 });
  assert.deepEqual(normalizeSystemFontDescriptor({ weight: 'heavy', style: 'sideways', faceIndex: -1 }), {
    weight: 400, style: 'normal', faceIndex: 0,
  });
  assert.deepEqual(normalizeSystemFontDescriptor(null), { weight: 400, style: 'normal', faceIndex: 0 });
  assert.deepEqual(systemFontFaceDescriptors({ weight: 900, style: 'normal' }), { weight: '900', style: 'normal' });
  assert.deepEqual(systemFontFaceDescriptors({ weight: 700, style: 'italic' }), { weight: '700', style: 'italic' });
  assert.deepEqual(systemFontFaceDescriptors({}), { weight: '400', style: 'normal' });
});

function makeBroadenedFontsFetch() {
  const calls = [];
  const bahnschriftBytes = new Uint8Array([0x00, 0x01, 0x00, 0x00, 11, 12]);
  const cascadiaBytes = new Uint8Array([0x00, 0x01, 0x00, 0x00, 21, 22]);
  const ariblkBytes = new Uint8Array([0x00, 0x01, 0x00, 0x00, 31]);
  const msyhBytes = new Uint8Array([0x74, 0x74, 0x63, 0x66, 41, 42]);
  const files = {
    '/fonts/manifest': JSON.stringify({
      schema: 'air-sample-system-fonts/1',
      enabled: true,
      fonts: [
        { family: 'Bahnschrift', url: '/fonts/bahnschrift.ttf', weight: 400, style: 'normal', faceIndex: 0 },
        { family: 'Bahnschrift', url: '/fonts/bahnschrift.ttf', weight: 700, style: 'normal', faceIndex: 0 },
        { family: 'Bahnschrift', url: '/fonts/bahnschrift.ttf', weight: 900, style: 'normal', faceIndex: 0 },
        { family: 'Cascadia Code', url: '/fonts/CascadiaCode.ttf', weight: 400, style: 'normal', faceIndex: 0 },
        { family: 'Cascadia Code', url: '/fonts/CascadiaCode.ttf', weight: 700, style: 'normal', faceIndex: 0 },
        { family: 'Arial Black', url: '/fonts/ariblk.ttf', weight: 900, style: 'normal', faceIndex: 0 },
        { family: 'Segoe UI', url: '/fonts/segoeuii.ttf', weight: 400, style: 'italic', faceIndex: 0 },
        { family: 'Microsoft YaHei', url: '/fonts/msyh.ttc', weight: 400, style: 'normal', faceIndex: 0 },
        { family: 'Microsoft YaHei UI', url: '/fonts/msyh.ttc', weight: 400, style: 'normal', faceIndex: 1 },
      ],
    }),
    '/fonts/bahnschrift.ttf': bahnschriftBytes,
    '/fonts/CascadiaCode.ttf': cascadiaBytes,
    '/fonts/ariblk.ttf': ariblkBytes,
    '/fonts/segoeuii.ttf': new Uint8Array([0x00, 0x01, 0x00, 0x00, 51]),
    '/fonts/msyh.ttc': msyhBytes,
  };
  const fetch = (url) => {
    calls.push(String(url));
    const pathname = new URL(String(url)).pathname;
    if (!(pathname in files)) return Promise.resolve(fakeResponse('not found', 404));
    return Promise.resolve(fakeResponse(files[pathname]));
  };
  return { fetch, calls, bahnschriftBytes, cascadiaBytes, ariblkBytes, msyhBytes };
}

test('browser-boot: loadSystemFontFaces preserves broadened weights/styles/faceIndex and shares file bytes', async () => {
  const { fetch, calls } = makeBroadenedFontsFetch();
  const result = await loadSystemFontFaces({ env: { fetch }, baseUrl: BASE, manifestUrl: '/fonts/manifest' });
  assert.equal(result.enabled, true);
  assert.equal(result.files, 5, 'one fetch per distinct file URL');
  assert.deepEqual(result.faces.map((f) => [f.family, f.weight, f.style, f.faceIndex]), [
    ['Bahnschrift', 400, 'normal', 0],
    ['Bahnschrift', 700, 'normal', 0],
    ['Bahnschrift', 900, 'normal', 0],
    ['Cascadia Code', 400, 'normal', 0],
    ['Cascadia Code', 700, 'normal', 0],
    ['Arial Black', 900, 'normal', 0],
    ['Segoe UI', 400, 'italic', 0],
    ['Microsoft YaHei', 400, 'normal', 0],
    ['Microsoft YaHei UI', 400, 'normal', 1],
  ]);
  // The fake fetch hands out a fresh ArrayBuffer copy per response, so byte identity is
  // proven on the loaded faces themselves: variable-font weights of one file share one
  // buffer, and the two collection faces share theirs (faceIndex routes the shaper).
  assert.equal(result.faces[0].bytes, result.faces[1].bytes, 'variable-font weights share one byte buffer');
  assert.equal(result.faces[1].bytes, result.faces[2].bytes);
  assert.equal(result.faces[3].bytes, result.faces[4].bytes);
  assert.equal(result.faces[7].bytes, result.faces[8].bytes, 'collection faces share bytes');
  assert.notEqual(result.faces[0].bytes, result.faces[3].bytes);
  assert.equal(calls.filter((u) => u.endsWith('/fonts/bahnschrift.ttf')).length, 1);
  assert.equal(calls.filter((u) => u.endsWith('/fonts/CascadiaCode.ttf')).length, 1);
});

test('browser-boot: createResilientFontLoader registers FontFace weight/style descriptors in manifest order', async () => {
  const { fetch, bahnschriftBytes, cascadiaBytes, ariblkBytes } = makeBroadenedFontsFetch();
  const { faces } = await loadSystemFontFaces({ env: { fetch }, baseUrl: BASE, manifestUrl: '/fonts/manifest' });

  const constructed = [];
  const added = [];
  const env = {
    FontFace: class RecordingFontFace {
      constructor(family, source, descriptors) {
        this.family = family;
        this.source = source;
        this.descriptors = descriptors;
        constructed.push(this);
      }
      load() { return Promise.resolve(this); }
    },
    realDocument: { fonts: { add: (face) => added.push(face) } },
  };
  const loadFont = createResilientFontLoader(env, faces);

  // The assembly calls loadFont(family, bytes) per loadTarget in face order; sibling
  // weights of one variable font must register in manifest order (400, then 700, then
  // 900) so `900 48px Bahnschrift` matches the 900 face instead of synthetic-bold 400.
  for (const [family, bytes] of [
    ['Bahnschrift', bahnschriftBytes],
    ['Bahnschrift', bahnschriftBytes],
    ['Bahnschrift', bahnschriftBytes],
    ['Cascadia Code', cascadiaBytes],
    ['Cascadia Code', cascadiaBytes],
    ['Arial Black', ariblkBytes],
  ]) {
    const result = await loadFont(family, bytes);
    assert.equal(result.family, family);
    assert.equal('skipped' in result, false);
  }
  assert.deepEqual(constructed.map((face) => [face.family, face.descriptors]), [
    ['Bahnschrift', { weight: '400', style: 'normal' }],
    ['Bahnschrift', { weight: '700', style: 'normal' }],
    ['Bahnschrift', { weight: '900', style: 'normal' }],
    ['Cascadia Code', { weight: '400', style: 'normal' }],
    ['Cascadia Code', { weight: '700', style: 'normal' }],
    ['Arial Black', { weight: '900', style: 'normal' }],
  ]);
  assert.equal(added.length, 6);
  assert.equal(constructed[2].source, bahnschriftBytes);

  // An explicit descriptor argument wins over the bound queues.
  const explicit = await loadFont('Bahnschrift', bahnschriftBytes, { weight: 900, style: 'italic', faceIndex: 0 });
  assert.deepEqual(explicit, { family: 'Bahnschrift', weight: 900, style: 'italic' });
  assert.deepEqual(constructed[6].descriptors, { weight: '900', style: 'italic' });

  // The bare-weight form normalizes through the same clamp as the manifest.
  const bare = await loadFont('Bahnschrift', bahnschriftBytes, 700);
  assert.deepEqual(bare, { family: 'Bahnschrift', weight: 700, style: 'normal' });
  assert.deepEqual(constructed[7].descriptors, { weight: '700', style: 'normal' });
});

test('browser-boot: createResilientFontLoader keeps the collection skip and the legacy two-argument path', async () => {
  const constructed = [];
  const added = [];
  const env = {
    FontFace: class LegacySafeFontFace {
      constructor(family, source, descriptors) {
        if (descriptors !== undefined) throw new TypeError('descriptors unsupported');
        this.family = family;
        this.source = source;
        constructed.push(this);
      }
      load() { return Promise.resolve(this); }
    },
    realDocument: { fonts: { add: (face) => added.push(face) } },
  };
  const loadFont = createResilientFontLoader(env, [
    { family: 'Bahnschrift', bytes: new Uint8Array([0x00, 0x01, 0x00, 0x00, 7]), weight: 900, style: 'normal', faceIndex: 0 },
  ]);
  // A FontFace constructor rejecting the descriptor argument falls back to the legacy
  // two-argument registration and still resolves loaded (never rejects).
  const hostRejected = await loadFont('Bahnschrift', new Uint8Array([0x00, 0x01, 0x00, 0x00, 7]));
  assert.equal(hostRejected.family, 'Bahnschrift');
  assert.equal('skipped' in hostRejected, false);
  assert.equal(added.length, 1);
  assert.equal(constructed[0].descriptors, undefined);

  // Collections (msyh.ttc faces 0/1) never reach FontFace, regardless of faceIndex.
  const ttcResult = await loadFont('Microsoft YaHei UI', new Uint8Array([0x74, 0x74, 0x63, 0x66, 1, 2]), {
    weight: 400, style: 'normal', faceIndex: 1,
  });
  assert.equal(ttcResult.skipped, true);
  assert.equal(ttcResult.reason, 'font-collection');
  assert.equal(constructed.length, 1, 'collection bytes never reach FontFace');

  // No bound faces and no explicit descriptor: the legacy `{ family }` result shape.
  const unbound = createResilientFontLoader({
    FontFace: class RecordingFontFace {
      constructor(family, source, descriptors) {
        this.family = family;
        this.source = source;
        this.descriptors = descriptors;
      }
      load() { return Promise.resolve(this); }
    },
    realDocument: { fonts: { add: () => {} } },
  });
  const legacy = await unbound('Segoe UI', new Uint8Array([0x00, 0x01, 0x00, 0x00, 3]));
  assert.deepEqual(legacy, { family: 'Segoe UI' });
});
