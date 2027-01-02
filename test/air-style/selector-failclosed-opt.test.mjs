/**
 * M1172 SELECTORFC ADR-037: selector.mjs behavior and fail-closed verification.
 *
 * Locks:
 *   1. Explicit export surface/arity and pure-ESM LF file hygiene plus concrete
 *      specificity, pseudo-element normalization and matching behavior.
 *   2. Runtime negative mutations: hostile host getters/methods (`className`,
 *      `classList`, `parentNode`, `getAttribute`, `pseudoStates` callback) and
 *      failing kernel exports / memory getters / missing exports never fall
 *      back to `false`, `[0,0,0]` or a JS parser fallback — they throw typed
 *      errors preserving the original fault on `cause`.
 *
 * Pure Node, LF only.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as currentMod from '../../src/air-style/selector.mjs';
import { append, el } from './helpers.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';

const EXPECTED_EXPORTS = [
  'SELECTOR_KERNEL_ABI_VERSION',
  'SELECTOR_KERNEL_DIALECT',
  'SELECTOR_KERNEL_ERROR',
  'SELECTOR_KERNEL_FUNCTION_EXPORTS',
  'SELECTOR_KERNEL_NO_POSITION',
  'SELECTOR_KERNEL_STATUS',
  'SelectorError',
  'SelectorKernelError',
  'compareSpecificity',
  'createSelectorKernelParser',
  'createSelectorParser',
  'decodeSelectorKernelProgram',
  'getAttribute',
  'getClassName',
  'getId',
  'hasSelectorKernelExports',
  'isElementNode',
  'matchPseudoElementSelector',
  'matchSelector',
  'matchSelectorAst',
  'matchSelectorBoolean',
  'matches',
  'normalizePseudoElement',
  'parentElement',
  'parseSelectorList',
  'resolvePseudoStates',
  'specificityOf',
  'specificityToString',
];

const EXPECTED_ARITY = {
  SelectorError: 1,
  SelectorKernelError: 2,
  compareSpecificity: 2,
  createSelectorKernelParser: 1,
  createSelectorParser: 1,
  decodeSelectorKernelProgram: 1,
  getAttribute: 2,
  getClassName: 1,
  getId: 1,
  hasSelectorKernelExports: 1,
  isElementNode: 1,
  matchPseudoElementSelector: 3,
  matchSelector: 2,
  matchSelectorAst: 2,
  matchSelectorBoolean: 2,
  matches: 2,
  normalizePseudoElement: 1,
  parentElement: 1,
  parseSelectorList: 1,
  resolvePseudoStates: 2,
  specificityOf: 1,
  specificityToString: 1,
};

test('M1172 export surface/arity, file hygiene and selector specificity/matching behavior', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(currentMod).sort(), EXPECTED_EXPORTS);
  for (const [key, arity] of Object.entries(EXPECTED_ARITY)) {
    assert.equal(typeof currentMod[key], 'function', `${key} is a function`);
    assert.equal(currentMod[key].length, arity, `${key}.length === ${arity}`);
  }

  const curSrc = readFileSync(new URL('../../src/air-style/selector.mjs', import.meta.url), 'utf8');
  assert.ok(!curSrc.includes('\r'), 'pure LF source');
  assert.ok(!curSrc.includes('node:'), 'no node: imports');

  assert.deepEqual(currentMod.specificityOf('#main .item[data-x="1"] > span'), [1, 2, 1]);
  assert.equal(currentMod.specificityToString([0, 2, 1]), '0,2,1');
  assert.equal(currentMod.compareSpecificity([1, 0, 0], [0, 3, 4]), 1);
  assert.equal(currentMod.compareSpecificity([0, 1, 2], [0, 1, 3]), -1);
  assert.equal(currentMod.compareSpecificity({ id: 0, classAttrPseudo: 2, type: 1 }, [0, 2, 1]), 0);

  assert.equal(currentMod.normalizePseudoElement(':BEFORE'), '::before');
  assert.equal(currentMod.normalizePseudoElement('::part( foo )'), '::part(foo)');
  assert.equal(currentMod.normalizePseudoElement(''), null);
  assert.equal(currentMod.normalizePseudoElement('::before()'), null);
  assert.equal(currentMod.normalizePseudoElement(null), null);

  const root = el('ul', { id: 'list', className: 'menu' });
  const first = el('li', { className: 'item active' });
  const second = el('li', { className: 'item' });
  append(root, first);
  append(root, second);
  assert.equal(currentMod.isElementNode(root), true);
  assert.equal(currentMod.matches(first, 'ul.menu > li.item.active'), true);
  assert.equal(currentMod.matches(second, 'ul.menu > li.item.active'), false);
  assert.equal(currentMod.matches(second, 'ul > li.item:first-child'), false);
  assert.equal(currentMod.matches(first, ':hover', () => ['hover']), true);
  assert.equal(currentMod.matches(first, ':hover', () => []), false);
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
