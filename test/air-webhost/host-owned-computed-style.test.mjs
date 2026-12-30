// P1-1 regression (Phase F W3.2): a standalone host (no borrowed resolver)
// resolves getComputedStyle from its single document through the host-owned
// lazy StyleResolver fed by the decoded precompiled rule table; runtime CSS
// text compilation is removed (non-empty cssTexts rejected, host-owned
// resolver fails closed on stylesheet text without precompiledRules).
// Borrowed resolvers still win when supplied.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirWebHost } from '../../src/air-webhost/index.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/index.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };

function rulesTableFor(cssTexts) {
  return bakeCssTextsToPrecompiledTable(cssTexts).table;
}

test('host-owned resolver: standalone host resolves the decoded precompiled rules table and pseudo elements on its single doc', () => {
  const doc = buildDocumentFromHtml(
    '<html><head><style>'
    + '#x { display: block; width: 99px; }'
    + '</style></head><body><div id="x"></div><div class="hud"></div></body></html>',
  );
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    precompiledRules: rulesTableFor([
      '#x { display: flex; width: 50px; height: 30px; color: rgb(10, 20, 30); }'
      + '#x::before { content: "pre"; display: block; color: rgb(200, 30, 40); }'
      + '.hud { display: grid; color: rgb(200, 100, 50); }',
    ]),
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

    const hud = doc.querySelector('.hud');
    const hs = host.window.getComputedStyle(hud);
    assert.equal(hs.display, 'grid');
    assert.equal(hs.color, 'rgb(200, 100, 50)');
  } finally {
    host.dispose();
  }
});

test('host-owned resolver: CSS text compilation is removed (no precompiledRules fails closed, <style> edits are not compiled, cssTexts rejected)', () => {
  // A document carrying stylesheet text without precompiledRules fails closed
  // instead of compiling CSS text or silently resolving UA defaults.
  {
    const doc = buildDocumentFromHtml(
      '<html><head><style id="sheet">#x { color: rgb(1, 2, 3); width: 10px; }</style></head><body><div id="x"></div></body></html>',
    );
    const host = createAirWebHost({ doc, viewport: VIEWPORT });
    try {
      const x = doc.getElementById('x');
      assert.throws(
        () => host.window.getComputedStyle(x),
        /precompiledRules.*CSS text compilation is removed/s,
      );
    } finally {
      host.dispose();
    }
  }

  // With precompiledRules the host-owned resolver keeps the baked rules; live
  // <style> text edits / added style elements are never compiled at runtime.
  {
    const doc = buildDocumentFromHtml(
      '<html><head><style id="sheet">#x { color: rgb(1, 2, 3); width: 10px; }</style></head><body><div id="x"></div></body></html>',
    );
    const host = createAirWebHost({
      doc,
      viewport: VIEWPORT,
      precompiledRules: rulesTableFor(['#x { color: rgb(1, 2, 3); width: 10px; }']),
    });
    try {
      const x = doc.getElementById('x');
      const initial = host.window.getComputedStyle(x);
      assert.equal(initial.color, 'rgb(1, 2, 3)');
      assert.equal(initial.width, '10px');

      const sheet = doc.getElementById('sheet');
      sheet.textContent = '#x { color: rgb(4, 5, 6); width: 44px; }';
      const edited = host.window.getComputedStyle(x);
      assert.equal(edited.color, 'rgb(1, 2, 3)', 'style text edits are not compiled');
      assert.equal(edited.width, '10px');

      const extra = doc.createElement('style');
      extra.textContent = '#x { width: 77px; color: rgb(8, 9, 10); }';
      doc.head.appendChild(extra);
      const withExtra = host.window.getComputedStyle(x);
      assert.equal(withExtra.width, '10px');
      assert.equal(withExtra.color, 'rgb(1, 2, 3)');

      // Inline style mutations still resolve live on the same tree.
      x.style.color = 'rgb(9, 8, 7)';
      const inline = host.window.getComputedStyle(x);
      assert.equal(inline.color, 'rgb(9, 8, 7)');
    } finally {
      host.dispose();
    }
  }

  // Retired CSS text inputs fail closed at factory time.
  {
    const doc = buildDocumentFromHtml('<html><body><div id="x"></div></body></html>');
    assert.throws(
      () => createAirWebHost({ doc, viewport: VIEWPORT, cssTexts: ['#x { color: red; }'] }),
      /cssTexts is no longer supported/,
    );
    assert.throws(
      () => createAirWebHost({ doc, viewport: VIEWPORT, cssTexts: '#x { color: red; }' }),
      /cssTexts must be an array/,
    );
    assert.throws(
      () => createAirWebHost({ doc, viewport: VIEWPORT, getComputedCssTexts: () => ['#x { color: red; }'] }),
      /getComputedCssTexts is no longer supported/,
    );
    assert.throws(
      () => createAirWebHost({ doc, viewport: VIEWPORT, precompiledRules: new Uint8Array(16) }),
      /precompiledRules must be a decoded rule table/,
    );
    const plain = createAirWebHost({ doc, viewport: VIEWPORT });
    try {
      assert.equal('setComputedCssTexts' in plain, false, 'setComputedCssTexts removed');
      // No stylesheet text + no rules: UA defaults still resolve.
      const x = doc.getElementById('x');
      assert.equal(plain.window.getComputedStyle(x).display, 'block');
    } finally {
      plain.dispose();
    }
  }
});

test('host-owned resolver: enabled stylesheet link sheet text fails closed without precompiledRules; disabled and non-stylesheet links are ignored', () => {
  {
    const doc = buildDocumentFromHtml(
      '<html><head><link rel="stylesheet" href="./game.css"></head><body><div id="x"></div></body></html>',
    );
    doc.querySelectorAll('link')[0].sheet = { cssText: '#x { color: rgb(1, 2, 3); }' };
    const host = createAirWebHost({ doc, viewport: VIEWPORT });
    try {
      assert.throws(
        () => host.window.getComputedStyle(doc.getElementById('x')),
        /precompiledRules.*CSS text compilation is removed/s,
      );
    } finally {
      host.dispose();
    }
  }
  {
    const doc = buildDocumentFromHtml(
      '<html><head>'
      + '<link rel="stylesheet" href="./off.css" disabled>'
      + '<link rel="preload" href="./other.css">'
      + '</head><body><div id="x"></div></body></html>',
    );
    for (const link of doc.querySelectorAll('link')) {
      link.sheet = { cssText: '#x { color: rgb(1, 2, 3); }' };
    }
    const host = createAirWebHost({ doc, viewport: VIEWPORT });
    try {
      assert.equal(host.window.getComputedStyle(doc.getElementById('x')).display, 'block');
    } finally {
      host.dispose();
    }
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
    precompiledRules: rulesTableFor(['#x { display: block; color: rgb(10, 20, 30); }']),
  });
  try {
    // Before the borrowed resolver exists the host fallback resolves the
    // decoded precompiled rules.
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
