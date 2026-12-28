// P1-1 regression: a standalone host (no borrowed resolver) still resolves
// getComputedStyle from its single document's <style>/cssTexts cascade via the
// host-owned lazy StyleResolver, and recompiles rules immediately when style
// text/elements change. Borrowed resolvers still win when supplied.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirWebHost } from '../../src/air-webhost/index.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/index.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { compileCssTextsToRules } from '../../src/air-assembly/css-text.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };

test('host-owned resolver: standalone host resolves <style> + cssTexts cascade and pseudo elements on its single doc', () => {
  const doc = buildDocumentFromHtml(
    '<html><head><style>'
    + '#x { display: flex; width: 50px; height: 30px; color: rgb(10, 20, 30); }'
    + '#x::before { content: "pre"; display: block; color: rgb(200, 30, 40); }'
    + '</style></head><body><div id="x"></div></body></html>',
  );
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    cssTexts: [{ href: './game.css', text: '.hud { display: grid; color: rgb(200, 100, 50); }' }],
  });
  try {
    const x = doc.getElementById('x');
    const s = host.window.getComputedStyle(x);
    assert.equal(s.display, 'flex');
    assert.equal(s.width, '50px');
    assert.equal(s.height, '30px');
    assert.equal(s.color, 'rgb(10, 20, 30)');
    assert.equal(s.getPropertyValue('color'), 'rgb(10, 20, 30)');
    assert.equal(x.styleRecord, host.computedStyleService.getResolver()._cache.get(x).record, 'record stamped on the same live node');

    const before = host.window.getComputedStyle(x, '::before');
    assert.equal(before.getPropertyValue('content'), '"pre"');
    assert.equal(before.display, 'block');
    assert.equal(before.color, 'rgb(200, 30, 40)');

    // Injected cssTexts without a matching <link> append to the host cascade.
    const hud = doc.createElement('div');
    hud.className = 'hud';
    doc.body.appendChild(hud);
    const hs = host.window.getComputedStyle(hud);
    assert.equal(hs.display, 'grid');
    assert.equal(hs.color, 'rgb(200, 100, 50)');
  } finally {
    host.dispose();
  }
});

test('host-owned resolver: style text edit, style add/remove and setComputedCssTexts invalidate stale rules immediately', () => {
  const doc = buildDocumentFromHtml(
    '<html><head><style id="sheet">#x { color: rgb(1, 2, 3); width: 10px; }</style></head><body><div id="x"></div></body></html>',
  );
  const host = createAirWebHost({ doc, viewport: VIEWPORT });
  try {
    const x = doc.getElementById('x');
    const initial = host.window.getComputedStyle(x);
    assert.equal(initial.color, 'rgb(1, 2, 3)');
    assert.equal(initial.width, '10px');

    // Editing the existing <style> textContent recompiles the host resolver.
    const sheet = doc.getElementById('sheet');
    sheet.textContent = '#x { color: rgb(4, 5, 6); width: 44px; } #x::after { content: "after-new"; display: flex; }';
    const edited = host.window.getComputedStyle(x);
    assert.equal(edited.color, 'rgb(4, 5, 6)', 'edited style text is picked up immediately');
    assert.equal(edited.width, '44px');
    const after = host.window.getComputedStyle(x, '::after');
    assert.equal(after.getPropertyValue('content'), '"after-new"');
    assert.equal(after.display, 'flex');

    // Appending a new <style> element participates in the cascade.
    const extra = doc.createElement('style');
    extra.textContent = '#x { width: 77px; color: rgb(8, 9, 10); }';
    doc.head.appendChild(extra);
    const withExtra = host.window.getComputedStyle(x);
    assert.equal(withExtra.width, '77px');
    assert.equal(withExtra.color, 'rgb(8, 9, 10)');

    // Removing it reverts to the remaining rule.
    doc.head.removeChild(extra);
    const removed = host.window.getComputedStyle(x);
    assert.equal(removed.width, '44px');
    assert.equal(removed.color, 'rgb(4, 5, 6)');

    // Clearing all style text falls back to UA defaults.
    sheet.textContent = '';
    const cleared = host.window.getComputedStyle(x);
    assert.equal(cleared.display, 'block');
    assert.equal(cleared.width, 'auto');
    assert.equal(cleared.color, 'rgb(0, 0, 0)');

    // setComputedCssTexts updates the host-owned rule input and invalidates.
    host.setComputedCssTexts(['#x { display: flex; color: rgb(9, 8, 7); }']);
    const injected = host.window.getComputedStyle(x);
    assert.equal(injected.display, 'flex');
    assert.equal(injected.color, 'rgb(9, 8, 7)');
  } finally {
    host.dispose();
  }
});

test('host-owned resolver: borrowed getComputedStyleResolver wins when present and null falls back to the host resolver', () => {
  const doc = buildDocumentFromHtml(
    '<html><head><style>#x { display: block; color: rgb(10, 20, 30); }</style></head><body><div id="x"></div></body></html>',
  );
  const x = doc.getElementById('x');
  const compiled = compileCssTextsToRules(['#x { display: flex; color: rgb(200, 10, 10); }']);
  const borrowed = new StyleResolver();
  borrowed.setRules(compiled.rules);
  borrowed.setKeyframes(compiled.keyframes || []);
  let supplied = null;
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    getComputedStyleResolver: () => supplied,
  });
  try {
    // Before the borrowed resolver exists the host fallback resolves <style>.
    const early = host.window.getComputedStyle(x);
    assert.equal(early.display, 'block');
    assert.equal(early.color, 'rgb(10, 20, 30)');

    supplied = borrowed;
    const late = host.window.getComputedStyle(x);
    assert.equal(late.display, 'flex');
    assert.equal(late.color, 'rgb(200, 10, 10)');
    assert.equal(host.computedStyleService.getResolver(), borrowed);
    assert.equal(x.styleRecord, borrowed._cache.get(x).record, 'borrowed resolver stamps the same live node');

    // Supplier dropping back to null re-adopts the host-owned resolver.
    supplied = null;
    const fallback = host.window.getComputedStyle(x);
    assert.equal(fallback.display, 'block');
    assert.equal(fallback.color, 'rgb(10, 20, 30)');
    assert.notEqual(host.computedStyleService.getResolver(), borrowed);
  } finally {
    host.dispose();
  }
});
