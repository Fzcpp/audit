import test from 'node:test';
import assert from 'node:assert/strict';

import { createGlyphRasterizer } from '../../src/air-platform/browser-glyph-rasterizer.mjs';
import { loadScriptsSequentially } from '../../src/air-platform/browser-script-loader.mjs';
import { createFake2dContext, createFakeEnv } from './helpers.mjs';
import { createListenerTarget } from './helpers.mjs';

const FONT = { family: 'Noto Sans SC', weight: 400, style: 'normal', sizePx: 16 };

test('M591 glyph rasterizer falls back to env.document.createElement when realDocument is absent', () => {
  const env = createFakeEnv({ noOffscreenFactory: true });
  const ctx = createFake2dContext({});
  const doc = env.document;
  delete env.realDocument;
  env.document = {
    fonts: doc.fonts,
    createElement(tag) {
      assert.equal(tag, 'canvas');
      return {
        width: 0,
        height: 0,
        getContext(type) {
          return type === '2d' ? ctx : null;
        },
      };
    },
  };
  const glyph = createGlyphRasterizer({ env }).rasterizeGlyph(0x41, FONT);
  assert.equal(glyph.width, 20);
  assert.equal(glyph.height, 20);
});

test('M591 glyph loadFont falls back to env.document.fonts when realDocument is absent', async () => {
  const env = createFakeEnv();
  const added = [];
  delete env.realDocument;
  env.document = {
    fonts: {
      add(face) {
        added.push(face);
      },
    },
  };
  const rasterizer = createGlyphRasterizer({ env });
  const res = await rasterizer.loadFont('Noto Sans SC', new Uint8Array([1, 2]));
  assert.deepEqual(res, { family: 'Noto Sans SC' });
  assert.equal(added.length, 1);
});

test('M591 glyph rasterizer falls back to env.createCanvas (wx-style) when no document exists', () => {
  const env = createFakeEnv({ noOffscreenFactory: true });
  delete env.realDocument;
  delete env.document;
  const ctx = createFake2dContext({});
  env.createCanvas = () => ({
    width: 0,
    height: 0,
    getContext(type) {
      return type === '2d' ? ctx : null;
    },
  });
  const glyph = createGlyphRasterizer({ env }).rasterizeGlyph(0x41, FONT);
  assert.equal(glyph.width, 20);
});

test('M591 glyph rasterizer prefers realDocument over document (existing behavior preserved)', () => {
  const env = createFakeEnv({ noOffscreenFactory: true });
  const ctxReal = createFake2dContext({});
  const ctxDoc = createFake2dContext({});
  env.realDocument = {
    fonts: { add() {} },
    createElement() {
      return { width: 0, height: 0, getContext: () => ctxReal };
    },
  };
  env.document = {
    fonts: { add() {} },
    createElement() {
      return { width: 0, height: 0, getContext: () => ctxDoc };
    },
  };
  const glyph = createGlyphRasterizer({ env }).rasterizeGlyph(0x41, FONT);
  assert.equal(glyph.source.getContext('2d'), ctxReal);
});

function createScriptDoc() {
  const appended = [];
  return {
    appended,
    head: {
      appendChild(script) {
        appended.push(script);
        return script;
      },
    },
    createElement(tag) {
      assert.equal(tag, 'script');
      const lt = createListenerTarget(null, 'script');
      return {
        tagName: 'SCRIPT',
        src: '',
        textContent: '',
        type: '',
        addEventListener: lt.addEventListener,
        removeEventListener: lt.removeEventListener,
        dispatch: lt.dispatch,
        listenerCount: lt.listenerCount,
      };
    },
  };
}

test('M591 script loader falls back to env.realDocument when env.document is absent', async () => {
  const doc = createScriptDoc();
  const stats = await loadScriptsSequentially({
    env: { realDocument: doc },
    scripts: [{ inline: 'window.x = 1;' }],
  });
  assert.equal(stats.loaded, 1);
  assert.equal(doc.appended.length, 1);
  assert.equal(doc.appended[0].textContent, 'window.x = 1;');
});

test('M591 script loader still fails closed when neither document nor realDocument exists', async () => {
  await assert.rejects(
    () => loadScriptsSequentially({ env: {}, scripts: [] }),
    /env\.document\.createElement/,
  );
});
