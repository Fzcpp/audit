// M320 R3 regressions for the m320-rev-r2 P2 findings:
// 1) inline `first_line` snake_case alias must not be silently dropped by the
//    bundle sniff fast path (normalizeInlineEntry accepts the alias via pick);
//    an invalid alias must keep base's error contract.
// 2) u32 fields (metricsRev, inline textOffset) with value -0 must normalize
//    to 0 exactly like base assertU32 (>>> 0), never leak -0.
// 3) a raw style object with an accessor property must miss the content memo
//    (non-idempotent getters are read twice by normalizeStyle, once by the
//    memo key) and follow the canonical path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createAuditKernelSessionSync,
} from '../../kernel/session.mjs';
import {
  encodeTextBundle,
  isAlreadyNormalizedBundleForMount,
  normalizeStyle,
  normalizeTextBundle,
  textBundleContentKey,
} from '../../src/lk2/frame.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(TEST_DIR, '..', '..', 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

async function freshSession() {
  const instance = await WebAssembly.instantiate(readFileSync(WASM_PATH));
  return createAuditKernelSessionSync(instance.instance.exports);
}

function baseBundle() {
  const syn = createSyntheticAdvanceTable({ fontSizePx: 20, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11 });
  return syn.textBundle('2:00', { fontSize: 20, lineHeight: 24 });
}

const ALIAS_FIRST_LINE = {
  width: 10, ascent: 8, descent: 2, normalLineHeight: null, trimWidth: null,
  strutAscent: 8, naturalLineHeight: null, lineAscent: 8, lineBoxHeight: 10,
  advances: [9.5, 4.5],
};

test('M320-R3: inline first_line alias is not dropped by the sniff fast path', () => {
  const bundle = baseBundle();
  const entry = { ...bundle.inline[0], first_line: ALIAS_FIRST_LINE };
  delete entry.firstLine;
  const aliased = { ...bundle, inline: [entry] };

  assert.equal(bundle.inline[0].firstLine, undefined);
  assert.equal(isAlreadyNormalizedBundleForMount(aliased), false,
    'bundle carrying only the first_line alias must take the canonical path');
  const norm = normalizeTextBundle(aliased);
  assert.deepEqual(norm.inline[0].firstLine, ALIAS_FIRST_LINE,
    'alias must normalize into a full firstLine object (base semantics)');
  const baseExpected = normalizeTextBundle({
    ...bundle,
    inline: [{ ...bundle.inline[0], firstLine: ALIAS_FIRST_LINE }],
  });
  assert.deepEqual(norm, baseExpected);
  assert.equal(textBundleContentKey(norm), textBundleContentKey(baseExpected));
  assert.deepEqual(Array.from(encodeTextBundle(norm)), Array.from(encodeTextBundle(baseExpected)));
  assert.deepEqual(norm.inline[0].advances, bundle.inline[0].advances);
});

test('M320-R3: own firstLine undefined + valid first_line alias resolves the alias', () => {
  const bundle = baseBundle();
  const aliased = {
    ...bundle,
    inline: [{ ...bundle.inline[0], firstLine: undefined, first_line: ALIAS_FIRST_LINE }],
  };
  assert.equal(isAlreadyNormalizedBundleForMount(aliased), false,
    'pick skips undefined firstLine and reads the alias in base');
  const norm = normalizeTextBundle(aliased);
  assert.deepEqual(norm.inline[0].firstLine, ALIAS_FIRST_LINE);
});

test('M320-R3: invalid first_line alias keeps base error contract', () => {
  const bundle = baseBundle();
  const aliased = { ...bundle, inline: [{ ...bundle.inline[0], first_line: 5 }] };
  delete aliased.inline[0].firstLine;
  assert.equal(isAlreadyNormalizedBundleForMount(aliased), false);
  assert.throws(
    () => normalizeTextBundle(aliased),
    (err) => err.message.includes('inline[0].firstLine: expected object or null'),
    'invalid alias must throw the canonical firstLine error, not be dropped',
  );
});

test('M320-R3: -0 u32 fields normalize to 0 (metricsRev / textOffset)', () => {
  const bundle = baseBundle();
  // metricsRev: -0
  const revBundle = { ...bundle, metricsRev: -0 };
  assert.equal(isAlreadyNormalizedBundleForMount(revBundle), false,
    '-0 metricsRev must not pass the sniff (base normalizes via >>> 0)');
  const revNorm = normalizeTextBundle(revBundle);
  assert.equal(Object.is(revNorm.metricsRev, -0), false);
  assert.equal(revNorm.metricsRev, 0);
  assert.deepEqual(revNorm, { ...revNorm, metricsRev: 0 });
  const zeroRev = normalizeTextBundle({ ...bundle, metricsRev: 0 });
  assert.deepEqual(revNorm, zeroRev);
  assert.equal(textBundleContentKey(revNorm), textBundleContentKey(zeroRev));
  assert.deepEqual(Array.from(encodeTextBundle(revNorm)), Array.from(encodeTextBundle(zeroRev)));

  // inline textOffset: -0
  const offBundle = { ...bundle, inline: [{ ...bundle.inline[0], textOffset: -0 }] };
  assert.equal(isAlreadyNormalizedBundleForMount(offBundle), false,
    '-0 textOffset must not pass the sniff');
  const offNorm = normalizeTextBundle(offBundle);
  assert.equal(Object.is(offNorm.inline[0].textOffset, -0), false);
  assert.equal(offNorm.inline[0].textOffset, 0);
  const zeroOff = normalizeTextBundle({ ...bundle, inline: [{ ...bundle.inline[0], textOffset: 0 }] });
  assert.deepEqual(offNorm, zeroOff);
  assert.equal(textBundleContentKey(offNorm), textBundleContentKey(zeroOff));
  assert.deepEqual(Array.from(encodeTextBundle(offNorm)), Array.from(encodeTextBundle(zeroOff)));
});

test('M320-R3: non-idempotent getter style misses the memo and matches canonical semantics', async () => {
  const session = await freshSession();
  try {
    // warm the raw-key memo for { width: '10px' } that the getter's first read produces
    const memoSizeBefore = session._styleMemoByRawKey.size;
    const warm = session._registerStyle({ width: '10px' });
    assert.equal(session._styleMemoByRawKey.size, memoSizeBefore + 1);

    let reads = 0;
    const getterStyle = {};
    Object.defineProperty(getterStyle, 'width', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return reads === 1 ? '10px' : '99px';
      },
    });

    const r = session._registerStyle(getterStyle);
    // base: normalizeStyle reads the getter twice (.filter + loop body), so the
    // second read ('99px') is what gets normalized and registered.
    assert.deepEqual(r.style, { width: '99px' }, 'accessor style must normalize via the canonical path');
    assert.deepEqual(r.style, normalizeStyle({ width: '99px' }));
    assert.notEqual(r.id, warm.id, 'first-read value must not hit the {width:10px} memo entry');
    assert.equal(reads, 2, 'canonical path reads the getter twice; memo path must not intercept');

    // subsequent plain {width:'99px'} must reuse the getter-registered style
    const plain = session._registerStyle({ width: '99px' });
    assert.equal(plain.id, r.id);
    assert.equal(plain.isNew, false);
  } finally {
    session.disposeAll();
  }
});

test('M320-R3: accessor descriptor on any own key misses the memo (setter-only / mixed)', async () => {
  const session = await freshSession();
  try {
    const warm = session._registerStyle({ width: '10px', color: 'red' });

    // accessor on an unrelated key, plain data elsewhere matching warm content
    let n = 0;
    const obj = { width: '10px' };
    Object.defineProperty(obj, 'color', {
      enumerable: true,
      configurable: true,
      get() {
        n += 1;
        return n === 1 ? 'red' : 'blue';
      },
    });
    const r = session._registerStyle(obj);
    assert.deepEqual(r.style, normalizeStyle({ width: '10px', color: 'blue' }));
    assert.notEqual(r.id, warm.id, 'accessor-bearing object must never memo-hit');
  } finally {
    session.disposeAll();
  }
});
