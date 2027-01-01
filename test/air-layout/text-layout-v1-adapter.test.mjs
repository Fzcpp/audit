// M401 TEXT-1: rust-layout integration for the `text-layout-v1` kernel
// capability. `engine.getTextLayoutCapabilities()` feature-detects the 5
// additive `air_layout_text_*` exports on the resolved layout wasm and
// `engine.createTextLayoutKernel(...)` builds a kernel facade over the same
// exports/memory. The committed unified core (dist) links the text-layout-v1
// slice, so the default binding reports it available; a binding stripped of the
// 5 exports reports unavailable and fails closed on kernel creation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import {
  createRustLayout,
  clearDefaultLayoutWasmExports,
} from '../../src/air-layout/rust-layout.mjs';
import {
  TEXT_LAYOUT_KERNEL_ABI,
  TEXT_LAYOUT_KERNEL_ERROR,
  TextLayoutKernelError,
  hasTextLayoutKernelExports,
} from '../../src/air-font/text-layout.mjs';
import {
  AUDIT_DIR,
  readCommittedCorpus,
  readCommittedFontBytes,
} from './text-layout-v1-corpus.mjs';

const DEFAULT_DIST_WASM = path.join(
  AUDIT_DIR,
  'crates',
  'audit-core',
  'dist',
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

function loadFeatureBytes() {
  if (!existsSync(FEATURE_WASM)) return null;
  return new Uint8Array(readFileSync(FEATURE_WASM));
}

test('M401 rust-layout default dist: unified core exposes text-layout-v1; a binding without the 5 exports reports unavailable and fails closed', () => {
  const bytes = new Uint8Array(readFileSync(DEFAULT_DIST_WASM));
  const engine = createRustLayout({ layoutWasmBytes: bytes });
  try {
    const caps = engine.getCapabilities();
    assert.deepEqual(Object.keys(caps).sort(), ['engine', 'source', 'wasm']);
    assert.equal(caps.wasm.available, true);
    assert.equal(caps.wasm.injected, false);

    const textCaps = engine.getTextLayoutCapabilities();
    assert.equal(textCaps.available, true, 'unified core links the text-layout-v1 slice');
    assert.equal(textCaps.abiVersion, TEXT_LAYOUT_KERNEL_ABI.ABI_VERSION);
    assert.deepEqual(textCaps.missing, []);
    assert.deepEqual(textCaps.missingSessionExports, []);
    assert.equal(textCaps.reason, null);
    assert.equal(textCaps.layoutBindingAvailable, true);

    const kernel = engine.createTextLayoutKernel({ fontAssetBytes: readCommittedFontBytes() });
    try {
      assert.equal(kernel.available, true);
      assert.equal(kernel.abiVersion, 1);
      assert.deepEqual(kernel.clusterBoundaries('中文日本'), [0, 1, 2, 3, 4]);
    } finally {
      kernel.dispose();
    }
    // The engine surface exposes the M401 entry points.
    assert.equal(typeof engine.getTextLayoutCapabilities, 'function');
    assert.equal(typeof engine.createTextLayoutKernel, 'function');
  } finally {
    engine.dispose();
  }

  // Binding stripped of the 5 additive exports: unavailable + fail closed.
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const stripped = {};
  for (const key of Object.keys(instance.exports)) {
    if (!TEXT_LAYOUT_EXPORTS.includes(key)) stripped[key] = instance.exports[key];
  }
  const strippedEngine = createRustLayout({ layoutExports: { exports: stripped, memory: instance.exports.memory } });
  try {
    const textCaps = strippedEngine.getTextLayoutCapabilities();
    assert.equal(textCaps.available, false);
    assert.equal(textCaps.abiVersion, null);
    assert.equal(textCaps.reason, 'missing-exports');
    assert.equal(textCaps.layoutBindingAvailable, true);
    assert.deepEqual(textCaps.missing, TEXT_LAYOUT_EXPORTS);
    assert.deepEqual(textCaps.missingSessionExports, []);
    assert.equal(textCaps.error, undefined);

    assert.throws(
      () => strippedEngine.createTextLayoutKernel({ fontAssetBytes: readCommittedFontBytes() }),
      (error) => error instanceof TextLayoutKernelError
        && error.code === TEXT_LAYOUT_KERNEL_ERROR.MISSING_EXPORTS
        && error.details.missing.length === TEXT_LAYOUT_EXPORTS.length,
    );
  } finally {
    strippedEngine.dispose();
  }
});

test('M401 rust-layout without wasm: getTextLayoutCapabilities reports wasm-unavailable', () => {
  clearDefaultLayoutWasmExports();
  const engine = createRustLayout();
  try {
    const caps = engine.getTextLayoutCapabilities();
    assert.equal(caps.available, false);
    assert.equal(caps.abiVersion, null);
    assert.equal(caps.reason, 'wasm-unavailable');
    assert.deepEqual(caps.missing, TEXT_LAYOUT_EXPORTS);
    assert.throws(
      () => engine.createTextLayoutKernel(),
      (error) => error && error.code === 'AIR_LAYOUT_WASM_REQUIRED',
    );
  } finally {
    engine.dispose();
  }
});

test('M421 rust-layout without wasm: missing ABI error names the unified core air_layout_* exports', () => {
  clearDefaultLayoutWasmExports();
  const engine = createRustLayout();
  try {
    assert.throws(
      () => engine.layoutTree({ nodeType: 1, tagName: 'DIV', childNodes: [] }, { viewport: { width: 100, height: 100 } }),
      (error) => error
        && error.code === 'AIR_LAYOUT_WASM_REQUIRED'
        && error.message === 'rust-layout: unified core air_layout_* ABI exports are required (pass layoutExports / layoutWasmBytes / layoutWasmModule)',
    );
  } finally {
    engine.dispose();
  }
});

test('M401 rust-layout validates the layout binding before exposing a text-layout kernel', () => {
  const instance = new WebAssembly.Instance(
    new WebAssembly.Module(readFileSync(DEFAULT_DIST_WASM)),
    {},
  );
  const exportsTable = {};
  for (const key of Object.keys(instance.exports)) exportsTable[key] = instance.exports[key];
  exportsTable.air_layout_abi_version = () => 3;
  const engine = createRustLayout({ layoutExports: { exports: exportsTable, memory: instance.exports.memory } });
  try {
    const caps = engine.getTextLayoutCapabilities();
    assert.equal(caps.available, false);
    assert.equal(caps.reason, 'layout-binding-unavailable');
    assert.equal(caps.error.code, 'AIR_LAYOUT_ABI_VERSION');
    assert.throws(
      () => engine.createTextLayoutKernel(),
      (error) => error && error.code === 'AIR_LAYOUT_ABI_VERSION',
    );
  } finally {
    engine.dispose();
  }
});

test('M401 rust-layout feature wasm: capability detection and kernel facade drive the committed corpus', (t) => {
  const bytes = loadFeatureBytes();
  if (!bytes) {
    t.skip('text-layout-v1 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features text-layout-v1');
    return;
  }
  const engine = createRustLayout({ layoutWasmBytes: bytes });
  const kernel = engine.createTextLayoutKernel({ fontAssetBytes: readCommittedFontBytes() });
  try {
    const caps = engine.getTextLayoutCapabilities();
    assert.equal(caps.available, true);
    assert.equal(caps.abiVersion, TEXT_LAYOUT_KERNEL_ABI.ABI_VERSION);
    assert.deepEqual(caps.missing, []);
    assert.deepEqual(caps.missingSessionExports, []);
    assert.equal(caps.reason, null);
    assert.equal(caps.layoutBindingAvailable, true);
    assert.equal(hasTextLayoutKernelExports({ exports: kernel.exports, memory: kernel.memory }), true);
    assert.equal(kernel.abiVersion, 1);
    assert.equal(kernel.available, true);

    const corpus = readCommittedCorpus();
    for (const entry of corpus.graphemeCases) {
      assert.deepEqual(
        kernel.clusterBoundaries(entry.text),
        entry.boundaries,
        `grapheme ${JSON.stringify(entry.text)}`,
      );
    }
    for (const entry of corpus.breakCases) {
      assert.deepEqual(
        kernel.breakOpportunities(entry.normalizedText, { preserveSpaces: entry.preserveSpaces }),
        entry.opportunities,
        `break ${entry.name}`,
      );
    }
    assert.deepEqual(
      kernel.kinsokuIntervals('start').map((iv) => [iv.start, iv.end]),
      corpus.kinsoku.start,
    );
    assert.deepEqual(
      kernel.kinsokuIntervals('end').map((iv) => [iv.start, iv.end]),
      corpus.kinsoku.end,
    );
    for (const entry of corpus.measureCases) {
      const input = entry.input;
      const expected = entry.expected;
      const measured = kernel.measure(input.text, {
        fontSizePx: corpus.fontSizePx,
        letterSpacing: input.letterSpacing,
        wordSpacing: input.wordSpacing,
        lineHeightPx: corpus.lineHeightPx,
        whiteSpace: input.whiteSpace,
        textTransform: 'none',
        tabSize: 8,
        applyKerning: true,
        clusterLetterSpacing: true,
        tabularNumeric: input.tabularNumeric,
      });
      assert.equal(measured.advances.length, expected.advances.length, `measure ${entry.name}: count`);
      for (let i = 0; i < expected.advances.length; i += 1) {
        approx(measured.advances[i], expected.advances[i], 1e-4, `measure ${entry.name}: advance[${i}]`);
      }
      approx(measured.ascent, expected.ascent, 1e-4, `measure ${entry.name}: ascent`);
      approx(measured.descent, expected.descent, 1e-4, `measure ${entry.name}: descent`);
      approx(measured.normalLineHeight, expected.normalLineHeight, 1e-4, `measure ${entry.name}: normalLineHeight`);
      approx(measured.lineAscent, expected.lineAscent, 1e-4, `measure ${entry.name}: lineAscent`);
      approx(measured.lineBoxHeight, expected.lineBoxHeight, 1e-4, `measure ${entry.name}: lineBoxHeight`);
      assert.equal(measured.xHeight, 7, `measure ${entry.name}: xHeight`);
    }
  } finally {
    kernel.dispose();
    engine.dispose();
  }
});
