import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { parseCssTextToRules } from '../../src/air-assembly/css-text.mjs';
import { keyframesLookupOf } from '../../src/air-runtime/render-plan-anim-records.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  ))),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorValueProvider = null;

before(() => {
  priorValueProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});

after(() => {
  setValueCoreAdapterProvider(priorValueProvider ?? null);
});

test('m612 @keyframes are captured without producing rules', () => {
  const css = [
    '@keyframes fade-up { from { opacity: 0; transform: translateY(16px); } to { opacity: 1; transform: translateY(0); } }',
    '.a { animation: fade-up .6s cubic-bezier(.2, .7, .2, 1) both; }',
    '@keyframes low-hp { 0%, 100% { opacity: 0.25; } 50% { opacity: 0.6; } }',
  ].join('\n');
  const compiled = compileCssTextsToRules([css]);
  assert.equal(compiled.rules.length, 1, 'only the qualified rule becomes a rule');
  assert.equal(compiled.rules[0].selector, '.a');
  assert.equal(compiled.keyframes.length, 2);
  assert.equal(compiled.keyframes[0].name, 'fade-up');
  assert.equal(compiled.keyframes[0].frames.length, 2);
  assert.deepEqual(compiled.keyframes[0].frames[0].declarations, { opacity: '0', transform: 'translateY(16px)' });
  assert.equal(compiled.keyframes[1].frames.length, 3, 'comma list expands per offset');
  assert.deepEqual(compiled.keyframes[1].frames.map((f) => f.offset), [0, 1, 0.5]);
  assert.equal(compiled.stats.keyframesCount, 2);
  assert.equal(compiled.stats.ruleCount, 1);
  assert.equal(compiled.stats.skippedRules, 0);
});

test('m612 @keyframes inside @media are captured in order', () => {
  const css = '@media (prefers-reduced-motion: reduce) { @keyframes banner-still { 0%, 78% { opacity: 1; } 100% { opacity: 0; } } .banner { animation: banner-still 2.2s linear both; } }';
  const parsed = parseCssTextToRules(css);
  assert.equal(parsed.keyframes.length, 1);
  assert.equal(parsed.keyframes[0].name, 'banner-still');
  assert.equal(parsed.keyframes[0].frames.length, 3);
  assert.equal(parsed.rules.length, 1);
  assert.equal(parsed.rules[0].media, '(prefers-reduced-motion: reduce)');
});

test('m612 malformed @keyframes are skipped and counted, valid CSS still parses', () => {
  const css = '@keyframes bad { bogus { opacity: 0 } } .ok { width: 10px; } @-webkit-keyframes pulse { from { opacity: 0 } to { opacity: 1 } }';
  const compiled = compileCssTextsToRules([css]);
  assert.equal(compiled.rules.length, 1);
  assert.equal(compiled.keyframes.length, 1, 'vendor-prefixed block captured');
  assert.equal(compiled.keyframes[0].name, 'pulse');
  assert.equal(compiled.stats.skippedRules, 1);
  assert.equal(compiled.stats.keyframesCount, 1);
});

test('m612 captured keyframes feed the host keyframes provider (later block wins)', () => {
  const css = '@keyframes pulse { from { opacity: 0 } to { opacity: 1 } } @keyframes PULSE { from { opacity: 1 } to { opacity: 0 } }';
  const compiled = compileCssTextsToRules([css]);
  assert.equal(compiled.keyframes.length, 2);
  const lookup = keyframesLookupOf(compiled.keyframes);
  const frames = lookup('pulse');
  assert.equal(frames.length, 2);
  assert.equal(frames[0].declarations.opacity, '1', 'later same-name block replaced earlier');
  assert.equal(lookup('missing'), null);
});

test('m612 css without @keyframes keeps an empty keyframes channel', () => {
  const compiled = compileCssTextsToRules(['.a { color: red; } @font-face { font-family: x; }']);
  assert.deepEqual(compiled.keyframes, []);
  assert.equal(compiled.stats.keyframesCount, 0);
  assert.equal(compiled.stats.skippedRules, 1, '@font-face still skipped as before');
  const parsed = parseCssTextToRules('.a { color: red; }');
  assert.deepEqual(parsed.keyframes, []);
});
