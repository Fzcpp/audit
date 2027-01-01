import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

import * as hitCoreAdapter from '../../src/air-input/hit-core-adapter.mjs';
import * as hit1Pack from '../../src/air-input/hit1-pack.mjs';
import * as vnodeHelpers from '../../src/air-vnode/helpers.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();
const v5CoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const v5Exports = v5CoreInstance.exports;
const v5InlineAdapter = createInlineCoreAdapter({ exports: v5Exports, memory: v5Exports.memory });
const v5HitCore = { exports: v5Exports, memory: v5Exports.memory, capabilities: v5Exports.air_core_capabilities() };

before(() => {
  setInlineCoreAdapterProvider(v5InlineAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

function attachHitCore(doc) {
  if (typeof doc.setHitCoreProvider === 'function') doc.setHitCoreProvider(() => v5HitCore);
  return doc;
}

const vnodeSrcDir = new URL('../../src/air-vnode/', import.meta.url);

test('M274 air-vnode hit-test oracle re-export is retired; tests import the canonical air-input module', () => {
  assert.equal(
    existsSync(new URL('../../src/air-vnode/hit-test.mjs', import.meta.url)),
    false,
    'air-vnode must not keep a second implementation or re-export shim',
  );
  assert.equal(typeof hitCoreAdapter.createHitCoreAdapter, 'function');
  assert.equal(typeof hit1Pack.packHit1, 'function');
  assert.equal(typeof vnodeHelpers.readViewportSize, 'function');
  const files = readdirSync(vnodeSrcDir).filter((f) => f.endsWith('.mjs')).sort();
  assert.equal(files.includes('hit-test.mjs'), false, 'retired hit-test.mjs must stay deleted');
  for (const name of files) {
    const source = readFileSync(new URL(name, vnodeSrcDir), 'utf8');
    assert.equal(
      /(?:export\s+)?function\s+(?:collectHitElementsAtPoint|parseHitTestTransformMatrix)\b/.test(source),
      false,
      `${name} must not keep a local hit-test oracle implementation`,
    );
    assert.equal(
      /from\s*['"][^'"]*hit-test/.test(source),
      false,
      `${name} must not import a hit-test oracle module`,
    );
  }
});

test('M194 collectHitElementsAtPoint and hitTestDocument share one traversal/order result', () => {
  const d = createVirtualDocument();
  attachHitCore(d);
  const map = new Map();
  d._layoutProvider = (n) => map.get(n) ?? null;
  d.body.innerHTML = '<div id="back"></div><div id="front"><span id="kid"></span></div>';
  const back = d.getElementById('back');
  const front = d.getElementById('front');
  const kid = d.getElementById('kid');
  map.set(back, { x: 0, y: 0, width: 100, height: 100 });
  map.set(front, { x: 0, y: 0, width: 100, height: 100 });
  map.set(kid, { x: 10, y: 10, width: 20, height: 20 });

  const adapter = hitCoreAdapter.createHitCoreAdapter({ core: v5HitCore });
  try {
    const all = adapter.collectHitElementsAtPoint({ doc: d, x: 15, y: 15 });
    assert.deepEqual(all, [kid, front, back]);
    const top = adapter.hitTestDocument({ doc: d, x: 15, y: 15 });
    assert.equal(top.target, all[0], 'top hit matches first collected element');
    assert.deepEqual(top.path.map((n) => n.id || n.tagName), ['HTML', 'BODY', 'front', 'kid']);
    assert.equal(d.elementFromPoint(15, 15), all[0]);
    assert.deepEqual(d.elementsFromPoint(15, 15), all, 'document query and collector agree');
  } finally {
    adapter.dispose();
  }
});

test('M194 collectHitElementsAtPoint honors doc-level transform side tables like hitTestDocument', () => {
  const d = createVirtualDocument();
  attachHitCore(d);
  const map = new Map();
  d._layoutProvider = (n) => map.get(n) ?? null;
  d.body.innerHTML = '<div id="moved"></div>';
  const moved = d.getElementById('moved');
  map.set(moved, { x: 0, y: 0, width: 40, height: 40 });
  moved.style.transform = 'translate(60px, 0px)';
  const adapter = hitCoreAdapter.createHitCoreAdapter({ core: v5HitCore });
  try {
    assert.deepEqual(adapter.collectHitElementsAtPoint({ doc: d, x: 20, y: 20 }), [], 'old position misses under transform');
    assert.deepEqual(adapter.collectHitElementsAtPoint({ doc: d, x: 80, y: 20 }), [moved], 'transformed position hits');
    const top = adapter.hitTestDocument({ doc: d, x: 80, y: 20 });
    assert.equal(top.target, moved);
  } finally {
    adapter.dispose();
  }
});


test('M233 VirtualDocument routes elementFromPoint through the core hit adapter and imports no hit-test oracle module', () => {
  const source = readFileSync(new URL('../../src/air-vnode/document.mjs', import.meta.url), 'utf8');
  assert.match(source, /from '\.\.\/air-input\/hit-core-adapter\.mjs'/);
  assert.equal(/from\s*'\.\/hit-test\.mjs'/.test(source), false, 'document.mjs must not import ./hit-test.mjs (test-only oracle)');
  assert.equal(
    /collectHitElementsAtPoint/.test(source.replace(/adapter\.collectHitElementsAtPoint/g, '')),
    false,
    'document.mjs must not reference the JS oracle collector',
  );
  assert.match(
    source,
    /import\s*\{[^}]*\breadViewportSize\b[^}]*\}\s*from\s*'\.\/helpers\.mjs'/,
    'viewport reader lives in air-vnode helpers',
  );
  const helpers = readFileSync(new URL('../../src/air-vnode/helpers.mjs', import.meta.url), 'utf8');
  assert.match(helpers, /export function readViewportSize\b/);
  assert.equal(/from\s*['"][^'"]*hit-test/.test(helpers), false, 'helpers.mjs must not import the hit-test oracle');
  assert.equal(
    existsSync(new URL('../../src/air-vnode/hit-test.mjs', import.meta.url)),
    false,
    'retired air-vnode hit-test re-export stays deleted (M274)',
  );
});

test('M233 air-vnode helpers readViewportSize matches the canonical oracle across viewport shapes', () => {
  const shapes = [
    null,
    {},
    { _viewport: { width: 800, height: 600 } },
    { viewport: { width: 320, height: 240 } },
    { defaultView: { innerWidth: 1024, innerHeight: 768 } },
    { _viewport: { width: '640', height: '480' } },
    { _viewport: { width: -1, height: 10 }, viewport: { width: 5, height: 6 } },
    { get _viewport() { throw new Error('boom'); }, viewport: { width: 7, height: 8 } },
  ];
  const expected = [
    null,
    null,
    { width: 800, height: 600 },
    { width: 320, height: 240 },
    { width: 1024, height: 768 },
    { width: 640, height: 480 },
    { width: 5, height: 6 },
    { width: 7, height: 8 },
  ];
  for (let i = 0; i < shapes.length; i += 1) {
    assert.deepEqual(vnodeHelpers.readViewportSize(shapes[i]), expected[i], `shape ${i}`);
  }
});
