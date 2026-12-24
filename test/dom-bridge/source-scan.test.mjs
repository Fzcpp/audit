import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as valueGuards from '../../src/dom-bridge/value-guards.mjs';
import * as computedCache from '../../src/dom-bridge/computed-cache.mjs';
import * as attachSubtree from '../../src/dom-bridge/attach-subtree.mjs';
import * as innerhtmlBridge from '../../src/dom-bridge/innerhtml-bridge.mjs';
import * as events from '../../src/dom-bridge/events.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(TEST_DIR, '..', '..', 'src', 'dom-bridge');

test('src/dom-bridge sources are pure portable JS: no node: imports, no eval/Function, no TextEncoder, no LAYOUT_CLASSES hard dependency', () => {
  const expected = [
    'value-guards.mjs',
    'computed-cache.mjs',
    'attach-subtree.mjs',
    'innerhtml-bridge.mjs',
    'events.mjs',
  ];
  const entries = fs.readdirSync(SRC_DIR).filter((f) => f.endsWith('.mjs'));
  for (const name of expected) assert.ok(entries.includes(name), `${name} must exist in src/dom-bridge`);

  const forbidden = [
    { label: 'node: builtin import', regex: /(?:from|import)\s*['"]node:/ },
    { label: 'require()', regex: /\brequire\s*\(/ },
    { label: 'eval(', regex: /(?:^|[^\w$])eval\s*\(/m },
    { label: 'new Function', regex: /new\s+Function\b/ },
    { label: 'TextEncoder', regex: /\bTextEncoder\b/ },
    { label: 'TextDecoder', regex: /\bTextDecoder\b/ },
  ];

  for (const file of entries) {
    const source = fs.readFileSync(path.join(SRC_DIR, file), 'utf8');
    for (const rule of forbidden) {
      assert.equal(rule.regex.test(source), false, `${file} must not contain ${rule.label}`);
    }
    // Strip comments before checking identifier usage (comments explain why LAYOUT_CLASSES is wrong).
    const codeOnly = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
    assert.equal(/\bLAYOUT_CLASSES\b/.test(codeOnly), false, `${file} must not reference global LAYOUT_CLASSES`);
    assert.equal(/\bTREE_MUTATION_SUSPEND\b/.test(codeOnly), false, `${file} must not hard-reference module-private TREE_MUTATION_SUSPEND`);
    assert.equal(/\bPAINT_SOURCES\s*\.\s*(add|clear|delete)/.test(codeOnly), false, `${file} must not directly mutate PAINT_SOURCES`);

    const specs = [...codeOnly.matchAll(/(?:from|import)\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of specs) {
      assert.ok(spec.startsWith('./') || spec.startsWith('../'), `${file} may only import relative modules, saw '${spec}'`);
      assert.ok(!spec.startsWith('../ir/') && !spec.startsWith('../runtime/'), `${file} must stay self-contained without coupling to sibling missions`);
    }
  }
});

test('dom-bridge public API exports match mission contracts', () => {
  assert.equal(typeof valueGuards.setAttributeGuarded, 'function');
  assert.equal(typeof valueGuards.removeAttributeGuarded, 'function');
  assert.equal(typeof valueGuards.setSrcGuarded, 'function');
  assert.equal(typeof valueGuards.createDataset, 'function');

  assert.equal(typeof computedCache.attachComputedCache, 'function');
  assert.equal(typeof computedCache.getComputedStyleBridged, 'function');
  assert.equal(typeof computedCache.invalidateComputedScoped, 'function');

  assert.equal(typeof attachSubtree.createLazyNodeFactory, 'function');
  assert.equal(typeof attachSubtree.attachCompiledSubtree, 'function');

  assert.equal(typeof innerhtmlBridge.makeInnerHTMLInterceptor, 'function');
  assert.equal(typeof innerhtmlBridge.coalesceSameFrameWrites, 'function');

  assert.equal(typeof events.dispatchEventW3C, 'function');
});
