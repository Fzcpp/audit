/**
 * M621: bounded memoization for the pure style shorthand expansion /
 * normalization helpers in `src/air-vnode/style.mjs` (top-level whitespace
 * split, top-level comma split, shorthand value collapse, border-radius
 * longhand normalization) plus pollution-safety and per-side borderColor
 * preservation coverage.
 *
 * The module keeps its exact 4 named exports; memo caches are internal and
 * bounded (1024 entries, table cleared on overflow). Cached arrays are frozen
 * and never handed out in mutable form, and cache keys are the raw input
 * strings/values, so a caller that mutates any returned array cannot poison
 * later reads.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import * as styleModule from '../../src/air-vnode/style.mjs';
const { createStyleDeclaration } = styleModule;

const previousProvider = getInlineCoreAdapterProvider();
const coreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
).exports;
const coreAdapter = createInlineCoreAdapter({ exports: coreExports, memory: coreExports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

function makeDecl() {
  return createStyleDeclaration();
}

const EXPANSION_CASES = [
  ['border', '1px solid red'],
  ['border', '2px dashed #00f'],
  ['borderColor', 'red #00f'],
  ['borderColor', 'red blue green #abc'],
  ['borderWidth', 'thin medium thick 1px'],
  ['borderStyle', 'solid dashed'],
  ['borderTop', '1px solid red'],
  ['borderRadius', '10px 20px / 5px'],
  ['borderRadius', 'var(--r) / 2px'],
  ['margin', '1px 2px 3px 4px'],
  ['padding', '4px 8px'],
  ['background', 'linear-gradient(red, blue) no-repeat center / cover'],
  ['gap', '4px 8px'],
];

test('M621 style.mjs keeps its exact 4 named exports after adding internal memos', () => {
  assert.deepEqual(Object.keys(styleModule).sort(), [
    'VStyleDeclaration',
    'createStyleDeclaration',
    'parseStyleTextToEntries',
    'serializeStyleEntries',
  ]);
});

test('M621 repeated shorthand expansion and synthesis return deeply equal results across fresh declarations', () => {
  for (const [prop, value] of EXPANSION_CASES) {
    const first = makeDecl();
    first.setProperty(prop, value);
    const baselineEntries = first._entriesArray();
    const baselineCss = first.cssText;
    const baselineSynth = first.getPropertyValue(prop);
    for (let round = 0; round < 4; round++) {
      const again = makeDecl();
      again.setProperty(prop, value);
      assert.deepEqual(again._entriesArray(), baselineEntries, `${prop}: ${value} round ${round}`);
      assert.equal(again.cssText, baselineCss);
      assert.equal(again.getPropertyValue(prop), baselineSynth);
    }
  }
});

test('M621 cached values are keyed by input, so changed longhand values never reuse stale results', () => {
  const s = makeDecl();
  s.borderRadius = '10px 20px / 5px';
  assert.equal(s.borderRadius, '10px 20px / 5px');
  assert.equal(s.borderTopLeftRadius, '10px 5px');
  // Rewrite the longhands to a shape that must not collapse like the cached one.
  s.borderTopLeftRadius = '1px';
  s.borderTopRightRadius = '2px';
  s.borderBottomRightRadius = '3px';
  s.borderBottomLeftRadius = '4px';
  assert.equal(s.borderRadius, '1px 2px 3px 4px');
  s.borderTopWidth = '1px';
  s.borderRightWidth = '2px';
  s.borderBottomWidth = '1px';
  s.borderLeftWidth = '2px';
  assert.equal(s.getPropertyValue('borderWidth'), '1px 2px');

  const b = makeDecl();
  b.borderColor = 'red #00f';
  assert.equal(b.getPropertyValue('borderColor'), 'red #00f');
  b.borderTopColor = 'green';
  b.borderBottomColor = 'green';
  assert.equal(b.getPropertyValue('borderColor'), 'green #00f');
  assert.equal(b.borderTopColor, 'green');
  assert.equal(b.borderBottomColor, 'green');
});

test('M621 mutating any returned array never pollutes later reads or cached normalization', () => {
  const s = makeDecl();
  s.borderColor = 'red #00f';
  s.borderRadius = '10px 20px / 5px';
  const expectedEntries = s._entriesArray();
  const expectedColors = [s.borderTopColor, s.borderRightColor, s.borderBottomColor, s.borderLeftColor];
  const expectedRadius = s.borderRadius;
  const expectedSynthColor = s.getPropertyValue('borderColor');

  for (let i = 0; i < 3; i++) {
    const arr = s._entriesArray();
    arr[0][1] = 'POISONED';
    arr.push(['poison', '1px', '']);
    arr.length = 0;
    const keys = Object.keys(s);
    keys.length = 0;
    // Fresh reads still come from the untouched declaration state/caches.
    assert.deepEqual(s._entriesArray(), expectedEntries);
    assert.deepEqual(
      [s.borderTopColor, s.borderRightColor, s.borderBottomColor, s.borderLeftColor],
      expectedColors,
    );
    assert.equal(s.borderRadius, expectedRadius);
    assert.equal(s.getPropertyValue('borderColor'), expectedSynthColor);
    // A new declaration built from the same inputs yields the same expansion.
    const fresh = makeDecl();
    fresh.borderColor = 'red #00f';
    fresh.borderRadius = '10px 20px / 5px';
    assert.deepEqual(fresh._entriesArray(), expectedEntries);
    assert.equal(fresh.borderRadius, expectedRadius);
    assert.equal(fresh.getPropertyValue('borderColor'), expectedSynthColor);
  }
});

test('M621 two-value border/borderColor keeps four independent per-side border colors', () => {
  const s = makeDecl();
  s.borderColor = 'red #00f';
  assert.equal(s.borderTopColor, 'red');
  assert.equal(s.borderRightColor, '#00f');
  assert.equal(s.borderBottomColor, 'red');
  assert.equal(s.borderLeftColor, '#00f');
  assert.equal(s.getPropertyValue('borderColor'), 'red #00f');
  const names = s._entriesArray().map((e) => e[0]);
  for (const side of ['borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor']) {
    assert.ok(names.includes(side), `missing stored longhand ${side}`);
  }
  // Each side stays individually addressable and overridable (no collapse back to a single borderColor).
  s.borderLeftColor = 'green';
  assert.equal(s.borderTopColor, 'red');
  assert.equal(s.borderRightColor, '#00f');
  assert.equal(s.borderBottomColor, 'red');
  assert.equal(s.borderLeftColor, 'green');
  assert.equal(s.getPropertyValue('borderColor'), 'red #00f red green');

  const b = makeDecl();
  b.border = '2px solid #abc';
  assert.equal(b.borderTopColor, '#abc');
  assert.equal(b.borderRightColor, '#abc');
  assert.equal(b.borderBottomColor, '#abc');
  assert.equal(b.borderLeftColor, '#abc');
  b.borderRightColor = 'orange';
  assert.equal(b.borderTopColor, '#abc');
  assert.equal(b.borderRightColor, 'orange');
  assert.equal(b.borderBottomColor, '#abc');
  assert.equal(b.borderLeftColor, '#abc');
  assert.equal(b.getPropertyValue('borderColor'), '#abc orange #abc #abc');

  const three = makeDecl();
  three.borderColor = 'red blue green';
  assert.equal(three.borderTopColor, 'red');
  assert.equal(three.borderRightColor, 'blue');
  assert.equal(three.borderBottomColor, 'green');
  assert.equal(three.borderLeftColor, 'blue');
  assert.equal(three.getPropertyValue('borderColor'), 'red blue green');
});

test('M621 memo caches stay correct after exceeding the 1024-entry capacity', () => {
  const s = makeDecl();
  for (let i = 0; i < 1300; i++) {
    s.borderRadius = `${i}px ${i + 1}px / ${i + 2}px`;
    assert.equal(s.borderTopLeftRadius, `${i}px ${i + 2}px`);
  }
  // After overflow the previously cached shapes must recompute correctly.
  s.borderRadius = '10px 20px / 5px';
  assert.equal(s.borderRadius, '10px 20px / 5px');
  assert.equal(s.borderTopLeftRadius, '10px 5px');
  assert.equal(s.borderTopRightRadius, '20px 5px');

  for (let i = 0; i < 1300; i++) {
    s.borderColor = `rgb(${i % 256}, 0, 0) rgb(0, ${i % 256}, 0)`;
    assert.equal(s.borderTopColor, `rgb(${i % 256}, 0, 0)`);
    assert.equal(s.borderRightColor, `rgb(0, ${i % 256}, 0)`);
    assert.equal(s.borderLeftColor, `rgb(0, ${i % 256}, 0)`);
  }
  s.borderColor = 'red #00f';
  assert.equal(s.borderTopColor, 'red');
  assert.equal(s.borderRightColor, '#00f');
  assert.equal(s.borderBottomColor, 'red');
  assert.equal(s.borderLeftColor, '#00f');
  assert.equal(s.getPropertyValue('borderColor'), 'red #00f');
  s.margin = '1px 2px 3px 4px';
  assert.equal(s.margin, '1px 2px 3px 4px');
  s.margin = '5px';
  assert.equal(s.margin, '5px');
});
