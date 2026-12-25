// M327 regressions: the M320 already-normalized bundle sniff must never read
// accessor-backed fields. Getter-backed inputs must bail out to the legacy
// normalize path with zero pre-reads, so normalizeTextBundle and
// textBundleContentKey observe the exact same getter read order and counts.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  encodeTextBundle,
  isAlreadyNormalizedBundleForMount,
  normalizeTextBundle,
  textBundleContentKey,
} from '../../src/lk2/frame.mjs';

function canonicalBundle() {
  return {
    text: 'hi|there:1',
    inline: [
      {
        kind: 'text',
        width: 48.5,
        ascent: 12,
        descent: 3,
        normalLineHeight: 18,
        trimWidth: null,
        strutAscent: 11,
        text: 'hi',
        textOffset: 4,
        advances: [8, 8],
        lineAscent: 14,
        lineBoxHeight: 18,
        advanceOnly: false,
        naturalLineHeight: 18,
        firstLine: {
          width: 20,
          ascent: 10,
          descent: 3,
          normalLineHeight: 18,
          trimWidth: null,
          strutAscent: 11,
          naturalLineHeight: 18,
          lineAscent: 14,
          lineBoxHeight: 18,
          advances: [4, 5],
        },
      },
      { kind: 'element', nodeId: 7 },
    ],
    textMetrics: {
      width: 80,
      ascent: 12,
      descent: 3,
      normalLineHeight: 18,
      xHeight: 7,
      strutAscent: 11,
      lineAscent: 14,
      lineBoxHeight: 18,
    },
    fontMetrics: {
      ascent: 12,
      descent: 3,
      strutAscent: 11,
      normalLineHeight: 18,
      lineAscent: 14,
      lineBoxHeight: 18,
      primaryNormalLineHeight: 18,
      primaryLineAscent: 14,
    },
    metricsRev: 7,
  };
}

function fieldPaths() {
  const base = canonicalBundle();
  const paths = [];
  for (const key of Object.keys(base)) paths.push([key]);
  for (const key of Object.keys(base.inline[0])) paths.push(['inline', 0, key]);
  for (const key of Object.keys(base.inline[0].firstLine)) paths.push(['inline', 0, 'firstLine', key]);
  for (const key of Object.keys(base.inline[1])) paths.push(['inline', 1, key]);
  for (const key of Object.keys(base.textMetrics)) paths.push(['textMetrics', key]);
  for (const key of Object.keys(base.fontMetrics)) paths.push(['fontMetrics', key]);
  paths.push(['inline', '0']);
  paths.push(['inline', '1']);
  paths.push(['inline', 0, 'advances', '0']);
  paths.push(['inline', 0, 'advances', '1']);
  paths.push(['inline', 0, 'firstLine', 'advances', '0']);
  paths.push(['inline', 0, 'firstLine', 'advances', '1']);
  return paths;
}

function makeGetterBundle(path, log) {
  const bundle = canonicalBundle();
  let parent = bundle;
  for (let i = 0; i < path.length - 1; i += 1) {
    const segment = path[i];
    parent = Array.isArray(parent) ? parent[Number(segment)] : parent[segment];
  }
  const key = path[path.length - 1];
  const value = Array.isArray(parent) ? parent[Number(key)] : parent[key];
  Object.defineProperty(parent, key, {
    enumerable: true,
    configurable: true,
    get() {
      log.push(path.join('.'));
      return value;
    },
  });
  return bundle;
}

function collapseRepeatedReads(log) {
  return log.filter((entry, index) => index === 0 || log[index - 1] !== entry);
}

test('M327: bundle sniff never invokes getters and rejects accessor-backed fields without pre-reads', () => {
  const plainNorm = normalizeTextBundle(canonicalBundle());
  const plainBytes = Array.from(encodeTextBundle(canonicalBundle()));
  const plainKey = textBundleContentKey(canonicalBundle());
  const paths = fieldPaths();
  assert.ok(paths.length >= 50, 'covers every canonical bundle field and container slot');

  for (const path of paths) {
    const label = path.join('.');

    const sniffLog = [];
    const sniffCandidate = makeGetterBundle(path, sniffLog);
    assert.equal(
      isAlreadyNormalizedBundleForMount(sniffCandidate),
      false,
      `${label}: accessor-backed bundle must not sniff as already normalized`,
    );
    assert.deepEqual(sniffLog, [], `${label}: sniff must not read accessor-backed fields`);

    const normLog = [];
    let norm;
    assert.doesNotThrow(() => {
      norm = normalizeTextBundle(makeGetterBundle(path, normLog));
    }, `${label}: canonical path must normalize`);
    assert.deepEqual(norm, plainNorm, `${label}: accessor-backed normalize must equal data normalize`);

    const keyLog = [];
    assert.equal(
      textBundleContentKey(makeGetterBundle(path, keyLog)),
      plainKey,
      `${label}: getter-backed content key must equal data key`,
    );
    assert.ok(normLog.length > 0, `${label}: legacy normalize read the tracked getter`);
    assert.deepEqual(normLog, keyLog, `${label}: getter read sequence matches legacy normalizeTextBundle exactly`);

    const bytesLog = [];
    assert.deepEqual(
      Array.from(encodeTextBundle(makeGetterBundle(path, bytesLog))),
      plainBytes,
      `${label}: encode bytes must stay canonical`,
    );
  }
});

test('M327: fully getter-backed canonical bundle has exact legacy read order and counts', () => {
  const expectedOrder = [
    'b.text', 'b.inline',
    'e0.kind', 'e0.width', 'e0.ascent', 'e0.descent', 'e0.normalLineHeight',
    'e0.trimWidth', 'e0.strutAscent', 'e0.text', 'e0.textOffset', 'e0.advances',
    'e0.lineAscent', 'e0.lineBoxHeight', 'e0.advanceOnly', 'e0.naturalLineHeight', 'e0.firstLine',
    'fl.width', 'fl.ascent', 'fl.descent', 'fl.normalLineHeight', 'fl.trimWidth',
    'fl.strutAscent', 'fl.naturalLineHeight', 'fl.lineAscent', 'fl.lineBoxHeight', 'fl.advances',
    'e1.kind', 'e1.nodeId',
    'b.metricsRev',
    'b.textMetrics', 'tm.width', 'tm.ascent', 'tm.descent', 'tm.normalLineHeight',
    'tm.xHeight', 'tm.strutAscent', 'tm.lineAscent', 'tm.lineBoxHeight',
    'b.fontMetrics', 'fm.ascent', 'fm.descent', 'fm.strutAscent', 'fm.normalLineHeight',
    'fm.lineAscent', 'fm.lineBoxHeight', 'fm.primaryNormalLineHeight', 'fm.primaryLineAscent',
  ];

  const buildTracked = (log) => {
    const tracked = (tag, props) => {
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
    const fl = tracked('fl', {
      width: 20, ascent: 10, descent: 3, normalLineHeight: 18, trimWidth: null,
      strutAscent: 11, naturalLineHeight: 18, lineAscent: 14, lineBoxHeight: 18, advances: [4, 5],
    });
    const e0 = tracked('e0', {
      kind: 'text', width: 48.5, ascent: 12, descent: 3, normalLineHeight: 18, trimWidth: null,
      strutAscent: 11, text: 'hi', textOffset: 4, advances: [8, 8], lineAscent: 14, lineBoxHeight: 18,
      advanceOnly: false, naturalLineHeight: 18, firstLine: fl,
    });
    const e1 = tracked('e1', { kind: 'element', nodeId: 7 });
    const tm = tracked('tm', {
      width: 80, ascent: 12, descent: 3, normalLineHeight: 18, xHeight: 7,
      strutAscent: 11, lineAscent: 14, lineBoxHeight: 18,
    });
    const fm = tracked('fm', {
      ascent: 12, descent: 3, strutAscent: 11, normalLineHeight: 18,
      lineAscent: 14, lineBoxHeight: 18, primaryNormalLineHeight: 18, primaryLineAscent: 14,
    });
    return tracked('b', { text: 'hi|there:1', inline: [e0, e1], textMetrics: tm, fontMetrics: fm, metricsRev: 7 });
  };

  const sniffLog = [];
  assert.equal(isAlreadyNormalizedBundleForMount(buildTracked(sniffLog)), false);
  assert.deepEqual(sniffLog, [], 'sniff must not touch any getter');

  const normLog = [];
  const norm = normalizeTextBundle(buildTracked(normLog));
  const keyLog = [];
  const key = textBundleContentKey(buildTracked(keyLog));

  assert.deepEqual(normLog, keyLog, 'getter read sequence matches between normalizeTextBundle and textBundleContentKey');
  assert.deepEqual(collapseRepeatedReads(normLog), expectedOrder, 'legacy read order is preserved');
  assert.equal(normLog.length, expectedOrder.length * 2, 'each defined getter field is read exactly twice');
  assert.deepEqual(norm, normalizeTextBundle(canonicalBundle()));
  assert.equal(key, textBundleContentKey(canonicalBundle()));
});

test('M327: data-property canonical bundles still take the sniff fast path', () => {
  const plain = canonicalBundle();
  assert.equal(isAlreadyNormalizedBundleForMount(plain), true, 'positive control: canonical data bundle sniffs true');

  const withExtraGetter = canonicalBundle();
  Object.defineProperty(withExtraGetter, 'unknownExtra', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('unknown extra getter must never be read');
    },
  });
  assert.equal(isAlreadyNormalizedBundleForMount(withExtraGetter), true);
  const norm = normalizeTextBundle(withExtraGetter);
  assert.deepEqual(norm, normalizeTextBundle(canonicalBundle()));
  assert.notEqual(norm, withExtraGetter);
  assert.deepEqual(Object.keys(norm), ['text', 'inline', 'textMetrics', 'fontMetrics', 'metricsRev']);
  assert.deepEqual(Array.from(encodeTextBundle(withExtraGetter)), Array.from(encodeTextBundle(canonicalBundle())));
  assert.equal(textBundleContentKey(withExtraGetter), textBundleContentKey(canonicalBundle()));
});

test('M327: sniff does not invoke throwing getters; canonical path hits them in legacy order', () => {
  const throwingText = {};
  Object.defineProperty(throwingText, 'text', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('text getter exploded');
    },
  });
  assert.equal(isAlreadyNormalizedBundleForMount(throwingText), false);
  assert.throws(() => normalizeTextBundle(throwingText), /text getter exploded/);
  assert.throws(() => textBundleContentKey(throwingText), /text getter exploded/);

  const throwingWidth = canonicalBundle();
  Object.defineProperty(throwingWidth.inline[0], 'width', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('entry width getter exploded');
    },
  });
  assert.equal(isAlreadyNormalizedBundleForMount(throwingWidth), false);
  assert.throws(() => normalizeTextBundle(throwingWidth), /entry width getter exploded/);
  assert.throws(() => textBundleContentKey(throwingWidth), /entry width getter exploded/);
});
