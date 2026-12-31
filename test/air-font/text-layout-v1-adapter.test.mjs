// M401 TEXT-1: feature-detect adapter for the layout kernel `text-layout-v1`
// slice (5 additive air_layout_text_* exports, linked into the unified core
// dist-v5). The JS oracle path is pinned against the committed parity corpus
// everywhere; the kernel path runs against the committed unified core (or
// AUDIT_LAYOUT_TEXT_V1_WASM when overridden).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import {
  TEXT_LAYOUT_KERNEL_ABI,
  TEXT_LAYOUT_KERNEL_ERROR,
  TextLayoutKernelError,
  hasTextLayoutKernelExports,
  detectTextLayoutKernel,
  createTextLayoutKernel,
  setDefaultTextLayoutKernel,
  getDefaultTextLayoutKernel,
  clearDefaultTextLayoutKernel,
  clusterBoundaries,
  breakOpportunities,
  buildLineBreakProhibitIntervals,
  measureTextRun,
} from '../../src/air-font/text-layout.mjs';
import {
  AUDIT_DIR,
  readCommittedCorpus,
  readCommittedFontBytes,
  makeFixtureProvider,
} from '../air-layout/text-layout-v1-corpus.mjs';
import { decodeFontAsset } from '../../src/air-font/font-asset.mjs';
import {
  CORE_FUNCTION_EXPORT_COUNT_V5,
  CORE_REQUIRED_EXPORTS_V5,
} from '../../src/air-kernel-core/core-loader.mjs';

const DEFAULT_DIST_WASM = path.join(
  AUDIT_DIR,
  'crates',
  'audit-core',
  'dist-v5',
  'audit_core.wasm',
);
const FEATURE_WASM = process.env.AUDIT_LAYOUT_TEXT_V1_WASM || DEFAULT_DIST_WASM;

const TEXT_LAYOUT_EXPORTS = Object.freeze([
  'air_layout_text_abi_version',
  'air_layout_text_cluster_boundaries',
  'air_layout_text_break_opportunities',
  'air_layout_text_kinsoku_intervals',
  'air_layout_text_measure',
]);

function approx(actual, expected, eps, label) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected}, got ${actual}`,
  );
}

function instantiateWasmSync(bytes) {
  const module = new WebAssembly.Module(bytes);
  const instance = new WebAssembly.Instance(module, {});
  return { module, exports: instance.exports };
}

function loadFeatureExports() {
  if (!existsSync(FEATURE_WASM)) return null;
  return instantiateWasmSync(readFileSync(FEATURE_WASM)).exports;
}

function fakeKernelExports(overrides = {}) {
  return {
    memory: { buffer: new ArrayBuffer(64) },
    air_layout_text_abi_version: () => 1,
    air_layout_text_cluster_boundaries: () => 0,
    air_layout_text_break_opportunities: () => 0,
    air_layout_text_kinsoku_intervals: () => 0,
    air_layout_text_measure: () => 0,
    air_layout_session_new: () => 1,
    air_layout_session_free: () => {},
    air_layout_register_font_asset: () => 0,
    air_layout_input_ensure_capacity: () => 0,
    air_layout_input_capacity: () => 0,
    ...overrides,
  };
}

test('M401 feature detection: a binding without the 5 air_layout_text_* exports is detected unavailable and fails closed', () => {
  const { exports: full } = instantiateWasmSync(readFileSync(DEFAULT_DIST_WASM));
  const api = {};
  for (const key of Object.keys(full)) {
    if (!TEXT_LAYOUT_EXPORTS.includes(key)) api[key] = full[key];
  }
  assert.equal(hasTextLayoutKernelExports(api), false);
  assert.equal(hasTextLayoutKernelExports(null), false);
  assert.equal(hasTextLayoutKernelExports({}), false);

  const detected = detectTextLayoutKernel(api);
  assert.equal(detected.available, false);
  assert.equal(detected.reason, 'missing-exports');
  assert.equal(detected.abiVersion, null);
  assert.deepEqual(detected.missing, TEXT_LAYOUT_EXPORTS);
  assert.deepEqual(detected.missingSessionExports, []);

  assert.throws(
    () => createTextLayoutKernel(api),
    (error) => error instanceof TextLayoutKernelError
      && error.code === TEXT_LAYOUT_KERNEL_ERROR.MISSING_EXPORTS
      && error.details.missing.length === TEXT_LAYOUT_EXPORTS.length,
    'a binding without text-layout exports must fail closed when a text-layout kernel is requested',
  );
  assert.throws(
    () => createTextLayoutKernel('not-a-binding'),
    (error) => error instanceof TextLayoutKernelError
      && error.code === TEXT_LAYOUT_KERNEL_ERROR.INVALID_SOURCE,
  );
});

test('M401 feature detection helpers accept exports table, wrapper, instance and options bag', () => {
  const fake = fakeKernelExports();
  assert.equal(hasTextLayoutKernelExports(fake), true);
  assert.equal(hasTextLayoutKernelExports({ exports: fake, memory: fake.memory }), true);
  assert.equal(hasTextLayoutKernelExports({ exports: fake }), true);
  assert.equal(hasTextLayoutKernelExports({ instance: { exports: fake } }), true);
  assert.equal(hasTextLayoutKernelExports({ layoutExports: fake }), true);
  const ok = detectTextLayoutKernel(fake);
  assert.equal(ok.available, true);
  assert.equal(ok.abiVersion, 1);
  assert.deepEqual(ok.missing, []);
  assert.deepEqual(ok.missingSessionExports, []);
  assert.equal(ok.reason, null);

  // Session exports absent: still detectable, but named in missingSessionExports.
  const noSession = fakeKernelExports({
    air_layout_session_new: undefined,
    air_layout_session_free: undefined,
  });
  assert.equal(hasTextLayoutKernelExports(noSession), true);
  assert.deepEqual(detectTextLayoutKernel(noSession).missingSessionExports, [
    'air_layout_session_new',
    'air_layout_session_free',
  ]);

  // Partial surface: the missing export is named.
  const partial = fakeKernelExports();
  delete partial.air_layout_text_measure;
  assert.equal(hasTextLayoutKernelExports(partial), false);
  assert.deepEqual(detectTextLayoutKernel(partial).missing, ['air_layout_text_measure']);
  assert.equal(detectTextLayoutKernel(partial).reason, 'missing-exports');

  // ABI version mismatch.
  const wrongAbi = fakeKernelExports({ air_layout_text_abi_version: () => 2 });
  assert.equal(hasTextLayoutKernelExports(wrongAbi), true, 'presence check does not call wasm');
  const wrongDetected = detectTextLayoutKernel(wrongAbi);
  assert.equal(wrongDetected.available, false);
  assert.equal(wrongDetected.reason, 'abi-version-mismatch');
  assert.equal(wrongDetected.abiVersion, 2);
  assert.throws(
    () => createTextLayoutKernel(wrongAbi),
    (error) => error instanceof TextLayoutKernelError
      && error.code === TEXT_LAYOUT_KERNEL_ERROR.ABI_VERSION_MISMATCH,
  );

  // Memory validation.
  const noMemory = fakeKernelExports({ memory: undefined });
  assert.equal(hasTextLayoutKernelExports(noMemory), true);
  assert.equal(detectTextLayoutKernel(noMemory).reason, 'memory-invalid');
  assert.throws(
    () => createTextLayoutKernel(noMemory),
    (error) => error instanceof TextLayoutKernelError
      && error.code === TEXT_LAYOUT_KERNEL_ERROR.MEMORY_INVALID,
  );
  assert.throws(
    () => createTextLayoutKernel({ exports: fake, memory: { buffer: new ArrayBuffer(8) } }),
    (error) => error instanceof TextLayoutKernelError
      && error.code === TEXT_LAYOUT_KERNEL_ERROR.MEMORY_INVALID,
    'a conflicting memory must fail closed',
  );

  // Invalid arguments on an otherwise valid facade fail closed.
  assert.throws(
    () => createTextLayoutKernel(fake, { fontAssetBytes: new Uint8Array(0) }),
    (error) => error instanceof TextLayoutKernelError
      && error.code === TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
  );
});

test('M401 JS fallback parity: cluster boundaries / break opportunities / kinsoku / measure match the committed corpus', () => {
  const corpus = readCommittedCorpus();
  const asset = decodeFontAsset(readCommittedFontBytes());
  const provider = makeFixtureProvider(asset);

  for (const entry of corpus.graphemeCases) {
    assert.deepEqual(clusterBoundaries(entry.text), entry.boundaries, `grapheme ${JSON.stringify(entry.text)}`);
  }
  assert.deepEqual(clusterBoundaries(''), []);
  // Unavailable detection result selects the JS fallback (never throws).
  assert.deepEqual(
    clusterBoundaries('👨‍👩‍👧x', { textLayoutKernel: detectTextLayoutKernel({}) }),
    [0, 5, 6],
  );

  for (const entry of corpus.breakCases) {
    const result = breakOpportunities(entry.text, { whiteSpace: entry.whiteSpace });
    assert.equal(result.text, entry.normalizedText, `break ${entry.name}: normalizedText`);
    assert.equal(result.preserveSpaces, entry.preserveSpaces, `break ${entry.name}: preserveSpaces`);
    assert.deepEqual(result.opportunities, entry.opportunities, `break ${entry.name}: opportunities`);
  }
  const fallback = breakOpportunities('中。文', { textLayoutKernel: { available: false } });
  assert.deepEqual(fallback.opportunities, [2]);
  assert.throws(
    () => breakOpportunities('a', { textLayoutKernel: 42 }),
    (error) => error instanceof TextLayoutKernelError
      && error.code === TEXT_LAYOUT_KERNEL_ERROR.INVALID_SOURCE,
  );

  const intervals = buildLineBreakProhibitIntervals();
  assert.deepEqual(
    intervals.start.map((iv) => [iv.start, iv.end]),
    corpus.kinsoku.start,
  );
  assert.deepEqual(
    intervals.end.map((iv) => [iv.start, iv.end]),
    corpus.kinsoku.end,
  );

  for (const entry of corpus.measureCases) {
    const input = entry.input;
    const expected = entry.expected;
    const font = { family: 'TextLayoutV1Fixture', sizePx: corpus.fontSizePx, weight: 400, style: 'normal' };
    if (input.tabularNumeric) font.fontVariantNumeric = 'tabular-nums';
    const measured = measureTextRun({
      text: input.text,
      font,
      lineHeightPx: corpus.lineHeightPx,
      letterSpacing: input.letterSpacing,
      wordSpacing: input.wordSpacing,
      whiteSpace: input.whiteSpace,
      metricsProvider: provider,
    });
    assert.equal(measured.text, expected.text, `measure ${entry.name}: text`);
    assert.equal(measured.advances.length, expected.advances.length, `measure ${entry.name}: advance count`);
    for (let i = 0; i < expected.advances.length; i += 1) {
      approx(measured.advances[i], expected.advances[i], 1e-4, `measure ${entry.name}: advance[${i}]`);
    }
    approx(measured.ascent, expected.ascent, 1e-4, `measure ${entry.name}: ascent`);
    approx(measured.descent, expected.descent, 1e-4, `measure ${entry.name}: descent`);
    approx(measured.normalLineHeight, expected.normalLineHeight, 1e-4, `measure ${entry.name}: normalLineHeight`);
    approx(measured.lineAscent, expected.lineAscent, 1e-4, `measure ${entry.name}: lineAscent`);
    approx(measured.lineBoxHeight, expected.lineBoxHeight, 1e-4, `measure ${entry.name}: lineBoxHeight`);
    assert.equal(measured.xHeight, null, `measure ${entry.name}: JS metrics reader has no x-height`);
  }
});

test('M401 kernel path parity against the committed corpus (feature-built wasm)', (t) => {
  const api = loadFeatureExports();
  if (!api) {
    t.skip('text-layout-v1 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features text-layout-v1');
    return;
  }
  assert.equal(hasTextLayoutKernelExports(api), true);
  const detected = detectTextLayoutKernel(api);
  assert.equal(detected.available, true);
  assert.equal(detected.abiVersion, TEXT_LAYOUT_KERNEL_ABI.ABI_VERSION);
  assert.deepEqual(detected.missing, []);
  const names = Object.keys(api);
  assert.equal(names.filter((name) => name.startsWith('air_layout_')).length, 54);
  assert.equal(names.length, CORE_REQUIRED_EXPORTS_V5.length);
  assert.equal(
    names.filter((name) => name !== 'memory').length,
    CORE_FUNCTION_EXPORT_COUNT_V5,
  );

  const corpus = readCommittedCorpus();
  const kernel = createTextLayoutKernel(api, { fontAssetBytes: readCommittedFontBytes() });
  assert.equal(kernel.available, true);
  assert.equal(kernel.abiVersion, 1);
  assert.equal(kernel.fontAssetId, 1);
  assert.equal(kernel.disposed, false);
  try {
    for (const entry of corpus.graphemeCases) {
      assert.deepEqual(
        kernel.clusterBoundaries(entry.text),
        entry.boundaries,
        `kernel grapheme ${JSON.stringify(entry.text)}`,
      );
      assert.deepEqual(
        clusterBoundaries(entry.text, { textLayoutKernel: kernel }),
        entry.boundaries,
        `wired grapheme ${JSON.stringify(entry.text)}`,
      );
    }
    assert.deepEqual(kernel.clusterBoundaries(''), []);
    assert.deepEqual(clusterBoundaries(''), []);

    for (const entry of corpus.breakCases) {
      assert.deepEqual(
        kernel.breakOpportunities(entry.normalizedText, { preserveSpaces: entry.preserveSpaces }),
        entry.opportunities,
        `kernel break ${entry.name}`,
      );
      const wired = breakOpportunities(entry.text, {
        whiteSpace: entry.whiteSpace,
        textLayoutKernel: kernel,
      });
      assert.equal(wired.text, entry.normalizedText, `wired break ${entry.name}: text`);
      assert.equal(wired.preserveSpaces, entry.preserveSpaces, `wired break ${entry.name}: preserveSpaces`);
      assert.deepEqual(wired.opportunities, entry.opportunities, `wired break ${entry.name}: opportunities`);
    }

    for (const [kind, key] of [['start', 'start'], ['end', 'end'], [0, 'start'], [1, 'end']]) {
      const intervals = kernel.kinsokuIntervals(kind);
      assert.deepEqual(
        intervals.map((iv) => [iv.start, iv.end]),
        corpus.kinsoku[key],
        `kernel kinsoku ${String(kind)}`,
      );
    }
    const wiredIntervals = buildLineBreakProhibitIntervals({ textLayoutKernel: kernel });
    assert.deepEqual(
      wiredIntervals.start.map((iv) => [iv.start, iv.end]),
      corpus.kinsoku.start,
    );
    assert.deepEqual(
      wiredIntervals.end.map((iv) => [iv.start, iv.end]),
      corpus.kinsoku.end,
    );

    for (const entry of corpus.measureCases) {
      const input = entry.input;
      const expected = entry.expected;
      const measured = measureTextRun({
        text: input.text,
        font: { sizePx: corpus.fontSizePx },
        lineHeightPx: corpus.lineHeightPx,
        letterSpacing: input.letterSpacing,
        wordSpacing: input.wordSpacing,
        whiteSpace: input.whiteSpace,
        tabularNumeric: input.tabularNumeric,
        textLayoutKernel: kernel,
      });
      assert.equal(measured.text, expected.text, `kernel measure ${entry.name}: text`);
      assert.equal(measured.advances.length, expected.advances.length, `kernel measure ${entry.name}: count`);
      for (let i = 0; i < expected.advances.length; i += 1) {
        approx(measured.advances[i], expected.advances[i], 1e-4, `kernel measure ${entry.name}: advance[${i}]`);
      }
      approx(measured.ascent, expected.ascent, 1e-4, `kernel measure ${entry.name}: ascent`);
      approx(measured.descent, expected.descent, 1e-4, `kernel measure ${entry.name}: descent`);
      approx(measured.normalLineHeight, expected.normalLineHeight, 1e-4, `kernel measure ${entry.name}: normalLineHeight`);
      approx(measured.lineAscent, expected.lineAscent, 1e-4, `kernel measure ${entry.name}: lineAscent`);
      approx(measured.lineBoxHeight, expected.lineBoxHeight, 1e-4, `kernel measure ${entry.name}: lineBoxHeight`);
      assert.equal(measured.xHeight, 7, `kernel measure ${entry.name}: xHeight`);
    }

    // text-transform is applied in JS before the kernel measure call.
    const upper = measureTextRun({
      text: 'ab cd',
      font: { sizePx: corpus.fontSizePx },
      lineHeightPx: corpus.lineHeightPx,
      textTransform: 'uppercase',
      textLayoutKernel: kernel,
    });
    assert.equal(upper.text, 'AB CD');
    assert.equal(upper.advances.length, 5);
  } finally {
    kernel.dispose();
  }
  assert.equal(kernel.disposed, true);
  assert.equal(kernel.available, false);

  // Default-kernel registration routes the oracle entry points through the kernel.
  const defaultKernel = createTextLayoutKernel(api, { fontAssetBytes: readCommittedFontBytes() });
  try {
    assert.equal(getDefaultTextLayoutKernel(), null);
    setDefaultTextLayoutKernel(defaultKernel);
    assert.equal(getDefaultTextLayoutKernel(), defaultKernel);
    assert.deepEqual(breakOpportunities('中。文').opportunities, [2]);
    assert.deepEqual(clusterBoundaries('👨‍👩‍👧x'), [0, 5, 6]);
    assert.deepEqual(
      buildLineBreakProhibitIntervals().start.map((iv) => [iv.start, iv.end]),
      corpus.kinsoku.start,
    );
  } finally {
    clearDefaultTextLayoutKernel();
    defaultKernel.dispose();
  }
  assert.equal(getDefaultTextLayoutKernel(), null);
});

test('M401 kernel facade fails closed on kernel status errors, invalid arguments and disposal', (t) => {
  const api = loadFeatureExports();
  if (!api) {
    t.skip('text-layout-v1 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features text-layout-v1');
    return;
  }
  const kernel = createTextLayoutKernel(api, { fontAssetBytes: readCommittedFontBytes() });
  try {
    // U+2603 SNOWMAN is not in the fixture cmap: MissingGlyph -> status 25.
    assert.throws(
      () => kernel.measure('a\u2603', { fontSizePx: 16, lineHeightPx: 17 }),
      (error) => error instanceof TextLayoutKernelError
        && error.code === TEXT_LAYOUT_KERNEL_ERROR.KERNEL_STATUS
        && error.status === TEXT_LAYOUT_KERNEL_ABI.STATUS.FONT_ADVANCE
        && error.statusName === 'FONT_ADVANCE',
    );
    assert.throws(
      () => kernel.measure('a', { fontSizePx: 0 }),
      (error) => error instanceof TextLayoutKernelError
        && error.code === TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
    );
    assert.throws(
      () => kernel.measure('a', { fontSizePx: 16, whiteSpace: 'bogus' }),
      (error) => error instanceof TextLayoutKernelError
        && error.code === TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
    );
    assert.throws(
      () => kernel.measure('a', { fontSizePx: 16, tabSize: 0 }),
      (error) => error instanceof TextLayoutKernelError
        && error.code === TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
    );
    assert.throws(
      () => kernel.measure('a', { fontSizePx: 16, textTransform: 'uppercase' }),
      (error) => error instanceof TextLayoutKernelError
        && error.code === TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
    );
    // Omitted lineHeightPx = CSS `line-height: normal` (NaN sentinel).
    const normalLineHeight = kernel.measure('a', { fontSizePx: 16 });
    assert.equal(normalLineHeight.advances.length, 1);
    assert.equal(normalLineHeight.lineAscent, null);
    assert.equal(normalLineHeight.lineBoxHeight, null);
    assert.equal(normalLineHeight.xHeight, 7);
    assert.throws(
      () => kernel.kinsokuIntervals('middle'),
      (error) => error instanceof TextLayoutKernelError
        && error.code === TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
    );
    assert.throws(
      () => kernel.breakOpportunities('a', { whiteSpace: 'bogus' }),
      (error) => error instanceof TextLayoutKernelError
        && error.code === TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
    );
  } finally {
    kernel.dispose();
  }
  assert.throws(
    () => kernel.clusterBoundaries('a'),
    (error) => error instanceof TextLayoutKernelError
      && error.code === TEXT_LAYOUT_KERNEL_ERROR.DISPOSED,
  );
  assert.throws(
    () => breakOpportunities('a', { textLayoutKernel: kernel }),
    (error) => error instanceof TextLayoutKernelError
      && error.code === TEXT_LAYOUT_KERNEL_ERROR.DISPOSED,
  );
  kernel.dispose();

  // No font asset: cluster boundaries (pure text) still work; chain-dependent
  // operations fail closed with INVALID_ARGUMENT.
  const noFont = createTextLayoutKernel(api);
  try {
    assert.equal(noFont.fontAssetId, null);
    assert.deepEqual(noFont.clusterBoundaries('中文日本'), [0, 1, 2, 3, 4]);
    assert.throws(
      () => noFont.breakOpportunities('中文日本'),
      (error) => error instanceof TextLayoutKernelError
        && error.code === TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
    );
    assert.throws(
      () => noFont.kinsokuIntervals('start'),
      (error) => error instanceof TextLayoutKernelError
        && error.code === TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
    );
    assert.throws(
      () => noFont.measure('a', { fontSizePx: 16 }),
      (error) => error instanceof TextLayoutKernelError
        && error.code === TEXT_LAYOUT_KERNEL_ERROR.INVALID_ARGUMENT,
    );
  } finally {
    noFont.dispose();
  }

  // Injected font asset id that was never registered -> status 23.
  const unregistered = createTextLayoutKernel(api, { fontAssetId: 7 });
  try {
    assert.throws(
      () => unregistered.breakOpportunities('中文日本'),
      (error) => error instanceof TextLayoutKernelError
        && error.code === TEXT_LAYOUT_KERNEL_ERROR.KERNEL_STATUS
        && error.status === TEXT_LAYOUT_KERNEL_ABI.STATUS.FONT_ASSET_MISSING,
    );
  } finally {
    unregistered.dispose();
  }

  // Injected (foreign) session handle is not freed by dispose().
  const foreign = createTextLayoutKernel(api, { sessionHandle: 0xfffffffe, fontAssetId: 1 });
  assert.throws(
    () => foreign.breakOpportunities('中文日本'),
    (error) => error instanceof TextLayoutKernelError
      && error.code === TEXT_LAYOUT_KERNEL_ERROR.KERNEL_STATUS
      && error.status === TEXT_LAYOUT_KERNEL_ABI.STATUS.INVALID_HANDLE,
  );
  foreign.dispose();
  assert.equal(foreign.handle, 0);
});
