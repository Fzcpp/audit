import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as canonical from '../../src/air-input/hit-test.mjs';
import * as vnodeHit from '../../src/air-vnode/hit-test.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { attachHitCore } from './hit-core-fixture.mjs';

test('M194 air-vnode hit-test re-exports the canonical air-input implementation', () => {
  assert.equal(vnodeHit.collectHitElementsAtPoint, canonical.collectHitElementsAtPoint);
  assert.equal(vnodeHit.parseHitTestTransformMatrix, canonical.parseHitTestTransformMatrix);
  assert.equal(vnodeHit.readViewportSize, canonical.readViewportSize);
  const source = readFileSync(new URL('../../src/air-vnode/hit-test.mjs', import.meta.url), 'utf8');
  assert.match(source, /from '\.\.\/air-input\/hit-test\.mjs'/, 'delegates to canonical module');
  assert.equal(
    /(?:export\s+)?function\s+(?:collectHitElementsAtPoint|readViewportSize|parseHitTestTransformMatrix)\b/.test(source),
    false,
    'air-vnode must not keep a second local implementation',
  );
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

  const all = vnodeHit.collectHitElementsAtPoint(d, 15, 15);
  assert.deepEqual(all, [kid, front, back]);
  const top = canonical.hitTestDocument({ doc: d, x: 15, y: 15 });
  assert.equal(top.target, all[0], 'top hit matches first collected element');
  assert.deepEqual(top.path.map((n) => n.id || n.tagName), ['HTML', 'BODY', 'front', 'kid']);
  assert.equal(d.elementFromPoint(15, 15), all[0]);
  assert.deepEqual(d.elementsFromPoint(15, 15), all, 'document query and collector agree');
});

test('M194 collectHitElementsAtPoint honors doc-level transform side tables like hitTestDocument', () => {
  const d = createVirtualDocument();
  const map = new Map();
  d._layoutProvider = (n) => map.get(n) ?? null;
  d.body.innerHTML = '<div id="moved"></div>';
  const moved = d.getElementById('moved');
  map.set(moved, { x: 0, y: 0, width: 40, height: 40 });
  moved.style.transform = 'translate(60px, 0px)';
  assert.deepEqual(vnodeHit.collectHitElementsAtPoint(d, 20, 20), [], 'old position misses under transform');
  assert.deepEqual(vnodeHit.collectHitElementsAtPoint(d, 80, 20), [moved], 'transformed position hits');
  const top = canonical.hitTestDocument({ doc: d, x: 80, y: 20 });
  assert.equal(top.target, moved);
});


test('M233 VirtualDocument routes elementFromPoint through the core hit adapter (no JS oracle import)', () => {
  const source = readFileSync(new URL('../../src/air-vnode/document.mjs', import.meta.url), 'utf8');
  assert.match(source, /from '\.\.\/air-input\/hit-core-adapter\.mjs'/);
  const hitImport = source.match(/import\s*\{([^}]*)\}\s*from\s*'\.\/hit-test\.mjs'/);
  assert.ok(hitImport, 'document.mjs still imports readViewportSize from ./hit-test.mjs');
  assert.equal(hitImport[1].includes('collectHitElementsAtPoint'), false, 'document.mjs must not import the JS hit oracle collector');
});
