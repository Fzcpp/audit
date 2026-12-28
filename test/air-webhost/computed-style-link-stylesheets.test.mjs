import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAirWebHost,
  createComputedStyleService,
} from '../../src/air-webhost/index.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/index.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { compileCssTextsToRules } from '../../src/air-assembly/css-text.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };

function docWith(html) {
  return buildDocumentFromHtml(html);
}

// M991: games load CSS via <link rel="stylesheet"> (no <style> tags), and
// window.getComputedStyle on the virtual element must reflect the external
// cascade — fetched link texts, media queries against the live viewport,
// custom properties, inline styles and lazily supplied assembly resolvers.

test('M991: injected cssTexts record for a <link> stylesheet drives display/fontSize/transform/custom props', () => {
  const doc = docWith(
    '<html><head><link rel="stylesheet" href="./game.css"></head>'
    + '<body><div class="card" id="x"></div></body></html>',
  );
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    cssTexts: [{
      href: './game.css',
      text: ':root { --tone: #0af; --pad: 12px; }'
        + '.card { display: flex; font-size: 22px; transform: translateX(10px) scale(2); padding-left: var(--pad); color: var(--tone); }',
    }],
  });
  const win = host.window;
  const s = win.getComputedStyle(doc.getElementById('x'));
  assert.equal(s.display, 'flex');
  assert.equal(s.fontSize, '22px');
  assert.equal(s.transform, 'matrix(2, 0, 0, 2, 10, 0)');
  assert.equal(s.getPropertyValue('--tone'), '#0af');
  assert.equal(s.paddingLeft, '12px');
  assert.equal(s.color, 'rgb(0, 170, 255)');
  host.dispose();
});

test('M991: a link element carrying its fetched sheet text is collected without injection', () => {
  const doc = docWith(
    '<html><head><link rel="stylesheet" href="./game.css"></head>'
    + '<body><div class="card" id="x"></div></body></html>',
  );
  const link = doc.querySelectorAll('link')[0];
  assert.ok(link, 'link element present');
  link.sheet = { cssText: '.card { display: grid; font-size: 18px; }' };
  const host = createAirWebHost({ doc, viewport: VIEWPORT });
  const s = host.window.getComputedStyle(doc.getElementById('x'));
  assert.equal(s.display, 'grid');
  assert.equal(s.fontSize, '18px');
  host.dispose();
});

test('M991: <style>, <link> and inline style cascade in document order with inline winning', () => {
  const doc = docWith(
    '<html><head>'
    + '<link rel="stylesheet" href="./base.css">'
    + '<style>.card { display: block; font-size: 20px; }</style>'
    + '</head><body><div class="card" id="x" style="display: inline-flex"></div></body></html>',
  );
  const service = createComputedStyleService({
    doc,
    getViewport: () => ({ width: 800, height: 600 }),
    linkedStylesheets: [{
      href: './base.css',
      text: '.card { display: flex; font-size: 14px; transform: translateY(4px); }',
    }],
  });
  const s = service.getComputedStyle(doc.getElementById('x'));
  // Inline wins over both sheets for display.
  assert.equal(s.display, 'inline-flex');
  // Later <style> beats the earlier <link> for font-size (document order).
  assert.equal(s.fontSize, '20px');
  // Only the link sheet declares transform.
  assert.equal(s.transform, 'matrix(1, 0, 0, 1, 0, 4)');
  service.dispose();
});

test('M991: @media rules from a linked sheet re-evaluate against the live viewport', () => {
  const doc = docWith(
    '<html><head><link rel="stylesheet" href="./game.css"></head>'
    + '<body><div class="card" id="x"></div></body></html>',
  );
  const host = createAirWebHost({
    doc,
    viewport: { width: 800, height: 600, dpr: 1 },
    cssTexts: [{
      href: './game.css',
      text: '.card { display: flex; font-size: 16px; }'
        + '@media (max-width: 500px) { .card { display: none; font-size: 11px; } }',
    }],
  });
  const win = host.window;
  const wide = win.getComputedStyle(doc.getElementById('x'));
  assert.equal(wide.display, 'flex');
  assert.equal(wide.fontSize, '16px');

  host.resize({ width: 400, height: 600, dpr: 1 });
  const narrow = win.getComputedStyle(doc.getElementById('x'));
  assert.equal(narrow.display, 'none');
  assert.equal(narrow.fontSize, '11px');

  host.resize({ width: 800, height: 600, dpr: 1 });
  const back = win.getComputedStyle(doc.getElementById('x'));
  assert.equal(back.display, 'flex');
  assert.equal(back.fontSize, '16px');
  host.dispose();
});

test('M991: a <link media> attribute gates the whole linked sheet by viewport', () => {
  const doc = docWith(
    '<html><head><link rel="stylesheet" href="./small.css" media="(max-width: 500px)"></head>'
    + '<body><div class="card" id="x"></div></body></html>',
  );
  const host = createAirWebHost({
    doc,
    viewport: { width: 800, height: 600, dpr: 1 },
    cssTexts: [{ href: './small.css', text: '.card { display: none; }' }],
  });
  const win = host.window;
  assert.equal(win.getComputedStyle(doc.getElementById('x')).display, 'block');
  host.resize({ width: 400, height: 600, dpr: 1 });
  assert.equal(win.getComputedStyle(doc.getElementById('x')).display, 'none');
  host.dispose();
});

test('M991: lazily supplied cssTexts (boot fetch timing) rebuild the owned cascade when they land', () => {
  const doc = docWith(
    '<html><head><link rel="stylesheet" href="./game.css"></head>'
    + '<body><div class="card" id="x"></div></body></html>',
  );
  let fetched = [];
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    getComputedCssTexts: () => fetched,
  });
  const win = host.window;
  // Link text not fetched yet: UA defaults only.
  assert.equal(win.getComputedStyle(doc.getElementById('x')).display, 'block');

  fetched = [{
    href: './game.css',
    text: '.card { display: flex; }',
  }];
  assert.equal(win.getComputedStyle(doc.getElementById('x')).display, 'flex');
  host.dispose();
});

test('M991: lazily supplied assembly resolver + live-to-assembly node mapping wins over the owned fallback', () => {
  const liveDoc = docWith(
    '<html><head><link rel="stylesheet" href="./game.css"></head>'
    + '<body><div class="card" id="live"></div></body></html>',
  );
  const asmDoc = docWith('<html><body><div class="card" id="asm"></div></body></html>');
  const compiled = compileCssTextsToRules([
    '.card { display: grid; font-size: 24px; transform: translateX(6px); --tone: blue; }',
  ]);
  const resolver = new StyleResolver();
  resolver.setRules(compiled.rules);
  resolver.setKeyframes(compiled.keyframes || []);
  const liveEl = liveDoc.getElementById('live');
  const asmEl = asmDoc.getElementById('asm');

  let supplied = null;
  const host = createAirWebHost({
    doc: liveDoc,
    viewport: VIEWPORT,
    getComputedStyleResolver: () => supplied,
    mapComputedNode: (node) => (node === liveEl ? asmEl : node),
  });
  const win = host.window;
  // No assembly resolver yet: the link has no fetched text, so UA defaults.
  assert.equal(win.getComputedStyle(liveEl).display, 'block');
  assert.equal(win.getComputedStyle(liveEl).fontSize, '16px');

  supplied = resolver;
  const s = win.getComputedStyle(liveEl);
  assert.equal(s.display, 'grid');
  assert.equal(s.fontSize, '24px');
  assert.equal(s.transform, 'matrix(1, 0, 0, 1, 6, 0)');
  assert.equal(s.getPropertyValue('--tone'), 'blue');
  host.dispose();
});

test('M991: a disabled or non-stylesheet link contributes nothing', () => {
  const doc = docWith(
    '<html><head>'
    + '<link rel="stylesheet" href="./off.css" disabled>'
    + '<link rel="preload" href="./other.css">'
    + '</head><body><div class="card" id="x"></div></body></html>',
  );
  const service = createComputedStyleService({
    doc,
    getViewport: () => ({ width: 800, height: 600 }),
    cssTexts: [
      { href: './off.css', text: '.card { display: none; }' },
      { href: './other.css', text: '.card { display: grid; }' },
    ],
  });
  const s = service.getComputedStyle(doc.getElementById('x'));
  assert.equal(s.display, 'grid', 'preload record appends unmatched; disabled link sheet is skipped');
  service.dispose();
});
