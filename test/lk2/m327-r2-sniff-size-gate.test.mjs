// M327 R3 regressions (review P2-1/P2-2): normalizeTextBundle must not run
// the descriptor sniff (or any size gate) at all, for bundles of any size or
// shape. The canonical legacy path alone decides output, so getter read
// order/counts — including an accessor Symbol.toStringTag, which
// isPlainObject touches — match legacy exactly, at legacy baseline cost.
// isAlreadyNormalizedBundleForMount keeps its size-independent,
// zero-getter-read sniff semantics for explicit callers and the M320 tests.
//
// Teeth: if normalizeTextBundle ever calls the sniff again, the descriptor
// counts below go non-zero, the Symbol.toStringTag log gains reads, and the
// getter logs gain a pre-pass — all three fail this file.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  encodeTextBundle,
  isAlreadyNormalizedBundleForMount,
  normalizeTextBundle,
  textBundleContentKey,
} from '../../src/lk2/frame.mjs';

function textMetrics() {
  return {
    width: 100, ascent: 12, descent: 3, normalLineHeight: 18, xHeight: 7,
    strutAscent: 11, lineAscent: 14, lineBoxHeight: 18,
  };
}

function fontMetrics() {
  return {
    ascent: 12, descent: 3, strutAscent: 11, normalLineHeight: 18, lineAscent: 14,
    lineBoxHeight: 18, primaryNormalLineHeight: 18, primaryLineAscent: 14,
  };
}

function makeAdvances(count) {
  const values = [];
  for (let i = 0; i < count; i += 1) values.push(4 + (i % 5));
  return values;
}

function textEntry(advanceCount, firstLineAdvanceCount = null) {
  const entry = {
    kind: 'text',
    width: 48.5,
    ascent: 12,
    descent: 3,
    normalLineHeight: 18,
    trimWidth: null,
    strutAscent: 11,
    text: 'hello world 123',
    textOffset: 0,
    advances: advanceCount === null ? null : makeAdvances(advanceCount),
    lineAscent: 14,
    lineBoxHeight: 18,
    advanceOnly: false,
    naturalLineHeight: 18,
    firstLine: null,
  };
  if (firstLineAdvanceCount !== null) {
    entry.firstLine = {
      width: 20, ascent: 10, descent: 3, normalLineHeight: 18, trimWidth: null,
      strutAscent: 11, naturalLineHeight: 18, lineAscent: 14, lineBoxHeight: 18,
      advances: makeAdvances(firstLineAdvanceCount),
    };
  }
  return entry;
}

function bundleOf(inline, text = 'hello world 123') {
  return { text, inline, textMetrics: textMetrics(), fontMetrics: fontMetrics(), metricsRev: 3 };
}

// Discriminator for "the descriptor sniff ran": the sniff probes every
// advances element with getOwnPropertyDescriptor, while the legacy path
// reads elements with plain gets and never probes descriptors. Wrap the
// advances array in a counting Proxy to observe which path normalize took.
function countingAdvancesProxy(values) {
  const counts = { descriptor: 0, get: 0 };
  const proxy = new Proxy(values, {
    getOwnPropertyDescriptor(target, prop) {
      counts.descriptor += 1;
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
    get(target, prop, receiver) {
      counts.get += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
  return { proxy, counts };
}

test('M327 R3: normalizeTextBundle takes the legacy path for every canonical shape (no sniff)', () => {
  const cases = [
    ['empty inline null', bundleOf(null, '')],
    ['empty inline array', bundleOf([], '')],
    ['2 advances', bundleOf([textEntry(2)], 'hi')],
    ['4 advances', bundleOf([textEntry(4)], '2:00')],
    ['6 advances', bundleOf([textEntry(6)], 'hello!')],
    ['15 advances', bundleOf([textEntry(15)])],
    ['null advances', bundleOf([textEntry(null)], 'hi')],
    ['two text entries totalling 8 advances', bundleOf([textEntry(4), textEntry(4)], 'hi|there')],
    ['element entry only', bundleOf([{ kind: 'element', nodeId: 7 }], 'hi')],
    ['text + element entry', bundleOf([textEntry(2), { kind: 'element', nodeId: 7 }], 'hi')],
    ['text 2 + firstLine 4', bundleOf([textEntry(2, 4)], 'hi')],
  ];
  for (const [label, bundle] of cases) {
    // Export semantics stay size-independent: the bundle IS already normalized.
    assert.equal(isAlreadyNormalizedBundleForMount(bundle), true, `${label}: export sniff true`);
    const norm = normalizeTextBundle(bundle);
    assert.equal(Object.getPrototypeOf(norm), Object.prototype, `${label}: output is a plain object`);
    assert.deepEqual(Object.keys(norm), ['text', 'inline', 'textMetrics', 'fontMetrics', 'metricsRev'], `${label}: canonical keys`);
    assert.notEqual(norm, bundle, `${label}: output is a fresh bundle`);
    assert.notEqual(norm.textMetrics, bundle.textMetrics, `${label}: textMetrics rebuilt`);
    assert.notEqual(norm.fontMetrics, bundle.fontMetrics, `${label}: fontMetrics rebuilt`);
    if (Array.isArray(bundle.inline)) {
      assert.notEqual(norm.inline, bundle.inline, `${label}: inline rebuilt`);
      for (let i = 0; i < bundle.inline.length; i += 1) {
        assert.notEqual(norm.inline[i], bundle.inline[i], `${label}: inline[${i}] rebuilt`);
      }
    }
    assert.deepEqual(norm, normalizeTextBundle(JSON.parse(JSON.stringify(bundle))), `${label}: output equals data normalize`);
    assert.deepEqual(Array.from(encodeTextBundle(bundle)), Array.from(encodeTextBundle(norm)), `${label}: bytes stable`);
    assert.equal(textBundleContentKey(bundle), textBundleContentKey(norm), `${label}: content key stable`);
  }

  // Path discriminator (small and large): normalize must perform ZERO
  // descriptor probes on the advances array (legacy plain gets only), while
  // the exported sniff still probes each element once.
  for (const advanceCount of [4, 15]) {
    const counted = countingAdvancesProxy(makeAdvances(advanceCount));
    const proxied = bundleOf([textEntry(advanceCount)], '2:00');
    proxied.inline[0].advances = counted.proxy;
    assert.equal(isAlreadyNormalizedBundleForMount(proxied), true, `${advanceCount} advances: export sniff true`);
    assert.equal(counted.counts.descriptor, advanceCount, `${advanceCount} advances: export sniff probes each element`);
    const mid = { ...counted.counts };
    const norm = normalizeTextBundle(proxied);
    assert.equal(counted.counts.descriptor - mid.descriptor, 0, `${advanceCount} advances: normalize performs zero descriptor probes (legacy path)`);
    assert.ok(counted.counts.get - mid.get >= advanceCount, `${advanceCount} advances: legacy path plain-reads each element`);
    assert.deepEqual(norm.inline[0].advances, makeAdvances(advanceCount), `${advanceCount} advances: output correct`);
  }
});

test('M327 R3: getter-backed bundles keep exact legacy read order at any size (no sniff pre-pass)', () => {
  const tracked = (log, tag, props) => {
    const obj = {};
    for (const [key, value] of Object.entries(props)) {
      Object.defineProperty(obj, key, {
        enumerable: true,
        configurable: true,
        get() {
          log.push(`${tag}.${key}`);
          return value;
        },
      });
    }
    return obj;
  };
  const build = (log, advanceCount) => {
    const e0 = tracked(log, 'e0', {
      kind: 'text', width: 48.5, ascent: 12, descent: 3, normalLineHeight: 18, trimWidth: null,
      strutAscent: 11, text: 'hello world 123', textOffset: 0, advances: makeAdvances(advanceCount),
      lineAscent: 14, lineBoxHeight: 18, advanceOnly: false, naturalLineHeight: 18, firstLine: null,
    });
    return tracked(log, 'b', {
      text: 'hello world 123', inline: [e0],
      textMetrics: tracked(log, 'tm', textMetrics()),
      fontMetrics: tracked(log, 'fm', fontMetrics()),
      metricsRev: 3,
    });
  };

  for (const advanceCount of [4, 15]) {
    const sniffLog = [];
    assert.equal(isAlreadyNormalizedBundleForMount(build(sniffLog, advanceCount)), false, `${advanceCount} advances: getter-backed bundle never sniffs true`);
    assert.deepEqual(sniffLog, [], `${advanceCount} advances: exported sniff performs zero getter reads`);

    const normLog = [];
    const norm = normalizeTextBundle(build(normLog, advanceCount));
    const keyLog = [];
    const key = textBundleContentKey(build(keyLog, advanceCount));

    assert.deepEqual(normLog, keyLog, `${advanceCount} advances: getter read sequence matches legacy normalizeTextBundle exactly`);
    const collapsed = normLog.filter((entry, index) => index === 0 || normLog[index - 1] !== entry);
    assert.deepEqual(collapsed, [
      'b.text', 'b.inline',
      'e0.kind', 'e0.width', 'e0.ascent', 'e0.descent', 'e0.normalLineHeight', 'e0.trimWidth',
      'e0.strutAscent', 'e0.text', 'e0.textOffset', 'e0.advances', 'e0.lineAscent',
      'e0.lineBoxHeight', 'e0.advanceOnly', 'e0.naturalLineHeight', 'e0.firstLine',
      'b.metricsRev',
      'b.textMetrics', 'tm.width', 'tm.ascent', 'tm.descent', 'tm.normalLineHeight', 'tm.xHeight',
      'tm.strutAscent', 'tm.lineAscent', 'tm.lineBoxHeight',
      'b.fontMetrics', 'fm.ascent', 'fm.descent', 'fm.strutAscent', 'fm.normalLineHeight',
      'fm.lineAscent', 'fm.lineBoxHeight', 'fm.primaryNormalLineHeight', 'fm.primaryLineAscent',
    ], `${advanceCount} advances: legacy read order preserved`);
    assert.deepEqual(norm, normalizeTextBundle(bundleOf([textEntry(advanceCount)])), `${advanceCount} advances: output equals data normalize`);
    assert.equal(key, textBundleContentKey(bundleOf([textEntry(advanceCount)])), `${advanceCount} advances: content key equals data key`);
  }
});

test('M327 R3: accessor Symbol.toStringTag is read exactly as legacy reads it (once per object, legacy order)', () => {
  // isPlainObject uses Object.prototype.toString, which performs a
  // Get(value, Symbol.toStringTag). Legacy normalize reads bundle tag, then
  // entry tag — anything before legacy (a gate or a sniff pre-pass) would
  // add reads or reorder this log.
  const build = (log, advanceCount) => {
    const bundle = bundleOf([textEntry(advanceCount)]);
    Object.defineProperty(bundle, Symbol.toStringTag, {
      configurable: true,
      get() {
        log.push('b.tag');
        return 'Object';
      },
    });
    Object.defineProperty(bundle.inline[0], Symbol.toStringTag, {
      configurable: true,
      get() {
        log.push('e0.tag');
        return 'Object';
      },
    });
    return bundle;
  };

  for (const advanceCount of [4, 15]) {
    const normLog = [];
    const norm = normalizeTextBundle(build(normLog, advanceCount));
    assert.deepEqual(normLog, ['b.tag', 'e0.tag'], `${advanceCount} advances: normalize tag reads match legacy exactly`);
    assert.deepEqual(norm, normalizeTextBundle(bundleOf([textEntry(advanceCount)])), `${advanceCount} advances: output equals data normalize`);

    const keyLog = [];
    const key = textBundleContentKey(build(keyLog, advanceCount));
    assert.deepEqual(keyLog, ['b.tag', 'e0.tag'], `${advanceCount} advances: content-key tag reads match legacy exactly`);
    assert.equal(key, textBundleContentKey(bundleOf([textEntry(advanceCount)])), `${advanceCount} advances: content key equals data key`);
  }
});

test('M327 R3: accessor advances is invisible to the exported sniff and read once by legacy normalize', () => {
  for (const advanceCount of [4, 15]) {
    const advValue = makeAdvances(advanceCount);
    let reads = 0;
    const entry = textEntry(advanceCount);
    Object.defineProperty(entry, 'advances', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return advValue;
      },
    });
    const bundle = bundleOf([entry]);
    assert.equal(isAlreadyNormalizedBundleForMount(bundle), false, `${advanceCount} advances: accessor advances rejects exported sniff`);
    assert.equal(reads, 0, `${advanceCount} advances: exported sniff performed zero getter reads`);
    const norm = normalizeTextBundle(bundle);
    assert.ok(reads > 0, `${advanceCount} advances: legacy path reads the getter`);
    assert.deepEqual(norm.inline[0].advances, advValue, `${advanceCount} advances: legacy output correct`);
  }
});

test('M327 R3: unknown extra getter is never read by normalize or the exported sniff', () => {
  const bundle = bundleOf([textEntry(4)], '2:00');
  Object.defineProperty(bundle, 'unknownExtra', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('unknown extra getter must never be read');
    },
  });
  assert.equal(isAlreadyNormalizedBundleForMount(bundle), true);
  const norm = normalizeTextBundle(bundle);
  assert.deepEqual(Object.keys(norm), ['text', 'inline', 'textMetrics', 'fontMetrics', 'metricsRev']);
  assert.deepEqual(norm, normalizeTextBundle(bundleOf([textEntry(4)], '2:00')));
});
