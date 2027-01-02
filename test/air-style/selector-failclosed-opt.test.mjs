/**
 * M1172 SELECTORFC ADR-037: selector.mjs catch-swallow and JS-parser-fallback
 * removal verification.
 *
 * Pins:
 *   1. Fixed literal BASE_SHA baseline comparison (git show <40hex>:...): export
 *      names and every exported function's `.length` (arity) are byte-for-byte
 *      preserved while `makeJsSelectorParser`, empty `catch {}` swallows, and
 *      `catch { return false/null/''/[0,0,0] }` fallback legs are physically gone.
 *   2. Source-slice 1-character mutation negative control: re-introducing a
 *      swallow catch or JS fallback helper into a source slice is detected by
 *      the structural guard predicate.
 *   3. Runtime negative mutations: hostile host getters/methods (`className`,
 *      `classList`, `parentNode`, `getAttribute`, `pseudoStates` callback) and
 *      failing kernel exports / memory getters / missing exports never fall
 *      back to `false`, `[0,0,0]`, empty candidates or the JS parser — they
 *      throw typed errors preserving the original fault on `cause`.
 *
 * Pure Node, LF only, budget < 20s.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import * as currentMod from '../../src/air-style/selector.mjs';
import { append, el } from './helpers.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const REL = 'src/air-style/selector.mjs';

function assertNoSwallowStructure(src, label) {
  assert.ok(!src.includes('makeJsSelectorParser'), `${label}: JS fallback parser factory must be absent`);
  assert.ok(!/\bcatch\s*\{\s*\}/.test(src), `${label}: empty catch block forbidden`);
  assert.ok(
    !/\bcatch\s*\{\s*return\s+(?:false|true|null|undefined|''|\[\s*0\s*,\s*0\s*,\s*0\s*\]|\{\s*ok:\s*false\b)/m.test(src),
    `${label}: catch-return-default swallow forbidden`,
  );
}

test('M1172 baseline export surface/arity parity and zero catch-swallow source guard with 1-char mutation negative', async () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const baseSrc = execFileSync('git', ['show', `${BASE_SHA}:${REL}`], { encoding: 'utf8' });
  const baseMod = await import(`data:text/javascript;base64,${Buffer.from(baseSrc, 'utf8').toString('base64')}`);

  const baseKeys = Object.keys(baseMod).sort();
  const curKeys = Object.keys(currentMod).sort();
  assert.deepEqual(curKeys, baseKeys, 'exported symbol names must be unchanged');
  for (const key of baseKeys) {
    if (typeof baseMod[key] === 'function') {
      assert.equal(typeof currentMod[key], 'function', `${key} stays a function`);
      assert.equal(currentMod[key].length, baseMod[key].length, `${key}.length arity unchanged`);
    }
  }

  const curSrc = readFileSync(new URL(`../../${REL}`, import.meta.url), 'utf8');
  assert.ok(!curSrc.includes('\r'), 'pure LF source');
  assert.ok(!curSrc.includes('node:'), 'no node: imports');
  assert.ok(baseSrc.includes('makeJsSelectorParser'), 'baseline did carry the removed JS fallback factory');
  assertNoSwallowStructure(curSrc, 'current');

  const mutatedSwallow = `${curSrc}\nfunction __mutant() { try { return 1; } catch { return false; } }\n`;
  assert.throws(() => assertNoSwallowStructure(mutatedSwallow, 'mutated-swallow'), assert.AssertionError);
  const mutatedFallback = curSrc.replace('function makeSelectorKernelParser(', 'function makeJsSelectorParser(\nfunction makeSelectorKernelParser(');
  assert.throws(() => assertNoSwallowStructure(mutatedFallback, 'mutated-fallback'), assert.AssertionError);
});

test('M1172 negative: throwing host getters, getAttribute and pseudoStates callbacks propagate typed SelectorError with cause (fallback never invoked)', () => {
  const faults = {
    className: new Error('host className getter exploded'),
    classList: new Error('host classList getter exploded'),
    parentNode: new Error('host parentNode getter exploded'),
    getAttribute: new Error('host getAttribute method exploded'),
    contains: new Error('host classList.contains exploded'),
    pseudo: new Error('pseudoStates callback exploded'),
  };

  const classNode = el('div', { className: 'target' });
  Object.defineProperty(classNode, 'className', { get() { throw faults.className; } });
  assert.throws(
    () => currentMod.matches(classNode, '.target'),
    (err) => err instanceof currentMod.SelectorError && err.code === 'SELECTOR_HOST_FAULT' && err.cause === faults.className,
  );
  assert.throws(
    () => currentMod.matchSelectorBoolean('.target', classNode),
    (err) => err instanceof currentMod.SelectorError && err.cause === faults.className,
  );

  const listNode = el('div', { attributes: {} });
  Object.defineProperty(listNode, 'classList', { get() { throw faults.classList; } });
  assert.throws(
    () => currentMod.matches(listNode, '.target'),
    (err) => err instanceof currentMod.SelectorError && err.cause === faults.classList,
  );

  const containsOnly = el('div', { attributes: {} });
  Object.defineProperty(containsOnly, 'classList', {
    value: { contains() { throw faults.contains; } },
  });
  assert.throws(
    () => currentMod.matches(containsOnly, '.target'),
    (err) => err instanceof currentMod.SelectorError && err.cause === faults.contains,
  );

  const parentHost = el('div', { className: 'child' });
  const parentWrap = { tagName: 'SECTION', childNodes: [parentHost] };
  Object.defineProperty(parentHost, 'parentNode', { get() { throw faults.parentNode; } });
  assert.throws(
    () => currentMod.matches(parentHost, 'section > .child'),
    (err) => err instanceof currentMod.SelectorError && err.cause === faults.parentNode,
  );
  void parentWrap;

  const attrHost = el('div', { className: '', attributes: {} });
  attrHost.getAttribute = () => { throw faults.getAttribute; };
  assert.throws(
    () => currentMod.matches(attrHost, '[data-x="1"]'),
    (err) => err instanceof currentMod.SelectorError && err.cause === faults.getAttribute,
  );

  assert.throws(
    () => currentMod.matches(el('div'), ':hover', () => { throw faults.pseudo; }),
    (err) => err instanceof currentMod.SelectorError && err.cause === faults.pseudo,
  );
});

test('M1172 negative: malformed selector strings throw SelectorError (never cached false) and valid cache entries stay intact', () => {
  const node = el('div', { className: 'ok' });
  assert.equal(currentMod.matches(node, '.ok'), true);
  assert.throws(() => currentMod.matches(node, '.ok['), currentMod.SelectorError);
  assert.throws(() => currentMod.matches(node, '.ok['), currentMod.SelectorError);
  assert.throws(() => currentMod.specificityOf('.ok['), currentMod.SelectorError);
  assert.throws(
    () => currentMod.matchSelector('.ok[', node),
    (err) => err instanceof currentMod.SelectorError && err.code === 'SELECTOR_INVALID',
  );
  assert.equal(currentMod.matches(node, '.ok'), true);
  assert.throws(
    () => currentMod.matchSelectorAst({ kind: 'list', get selectors() { throw new Error('ast getter'); } }, node),
    (err) => err instanceof currentMod.SelectorError && err.code === 'SELECTOR_HOST_FAULT',
  );
});

test('M1172 negative: kernel parser failures, hostile export getters and missing exports never invoke the JS parser fallback', () => {
  const memory = new WebAssembly.Memory({ initial: 2 });
  const makeExports = () => ({
    memory,
    air_style_selector_abi_version: () => 1,
    air_style_selector_parse: () => 1,
    air_style_selector_program_ptr: () => 0,
    air_style_selector_program_len: () => 0,
    air_style_selector_error_code: () => 1,
    air_style_selector_error_position: () => 0,
    air_style_selector_error_message_ptr: () => 0,
    air_style_selector_error_message_len: () => 0,
    air_style_input_ensure: () => 1024,
    air_style_input_ptr: () => 1024,
  });

  const missing = makeExports();
  delete missing.air_style_selector_program_len;
  assert.equal(currentMod.hasSelectorKernelExports(missing), false);
  assert.throws(
    () => currentMod.createSelectorParser({ exports: missing, memory }),
    (err) => err instanceof currentMod.SelectorKernelError && err.code === 'SELECTOR_KERNEL_MISSING_EXPORTS',
  );
  assert.throws(
    () => currentMod.createSelectorParser(),
    (err) => err instanceof currentMod.SelectorKernelError && err.code === 'SELECTOR_KERNEL_INVALID_SOURCE',
  );

  const boom = new Error('wasm selector_parse trap');
  const trapping = { ...makeExports(), air_style_selector_parse: () => { throw boom; } };
  const parser = currentMod.createSelectorParser({ exports: trapping, memory });
  assert.equal(parser.mode, 'kernel');
  assert.equal(parser.fallback, false);
  assert.throws(
    () => parser.parseSelectorList('div > span'),
    (err) => err instanceof currentMod.SelectorKernelError
      && err.code === 'SELECTOR_KERNEL_EXPORT_CALL_FAILED'
      && err.cause === boom,
  );

  const getterBoom = new Error('export getter trap');
  const hostileExports = makeExports();
  Object.defineProperty(hostileExports, 'air_style_selector_program_ptr', {
    get() { throw getterBoom; },
  });
  assert.throws(
    () => currentMod.hasSelectorKernelExports(hostileExports),
    (err) => err instanceof currentMod.SelectorKernelError
      && err.code === 'SELECTOR_KERNEL_INVALID_EXPORTS'
      && err.cause === getterBoom,
  );
  assert.throws(
    () => currentMod.createSelectorParser({ exports: hostileExports, memory }),
    (err) => err instanceof currentMod.SelectorKernelError
      && err.code === 'SELECTOR_KERNEL_INVALID_EXPORTS'
      && err.cause === getterBoom,
  );

  const memBoom = new Error('memory.buffer trap');
  const badMemory = {};
  Object.defineProperty(badMemory, 'buffer', { get() { throw memBoom; } });
  assert.throws(
    () => currentMod.createSelectorParser({ exports: makeExports(), memory: badMemory }),
    (err) => err instanceof currentMod.SelectorKernelError
      && err.code === 'SELECTOR_KERNEL_INVALID_MEMORY'
      && err.cause === memBoom,
  );

  const root = el('ul');
  const li = el('li', { className: 'item' });
  append(root, li);
  assert.equal(currentMod.matches(li, 'ul > li.item'), true);
});
