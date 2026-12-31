import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { parseTextOverflow } from '../../src/air-contracts/side-records.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_V2_REV1_TEXT_OVERFLOW,
  STYLE_V2_REV1_WORD,
  StyleRecordV2DecodeError,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { el, doc } from './helpers.mjs';

// ADR-030/033: the duplicate JS value parser is retired. `text-overflow`
// keyword normalization lives in the side-records leaf and the style kernel
// cascade; numeric state is the StyleRecord rev1 word-121 enum
// (0 = unset, 1 = clip, 2 = ellipsis). No assertion below calls the retired
// parser; expected values are hand-derived CSS Text 3 §5.2 literals.
const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  ))),
  {},
).exports;
const adapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorProvider = null;
before(() => {
  priorProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => adapter);
});
after(() => {
  setValueCoreAdapterProvider(priorProvider);
});

const VP = { width: 1000, height: 800 };

function resolveTextOverflowDeclarations(entries) {
  const rules = entries.map(([prop, value], index) => ({
    selector: `.c${index}`,
    declarations: { [prop]: value },
  }));
  const harness = createKernelTestHarness(rules);
  const nodes = entries.map((_, index) => el('div', { className: `c${index}` }));
  harness.resolveTree(doc(nodes), { viewport: VP });
  return { harness, nodes };
}

function kernelTextOverflow(harness, node) {
  const row = harness.getStyleRecordV2(node);
  const decoded = decodeStyleRecordV2Strict(row);
  return {
    code: row[STYLE_V2_REV1_WORD.TEXT_OVERFLOW] >>> 0,
    get: harness.getTextOverflow(node),
    decodedCode: decoded.textOverflow,
    decodedKeyword: decoded.textOverflowKeyword,
  };
}

function acceptedState(keyword) {
  return {
    code: STYLE_V2_REV1_TEXT_OVERFLOW[keyword],
    get: keyword,
    decodedCode: STYLE_V2_REV1_TEXT_OVERFLOW[keyword],
    decodedKeyword: keyword,
  };
}

const UNSET_STATE = Object.freeze({
  code: 0,
  get: undefined,
  decodedCode: 0,
  decodedKeyword: null,
});

// ---------------------------------------------------------------------------
// Valid parse: single keyword `clip` / `ellipsis` (CSS Text 3 §5.2 subset).
// ---------------------------------------------------------------------------

test('m945 parseTextOverflow accepts clip and ellipsis', () => {
  assert.equal(parseTextOverflow('clip'), 'clip');
  assert.equal(parseTextOverflow('ellipsis'), 'ellipsis');
});

test('m945 parseTextOverflow is case-insensitive and trims whitespace', () => {
  assert.equal(parseTextOverflow('ELLIPSIS'), 'ellipsis');
  assert.equal(parseTextOverflow('Clip'), 'clip');
  assert.equal(parseTextOverflow('  ellipsis  '), 'ellipsis');
  assert.equal(parseTextOverflow('\tCLIP\n'), 'clip');
  assert.equal(parseTextOverflow(' ellipsis !important'), 'ellipsis');
  assert.equal(parseTextOverflow('clip!important'), 'clip');
});

test('m945 text-overflow enum mirrors the StyleRecord rev1 word-121 table', () => {
  // CSS Text 3 §5.2: `clip` (initial) and `ellipsis`. The style kernel stores
  // them at rev1 word 121 with 0 = unset sentinel, 1 = clip, 2 = ellipsis.
  assert.equal(STYLE_V2_REV1_WORD.TEXT_OVERFLOW, 121);
  assert.deepEqual({ ...STYLE_V2_REV1_TEXT_OVERFLOW }, { clip: 1, ellipsis: 2 });
  assert.equal(Object.isFrozen(STYLE_V2_REV1_TEXT_OVERFLOW), true);
  assert.deepEqual(Object.keys(STYLE_V2_REV1_TEXT_OVERFLOW).sort(), ['clip', 'ellipsis']);

  const { harness, nodes } = resolveTextOverflowDeclarations([['color', 'red']]);
  try {
    assert.deepEqual(kernelTextOverflow(harness, nodes[0]), UNSET_STATE,
      'unset text-overflow leaves word 121 at the 0 sentinel and exposes no keyword');
  } finally {
    harness.dispose();
  }
});

test('m945 text-overflow enum conversion round-trips', () => {
  const encodeRev1 = (keyword) => {
    const row = new Uint32Array(128);
    row[0] = STYLE_RECORD_V2_SCHEMA_REV_V1;
    row[STYLE_V2_REV1_WORD.TEXT_OVERFLOW] = STYLE_V2_REV1_TEXT_OVERFLOW[keyword];
    return row;
  };
  for (const keyword of ['clip', 'ellipsis']) {
    const decoded = decodeStyleRecordV2Strict(encodeRev1(keyword));
    assert.equal(decoded.textOverflow, STYLE_V2_REV1_TEXT_OVERFLOW[keyword]);
    assert.equal(decoded.textOverflowKeyword, keyword);
    assert.equal(decoded.textOverflowKeyword, parseTextOverflow(keyword));
  }

  // The kernel cascade emits the same word-121 codes for declarations.
  const { harness, nodes } = resolveTextOverflowDeclarations([
    ['text-overflow', 'clip'],
    ['text-overflow', 'ellipsis'],
  ]);
  try {
    assert.deepEqual(kernelTextOverflow(harness, nodes[0]), acceptedState('clip'));
    assert.deepEqual(kernelTextOverflow(harness, nodes[1]), acceptedState('ellipsis'));
  } finally {
    harness.dispose();
  }
});

test('m945 text-overflow enum decode fails closed without coercion', () => {
  const encodeRev1Code = (code) => {
    const row = new Uint32Array(128);
    row[0] = STYLE_RECORD_V2_SCHEMA_REV_V1;
    row[STYLE_V2_REV1_WORD.TEXT_OVERFLOW] = code;
    return row;
  };
  for (const bad of [3, 4, 255, 0x80000000, 0xffffffff]) {
    assert.throws(
      () => decodeStyleRecordV2Strict(encodeRev1Code(bad)),
      (error) => error instanceof StyleRecordV2DecodeError
        && error.word === STYLE_V2_REV1_WORD.TEXT_OVERFLOW
        && error.value === bad,
      `rev1 textOverflow code ${bad} is rejected`,
    );
  }
  // Rev0 records reserve words 120..127 zero: any nonzero word 121 fails closed.
  const rev0 = new Uint32Array(128);
  rev0[STYLE_V2_REV1_WORD.TEXT_OVERFLOW] = STYLE_V2_REV1_TEXT_OVERFLOW.clip;
  assert.throws(() => decodeStyleRecordV2Strict(rev0), StyleRecordV2DecodeError);

  // Non-keyword declaration text never reaches the enum.
  const { harness, nodes } = resolveTextOverflowDeclarations([
    ['text-overflow', 'banana'],
    ['text-overflow', 'clip ellipsis'],
  ]);
  try {
    assert.deepEqual(kernelTextOverflow(harness, nodes[0]), UNSET_STATE);
    assert.deepEqual(kernelTextOverflow(harness, nodes[1]), UNSET_STATE);
  } finally {
    harness.dispose();
  }
});

test('m945 parseTextOverflow serialization round-trips through the leaf normalizer', () => {
  for (const keyword of ['clip', 'ellipsis']) {
    assert.equal(parseTextOverflow(keyword), keyword);
    assert.equal(parseTextOverflow(parseTextOverflow(keyword)), keyword);
  }
  assert.equal(parseTextOverflow(' ELLIPSIS '), 'ellipsis');
  assert.equal(parseTextOverflow('banana'), null);
  assert.equal(parseTextOverflow('clip ellipsis'), null);
  assert.equal(parseTextOverflow(null), null);
});

test('m945 kernel cascade dispatches text-overflow by property name', () => {
  const cases = [
    ['text-overflow', 'ellipsis', acceptedState('ellipsis')],
    ['text-overflow', 'clip', acceptedState('clip')],
    ['textOverflow', ' ELLIPSIS ', acceptedState('ellipsis')],
    ['TEXT-OVERFLOW', 'clip', acceptedState('clip')],
    [' text-overflow ', 'clip', acceptedState('clip')],
    ['overflow', 'ellipsis', UNSET_STATE],
    ['white-space', 'ellipsis', UNSET_STATE],
    ['', 'ellipsis', UNSET_STATE],
    ['null', 'ellipsis', UNSET_STATE],
    ['text-overflow', 'banana', UNSET_STATE],
  ];
  const { harness, nodes } = resolveTextOverflowDeclarations(cases.map(([prop, value]) => [prop, value]));
  try {
    for (let index = 0; index < cases.length; index += 1) {
      const [prop, value, expected] = cases[index];
      assert.deepEqual(
        kernelTextOverflow(harness, nodes[index]),
        expected,
        `declaration ${JSON.stringify(prop)}: ${JSON.stringify(value)}`,
      );
    }
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Invalid values fail closed (null / false), never throw.
// ---------------------------------------------------------------------------

test('m945 parseTextOverflow rejects invalid strings', () => {
  assert.equal(parseTextOverflow('banana'), null);
  assert.equal(parseTextOverflow(''), null);
  assert.equal(parseTextOverflow('   '), null);
  assert.equal(parseTextOverflow('clip ellipsis'), null);
  assert.equal(parseTextOverflow('ellipsis clip'), null);
  assert.equal(parseTextOverflow('ellipsis,clip'), null);
  assert.equal(parseTextOverflow('ellipsis nowrap'), null);
  assert.equal(parseTextOverflow('"ellipsis"'), null);
  assert.equal(parseTextOverflow('ellipsis;'), null);
  assert.equal(parseTextOverflow('inherit'), null);
  assert.equal(parseTextOverflow('initial'), null);
  assert.equal(parseTextOverflow('unset'), null);
  assert.equal(parseTextOverflow('e\u0000llipsis'), null);
});

test('m945 parseTextOverflow rejects non-strings without throwing', () => {
  assert.equal(parseTextOverflow(null), null);
  assert.equal(parseTextOverflow(undefined), null);
  assert.equal(parseTextOverflow(0), null);
  assert.equal(parseTextOverflow(1), null);
  assert.equal(parseTextOverflow(true), null);
  assert.equal(parseTextOverflow(NaN), null);
  assert.equal(parseTextOverflow({}), null);
  assert.equal(parseTextOverflow([]), null);
  assert.equal(parseTextOverflow(Symbol('ellipsis')), null);
  assert.equal(parseTextOverflow(() => 'ellipsis'), null);
  // Hostile getters / proxies never throw out of the parser.
  const hostile = {};
  Object.defineProperty(hostile, 'textOverflow', {
    get() { throw new Error('boom'); },
  });
  Object.defineProperty(hostile, 'toString', {
    get() { throw new Error('boom'); },
  });
  assert.equal(parseTextOverflow(hostile), null);
  const proxy = new Proxy({}, {
    get() { throw new Error('boom'); },
  });
  assert.equal(parseTextOverflow(proxy), null);
  // Huge strings fail closed instead of scanning unbounded input.
  assert.equal(parseTextOverflow('ellipsis' + 'x'.repeat(8192)), null);
  assert.equal(parseTextOverflow('x'.repeat(8192)), null);
});

test('m945 keyword grammar accepts only clip/ellipsis in the leaf and the kernel', () => {
  for (const text of ['clip', 'ellipsis', ' ELLIPSIS ']) {
    assert.notEqual(parseTextOverflow(text), null, `leaf accepts ${JSON.stringify(text)}`);
  }
  for (const text of ['banana', 'clip ellipsis', '', null, NaN, Symbol('x')]) {
    assert.equal(parseTextOverflow(text), null, `leaf rejects ${String(text)}`);
  }

  const { harness, nodes } = resolveTextOverflowDeclarations([
    ['text-overflow', 'clip'],
    ['text-overflow', 'ellipsis'],
    ['text-overflow', ' ELLIPSIS '],
    ['text-overflow', 'banana'],
    ['text-overflow', 'clip ellipsis'],
    ['text-overflow', ''],
    ['text-overflow', null],
    ['text-overflow', NaN],
  ]);
  try {
    assert.deepEqual(kernelTextOverflow(harness, nodes[0]), acceptedState('clip'));
    assert.deepEqual(kernelTextOverflow(harness, nodes[1]), acceptedState('ellipsis'));
    assert.deepEqual(kernelTextOverflow(harness, nodes[2]), acceptedState('ellipsis'));
    for (let index = 3; index < nodes.length; index += 1) {
      assert.deepEqual(kernelTextOverflow(harness, nodes[index]), UNSET_STATE,
        `kernel rejects invalid declaration ${index}`);
    }
  } finally {
    harness.dispose();
  }
});

test('m945 kernel property-name validation matches the side-table validator shape', () => {
  const { harness, nodes } = resolveTextOverflowDeclarations([
    ['text-overflow', 'ellipsis'],
    ['text-overflow', 'clip'],
    ['textOverflow', 'ellipsis'],
    ['text-overflow', 'banana'],
    ['overflow', 'hidden'],
    ['text-overflow', undefined],
  ]);
  try {
    assert.deepEqual(kernelTextOverflow(harness, nodes[0]), acceptedState('ellipsis'));
    assert.deepEqual(kernelTextOverflow(harness, nodes[1]), acceptedState('clip'));
    assert.deepEqual(kernelTextOverflow(harness, nodes[2]), acceptedState('ellipsis'));
    for (let index = 3; index < nodes.length; index += 1) {
      assert.deepEqual(kernelTextOverflow(harness, nodes[index]), UNSET_STATE,
        `declaration ${index} is not a valid text-overflow keyword`);
    }
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Kernel integration: the style kernel cascade parses text-overflow with the
// same keyword grammar and fails invalid declarations closed (word 121 stays
// 0 and getTextOverflow() is undefined); the side-records leaf parser stays
// the strict gate on the resolved keyword.
// ---------------------------------------------------------------------------

test('m945 kernel row carries text-overflow for leaf-side validation', () => {
  const r = createKernelTestHarness([
    { selector: '.good', declarations: { textOverflow: 'ellipsis' } },
    { selector: '.clip', declarations: { 'text-overflow': 'clip' } },
    { selector: '.bad', declarations: { textOverflow: 'banana' } },
    { selector: '.upper', declarations: { textOverflow: ' ELLIPSIS ' } },
    { selector: '.two', declarations: { textOverflow: 'clip ellipsis' } },
    { selector: '.mix', declarations: { textOverflow: 'banana', 'text-overflow': 'ellipsis' } },
  ]);
  try {
    const good = el('div', { className: 'good' });
    const clip = el('div', { className: 'clip' });
    const bad = el('div', { className: 'bad' });
    const upper = el('div', { className: 'upper' });
    const two = el('div', { className: 'two' });
    const mix = el('div', { className: 'mix' });
    r.resolveTree(doc([good, clip, bad, upper, two, mix]), { viewport: VP });

    // Accepted keywords (camelCase and kebab-case declarations both normalize
    // to the kebab longhand) resolve to the normalized engine keyword.
    assert.equal(r.getTextOverflow(good), 'ellipsis');
    assert.equal(parseTextOverflow(r.getTextOverflow(good)), 'ellipsis');
    assert.equal(decodeStyleRecordV2Strict(r.getStyleRecordV2(good)).textOverflowKeyword, 'ellipsis');
    assert.equal(r.getStyleRecordV2(good)[121], STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis);

    assert.equal(r.getTextOverflow(clip), 'clip');
    assert.equal(parseTextOverflow(r.getTextOverflow(clip)), 'clip');
    assert.equal(decodeStyleRecordV2Strict(r.getStyleRecordV2(clip)).textOverflowKeyword, 'clip');
    assert.equal(r.getStyleRecordV2(clip)[121], STYLE_V2_REV1_TEXT_OVERFLOW.clip);

    // Mixed valid+invalid declarations: the later (winning) kebab declaration
    // is the one that survives the cascade and validates.
    assert.equal(r.getTextOverflow(mix), 'ellipsis');
    assert.equal(parseTextOverflow(r.getTextOverflow(mix)), 'ellipsis');

    // Invalid / out-of-subset values fail closed at cascade time: word 121
    // stays 0 and no keyword is exposed; the leaf grammar also rejects the
    // raw strings.
    assert.equal(r.getTextOverflow(bad), undefined);
    assert.equal(r.getStyleRecordV2(bad)[121], 0, 'invalid text-overflow leaves word 121 at initial 0');
    assert.deepEqual(kernelTextOverflow(r, bad), UNSET_STATE);
    assert.equal(parseTextOverflow('banana'), null);
    assert.equal(parseTextOverflow('clip ellipsis'), null);

    assert.equal(r.getTextOverflow(two), undefined);
    assert.equal(r.getStyleRecordV2(two)[121], 0, 'two-keyword form leaves word 121 at initial 0');
    assert.deepEqual(kernelTextOverflow(r, two), UNSET_STATE);
    assert.equal(parseTextOverflow('clip ellipsis'), null);
  } finally {
    r.dispose();
  }
});

test('m945 kernel upper-case declaration normalizes through the parser', () => {
  const r = createKernelTestHarness([
    { selector: '.upper', declarations: { textOverflow: ' ELLIPSIS ' } },
  ]);
  try {
    const upper = el('div', { className: 'upper' });
    r.resolveTree(doc([upper]), { viewport: VP });
    const raw = r.getTextOverflow(upper);
    assert.equal(raw, 'ellipsis');
    assert.equal(parseTextOverflow(raw), 'ellipsis');
    assert.equal(r.getStyleRecordV2(upper)[121], STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis);
    assert.equal(decodeStyleRecordV2Strict(r.getStyleRecordV2(upper)).textOverflowKeyword, 'ellipsis');
  } finally {
    r.dispose();
  }
});
