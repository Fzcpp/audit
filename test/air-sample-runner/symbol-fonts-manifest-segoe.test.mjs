import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createResilientFontLoader,
  loadSystemFontFaces,
} from '../../tools/air-sample-runner/browser-boot.mjs';
import {
  SYSTEM_FONTS_SCHEMA,
  SYSTEM_FONT_DESCRIPTORS,
  resolveSystemFontsConfig,
} from '../../tools/air-sample-runner/serve-sample.mjs';

const BASE = 'http://127.0.0.1:9/game/crossy-road/';
const SYMBOL_FONT = { family: 'Segoe UI Symbol', file: 'seguisym.ttf', weight: 400, style: 'normal', faceIndex: 0 };
const EMOJI_FONT = { family: 'Segoe UI Emoji', file: 'seguiemj.ttf', weight: 400, style: 'normal', faceIndex: 0 };

function fakeResponse(body, status = 200) {
  const bytes = body instanceof Uint8Array ? body : Uint8Array.from(Buffer.from(String(body), 'utf8'));
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(body instanceof Uint8Array ? Buffer.from(body).toString('utf8') : String(body)),
    arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
  };
}

/** Write tiny placeholder files for the named font files into a fresh temp fonts dir. */
function makeFontsDir(presentFiles) {
  const fontsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-sample-m1042-fonts-'));
  for (const file of presentFiles) {
    fs.writeFileSync(path.join(fontsDir, file), Uint8Array.from([0x00, 0x01, 0x00, 0x00, 1, 2, 3]));
  }
  return fontsDir;
}

test('serve-sample: SYSTEM_FONT_DESCRIPTORS appends Segoe UI Symbol and Segoe UI Emoji last at weight 400', () => {
  // Both Windows system faces exist on this host; the descriptors are unconditional and
  // `resolveSystemFontsConfig` skips them when the files are missing elsewhere.
  const symbol = SYSTEM_FONT_DESCRIPTORS.filter((d) => d.family === 'Segoe UI Symbol');
  const emoji = SYSTEM_FONT_DESCRIPTORS.filter((d) => d.family === 'Segoe UI Emoji');
  assert.deepEqual(symbol, [SYMBOL_FONT]);
  assert.deepEqual(emoji, [EMOJI_FONT]);

  // Appended after every pre-existing entry: the M999 order is preserved verbatim and the
  // symbol faces close the list (they are fallback-only, never primary stack faces).
  assert.equal(SYSTEM_FONT_DESCRIPTORS.length, 30);
  assert.deepEqual(SYSTEM_FONT_DESCRIPTORS[0], {
    family: 'Microsoft YaHei', file: 'msyh.ttc', weight: 400, style: 'normal', faceIndex: 0,
  });
  assert.deepEqual(SYSTEM_FONT_DESCRIPTORS[27], {
    family: 'SimHei', file: 'simhei.ttf', weight: 400, style: 'normal', faceIndex: 0,
  });
  assert.deepEqual(SYSTEM_FONT_DESCRIPTORS[SYSTEM_FONT_DESCRIPTORS.length - 2], SYMBOL_FONT);
  assert.deepEqual(SYSTEM_FONT_DESCRIPTORS[SYSTEM_FONT_DESCRIPTORS.length - 1], EMOJI_FONT);
  assert.equal(Object.isFrozen(SYSTEM_FONT_DESCRIPTORS), true);

  // The symbol code points these faces serve in game HUD stacks (crossy `♪`/`Ⅱ`,
  // brick-breaker `♥`, `♫`/`❚`/`⚙` buttons): kept as documentation constants so the
  // intent of the two appended descriptors stays pinned in the test.
  const symbolCodePoints = ['♪', '♫', '♥', '❚', '⚙', 'Ⅱ'];
  assert.deepEqual(symbolCodePoints.map((ch) => ch.codePointAt(0)), [0x266a, 0x266b, 0x2665, 0x275a, 0x2699, 0x2161]);
});

test('serve-sample: symbol font file names stay inside the serving whitelist', () => {
  for (const descriptor of [SYMBOL_FONT, EMOJI_FONT]) {
    assert.match(descriptor.file, /^[A-Za-z0-9._-]+$/, `whitelisted file name: ${descriptor.file}`);
    assert.notEqual(descriptor.file, '.');
    assert.notEqual(descriptor.file, '..');
    assert.ok(Number.isInteger(descriptor.weight) && descriptor.weight >= 1 && descriptor.weight <= 1000);
    assert.equal(descriptor.style, 'normal');
    assert.equal(descriptor.faceIndex, 0);
  }
  // No duplicate family+weight+style+faceIndex identity is introduced by the append.
  const seen = new Set();
  for (const d of SYSTEM_FONT_DESCRIPTORS) {
    const identity = `${d.family}|${d.weight}|${d.style}|${d.faceIndex}`;
    assert.equal(seen.has(identity), false, `no duplicate identity: ${identity}`);
    seen.add(identity);
  }
});

test('serve-sample: resolveSystemFontsConfig serves symbol faces and dedups their file URLs', () => {
  const fontsDir = makeFontsDir(['segoeui.ttf', 'seguisym.ttf', 'seguiemj.ttf']);
  try {
    const config = resolveSystemFontsConfig({ systemFonts: true, fontsDir });
    assert.equal(config.enabled, true);
    assert.equal(config.manifest.schema, SYSTEM_FONTS_SCHEMA);
    assert.equal(config.files.size, 3, 'one served-file record per distinct file name');
    assert.equal(config.files.has('seguisym.ttf'), true);
    assert.equal(config.files.has('seguiemj.ttf'), true);
    assert.deepEqual(config.files.get('seguisym.ttf').url, '/fonts/seguisym.ttf');
    assert.deepEqual(config.files.get('seguiemj.ttf').url, '/fonts/seguiemj.ttf');

    const byFamily = new Map(config.entries.map((entry) => [entry.family, entry]));
    assert.deepEqual(
      [byFamily.get('Segoe UI Symbol').file, byFamily.get('Segoe UI Symbol').weight,
        byFamily.get('Segoe UI Symbol').style, byFamily.get('Segoe UI Symbol').faceIndex,
        byFamily.get('Segoe UI Symbol').url],
      ['seguisym.ttf', 400, 'normal', 0, '/fonts/seguisym.ttf'],
    );
    assert.deepEqual(
      [byFamily.get('Segoe UI Emoji').file, byFamily.get('Segoe UI Emoji').weight,
        byFamily.get('Segoe UI Emoji').style, byFamily.get('Segoe UI Emoji').faceIndex,
        byFamily.get('Segoe UI Emoji').url],
      ['seguiemj.ttf', 400, 'normal', 0, '/fonts/seguiemj.ttf'],
    );
    // Manifest order: the two families close the entries list, Symbol before Emoji.
    assert.deepEqual(
      config.entries.slice(-2).map((entry) => entry.family),
      ['Segoe UI Symbol', 'Segoe UI Emoji'],
    );

    // The manifest never leaks absolute filesystem paths.
    const manifestJson = JSON.stringify(config.manifest);
    assert.equal(manifestJson.includes(fontsDir), false);
    assert.equal(manifestJson.includes('C:'), false);
  } finally {
    fs.rmSync(fontsDir, { recursive: true, force: true });
  }
});

test('serve-sample: resolveSystemFontsConfig skips missing symbol font files cleanly', () => {
  const fontsDir = makeFontsDir(['segoeui.ttf']);
  try {
    const config = resolveSystemFontsConfig({ systemFonts: true, fontsDir });
    assert.equal(config.enabled, true);
    assert.equal(config.entries.some((entry) => entry.family === 'Segoe UI Symbol'), false);
    assert.equal(config.entries.some((entry) => entry.family === 'Segoe UI Emoji'), false);
    assert.equal(config.files.has('seguisym.ttf'), false);
    assert.equal(config.files.has('seguiemj.ttf'), false);
    // The rest of the manifest is unaffected by the missing symbol files.
    assert.equal(config.entries.some((entry) => entry.family === 'Segoe UI'), true);
  } finally {
    fs.rmSync(fontsDir, { recursive: true, force: true });
  }
});

test('serve-sample: resolveSystemFontsConfig rejects path-unsafe symbol descriptor files', () => {
  const fontsDir = makeFontsDir(['segoeui.ttf', 'seguisym.ttf']);
  try {
    const config = resolveSystemFontsConfig({
      systemFonts: true,
      fontsDir,
      systemFontDescriptors: [
        { family: 'Segoe UI Symbol', file: '../seguisym.ttf', weight: 400, style: 'normal', faceIndex: 0 },
        { family: 'Segoe UI Symbol', file: '..\\seguisym.ttf', weight: 400, style: 'normal', faceIndex: 0 },
        { family: 'Segoe UI Symbol', file: 'seguisym.ttf', weight: 400, style: 'normal', faceIndex: 0 },
      ],
    });
    assert.deepEqual(config.entries.map((entry) => entry.file), ['seguisym.ttf']);
    assert.equal(config.files.size, 1);
  } finally {
    fs.rmSync(fontsDir, { recursive: true, force: true });
  }
});

test('browser-boot: loadSystemFontFaces loads Segoe UI Symbol/Emoji faces and shares bytes per file', async () => {
  const symbolBytes = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0x41]);
  const emojiBytes = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0x42]);
  const segoeBytes = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0x43]);
  const files = {
    '/fonts/manifest': JSON.stringify({
      schema: 'air-sample-system-fonts/1',
      enabled: true,
      fonts: [
        { family: 'Segoe UI', url: '/fonts/segoeui.ttf', weight: 400, style: 'normal', faceIndex: 0 },
        { family: 'Segoe UI Symbol', url: '/fonts/seguisym.ttf', weight: 400, style: 'normal', faceIndex: 0 },
        { family: 'Segoe UI Emoji', url: '/fonts/seguiemj.ttf', weight: 400, style: 'normal', faceIndex: 0 },
      ],
    }),
    '/fonts/segoeui.ttf': segoeBytes,
    '/fonts/seguisym.ttf': symbolBytes,
    '/fonts/seguiemj.ttf': emojiBytes,
  };
  const calls = [];
  const fetch = (url) => {
    calls.push(String(url));
    const pathname = new URL(String(url)).pathname;
    if (!(pathname in files)) return Promise.resolve(fakeResponse('not found', 404));
    return Promise.resolve(fakeResponse(files[pathname]));
  };

  const result = await loadSystemFontFaces({ env: { fetch }, baseUrl: BASE, manifestUrl: '/fonts/manifest' });
  assert.equal(result.enabled, true);
  assert.equal(result.files, 3, 'one fetch per distinct file URL');
  assert.deepEqual(result.faces.map((f) => [f.family, f.weight, f.style, f.faceIndex]), [
    ['Segoe UI', 400, 'normal', 0],
    ['Segoe UI Symbol', 400, 'normal', 0],
    ['Segoe UI Emoji', 400, 'normal', 0],
  ]);
  assert.equal(calls.filter((u) => u.endsWith('/fonts/seguisym.ttf')).length, 1);
  assert.equal(calls.filter((u) => u.endsWith('/fonts/seguiemj.ttf')).length, 1);
  assert.equal(result.faces[1].bytes.byteLength, symbolBytes.byteLength);
  assert.equal(result.faces[2].bytes.byteLength, emojiBytes.byteLength);
});

test('browser-boot: createResilientFontLoader registers Segoe UI Symbol with family name and weight-400 descriptors', async () => {
  const symbolBytes = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0x51]);
  const emojiBytes = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0x52]);
  const faces = [
    { family: 'Segoe UI Symbol', bytes: symbolBytes, weight: 400, style: 'normal', faceIndex: 0 },
    { family: 'Segoe UI Emoji', bytes: emojiBytes, weight: 400, style: 'normal', faceIndex: 0 },
  ];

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

  const symbolResult = await loadFont('Segoe UI Symbol', symbolBytes);
  assert.equal(symbolResult.family, 'Segoe UI Symbol');
  assert.equal('skipped' in symbolResult, false);
  const emojiResult = await loadFont('Segoe UI Emoji', emojiBytes);
  assert.equal(emojiResult.family, 'Segoe UI Emoji');
  assert.equal('skipped' in emojiResult, false);

  assert.deepEqual(constructed.map((face) => [face.family, face.descriptors]), [
    ['Segoe UI Symbol', { weight: '400', style: 'normal' }],
    ['Segoe UI Emoji', { weight: '400', style: 'normal' }],
  ]);
  assert.equal(added.length, 2);
  assert.equal(constructed[0].source, symbolBytes);
  assert.equal(constructed[1].source, emojiBytes);

  // Explicit descriptor argument also registers under the exact family name.
  const explicit = await loadFont('Segoe UI Symbol', symbolBytes, { weight: 400, style: 'normal', faceIndex: 0 });
  assert.deepEqual(explicit, { family: 'Segoe UI Symbol', weight: 400, style: 'normal' });
  assert.equal(constructed[2].family, 'Segoe UI Symbol');
  assert.deepEqual(constructed[2].descriptors, { weight: '400', style: 'normal' });
});
