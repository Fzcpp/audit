// M512 TEXT-1: default Rust text-layout kernel consumption in the assembly font
// engine (`createAssemblyFontEngine`) over the committed dist-v5 unified core
// (`crates/audit-core/dist-v5/audit_core.wasm` links the 5 `air_layout_text_*`
// exports + layout session/arena exports).
//
// Locks:
//   1. fontEngine.layoutText / measureText actually invoke the Rust kernel:
//      `air_layout_text_measure` and `air_layout_text_break_opportunities` are
//      called (spied exports table) and the facade registers the primary FAF1
//      bytes via `air_layout_register_font_asset`;
//   2. width / line metrics parity (<= 0.5px) against the unbound JS oracle
//      engine for ASCII words, CJK wrapping at maxWidth, spaces + letter/word
//      spacing, mixed CJK + ASCII, nowrap vs normal;
//   3. an explicit caller-supplied `options.textLayoutKernel` wins;
//   4. a stripped exports table without the text-layout surface keeps the
//      engine working on the unbound JS path (feature-absent fallback only);
//   5. the facade session is released on `fontEngine.dispose()`
//      (`air_layout_session_free` called);
//   6. kernel status errors fail closed as typed TextLayoutKernelError (never a
//      silent fallback to JS layout when the surface is present).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';
import {
  TEXT_LAYOUT_KERNEL_ABI,
  TEXT_LAYOUT_KERNEL_ERROR,
  TextLayoutKernelError,
  createTextLayoutKernel,
  layoutText as rawLayoutText,
} from '../../src/air-font/text-layout.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const FAF1_FIXTURE_URL = new URL(
  '../../crates/audit-layout-kernel/tests/fixtures/text_layout_v1_font.faf1',
  import.meta.url,
);
const CORE_BYTES = new Uint8Array(readFileSync(CORE_WASM_URL));
const FAF1_BYTES = new Uint8Array(readFileSync(FAF1_FIXTURE_URL));
const CORE_MODULE = new WebAssembly.Module(CORE_BYTES);

function instantiateCore() {
  const instance = new WebAssembly.Instance(CORE_MODULE, {});
  return instance.exports;
}

function spyExports(exports, overrides = {}) {
  const calls = {
    textMeasure: 0,
    textBreak: 0,
    sessionNew: 0,
    sessionFree: 0,
    registerFont: 0,
  };
  const spied = {};
  for (const key of Object.keys(exports)) {
    const value = exports[key];
    if (key === 'air_layout_text_measure') {
      spied[key] = (...args) => { calls.textMeasure += 1; return value(...args); };
    } else if (key === 'air_layout_text_break_opportunities') {
      spied[key] = (...args) => { calls.textBreak += 1; return value(...args); };
    } else if (key === 'air_layout_session_new') {
      spied[key] = (...args) => { calls.sessionNew += 1; return value(...args); };
    } else if (key === 'air_layout_session_free') {
      spied[key] = (...args) => { calls.sessionFree += 1; return value(...args); };
    } else if (key === 'air_layout_register_font_asset') {
      spied[key] = (...args) => { calls.registerFont += 1; return value(...args); };
    } else {
      spied[key] = value;
    }
  }
  spied.memory = exports.memory;
  for (const [key, value] of Object.entries(overrides)) spied[key] = value;
  return { exports: spied, calls };
}

function createKernelEngine(overrides = {}) {
  const real = instantiateCore();
  const { exports: spied, calls } = spyExports(real);
  const engine = createAssemblyFontEngine({
    shaperExports: spied,
    fontAsset: FAF1_BYTES,
    fontFamily: 'FixtureSans',
    defaultFontSizePx: 16,
    ...overrides,
  });
  return { engine, calls };
}

function createUnboundEngine() {
  return createAssemblyFontEngine({
    fontAsset: FAF1_BYTES,
    fontFamily: 'FixtureSans',
    defaultFontSizePx: 16,
  });
}

function closeTo(actual, expected, eps, label) {
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected} ± ${eps}, got ${actual}`,
  );
}

// Fixture-covered strings (text_layout_v1_font.faf1 bakes ASCII + 中文字文日本你好
// and CJK punctuation; uncovered code points fail closed by design).
const CJK_WRAP = '中文字文日本你好';
const PARITY_CASES = [
  { name: 'ASCII words (normal)', text: 'alpha beta gamma', style: { whiteSpace: 'normal' } },
  { name: 'ASCII words (nowrap)', text: 'alpha beta gamma', style: { whiteSpace: 'nowrap' } },
  { name: 'spaces + letterSpacing', text: 'alpha beta gamma', style: { whiteSpace: 'nowrap', letterSpacing: 1.5 } },
  { name: 'spaces + wordSpacing', text: 'alpha beta gamma', style: { whiteSpace: 'nowrap', wordSpacing: 3 } },
  { name: 'mixed CJK + ASCII', text: 'Hello 中文字文 mixed 文本 123', style: { whiteSpace: 'normal' } },
  { name: 'CJK wrap at maxWidth', text: CJK_WRAP, style: { whiteSpace: 'normal' }, maxWidth: 50 },
  { name: 'CJK nowrap at maxWidth', text: CJK_WRAP, style: { whiteSpace: 'nowrap' }, maxWidth: 50 },
  { name: 'CJK punctuation kinsoku', text: '中文。文', style: { whiteSpace: 'normal' } },
];

test('M512 dist-v5 core exports the full text-layout-v1 + session/arena surface', () => {
  const ex = instantiateCore();
  for (const name of TEXT_LAYOUT_KERNEL_ABI.FUNCTIONS) {
    assert.equal(typeof ex[name], 'function', `missing ${name} in dist-v5`);
  }
  for (const name of TEXT_LAYOUT_KERNEL_ABI.SESSION_FUNCTIONS) {
    assert.equal(typeof ex[name], 'function', `missing ${name} in dist-v5`);
  }
  assert.equal(ex.air_layout_text_abi_version(), TEXT_LAYOUT_KERNEL_ABI.ABI_VERSION);
});

test('M512 fontEngine layout/measure path consumes the Rust text-layout kernel (real dist-v5)', () => {
  const { engine, calls } = createKernelEngine();
  try {
    const style = { family: 'FixtureSans', sizePx: 16, lineHeight: 20, whiteSpace: 'normal' };
    calls.textMeasure = 0;
    calls.textBreak = 0;
    const measured = engine.measureText('alpha beta gamma', style);
    assert.ok(measured.width > 0, 'measureText produced a positive width');
    assert.ok(calls.textMeasure > 0, 'air_layout_text_measure was called during measureText');
    assert.ok(calls.textBreak > 0, 'air_layout_text_break_opportunities was called during measureText');
    assert.ok(calls.registerFont > 0, 'primary FAF1 bytes registered via air_layout_register_font_asset');
    assert.ok(calls.sessionNew > 0, 'layout session created for the kernel facade');
    assert.equal(engine.getStats().textLayoutKernel, 'unified-core');

    calls.textMeasure = 0;
    calls.textBreak = 0;
    const laid = engine.layoutText({
      text: 'AVAV 中文 abc',
      font: { family: 'FixtureSans', sizePx: 16 },
      whiteSpace: 'nowrap',
      lineHeightPx: 20,
    });
    assert.ok(laid.width > 0, 'layoutText produced a positive width');
    assert.ok(calls.textMeasure > 0, 'air_layout_text_measure was called during layoutText');
    assert.ok(calls.textBreak > 0, 'air_layout_text_break_opportunities was called during layoutText');

    // Wrapped multi-line layout also routes per-line advances through the kernel.
    calls.textMeasure = 0;
    const wrapped = engine.layoutText({
      text: CJK_WRAP,
      font: { family: 'FixtureSans', sizePx: 16 },
      whiteSpace: 'normal',
      maxWidth: 50,
      lineHeightPx: 20,
    });
    assert.ok(wrapped.lines.length > 1, 'CJK text wraps at maxWidth');
    assert.ok(calls.textMeasure >= wrapped.lines.length, 'each wrapped line measured by the kernel');
  } finally {
    engine.dispose();
  }
});

test('M512 kernel-wired fontEngine matches the unbound JS oracle width/line metrics (<= 0.5px)', () => {
  const kernel = createKernelEngine();
  const oracle = createUnboundEngine();
  try {
    assert.equal(oracle.getStats().textLayoutKernel, 'pending', 'unbound engine never resolves a kernel');
    for (const entry of PARITY_CASES) {
      const style = { family: 'FixtureSans', sizePx: 16, lineHeight: 20, ...entry.style };
      const extra = entry.maxWidth !== undefined ? { maxWidth: entry.maxWidth } : undefined;
      const kMeasured = kernel.engine.measureText(entry.text, style, extra);
      const oMeasured = oracle.measureText(entry.text, style, extra);
      closeTo(kMeasured.width, oMeasured.width, 0.5, `${entry.name}: measureText width parity`);
      closeTo(kMeasured.height, oMeasured.height, 0.5, `${entry.name}: measureText height parity`);
      assert.equal(kMeasured.lines.length, oMeasured.lines.length, `${entry.name}: line count parity`);
      assert.ok(kMeasured.height > 0, `${entry.name}: positive height`);
      for (let i = 0; i < kMeasured.lines.length; i += 1) {
        closeTo(kMeasured.lines[i].w, oMeasured.lines[i].w, 0.5, `${entry.name}: line ${i} width parity`);
      }

      const kLaid = kernel.engine.layoutText({
        text: entry.text,
        font: { family: 'FixtureSans', sizePx: 16 },
        lineHeightPx: 20,
        ...entry.style,
        ...(entry.maxWidth !== undefined ? { maxWidth: entry.maxWidth } : {}),
      });
      const oLaid = oracle.layoutText({
        text: entry.text,
        font: { family: 'FixtureSans', sizePx: 16 },
        lineHeightPx: 20,
        ...entry.style,
        ...(entry.maxWidth !== undefined ? { maxWidth: entry.maxWidth } : {}),
      });
      closeTo(kLaid.width, oLaid.width, 0.5, `${entry.name}: layoutText width parity`);
      closeTo(kLaid.height, oLaid.height, 0.5, `${entry.name}: layoutText height parity`);
      assert.equal(kLaid.lines.length, oLaid.lines.length, `${entry.name}: layoutText line count parity`);
      assert.ok(kLaid.height > 0, `${entry.name}: layoutText positive height`);
    }

    // nowrap vs normal: wrapping must differ while single-line width stays identical.
    const wrapStyle = { family: 'FixtureSans', sizePx: 16, lineHeight: 20, whiteSpace: 'normal' };
    const nowrapStyle = { ...wrapStyle, whiteSpace: 'nowrap' };
    const normalM = kernel.engine.measureText(CJK_WRAP, wrapStyle, { maxWidth: 50 });
    const nowrapM = kernel.engine.measureText(CJK_WRAP, nowrapStyle, { maxWidth: 50 });
    assert.ok(normalM.lines.length > nowrapM.lines.length, 'normal wraps into more lines than nowrap');
    assert.equal(nowrapM.lines.length, 1, 'nowrap keeps a single line');
    closeTo(nowrapM.width, kernel.engine.measureText(CJK_WRAP, nowrapStyle).width, 0.5, 'nowrap width independent of maxWidth');
  } finally {
    kernel.engine.dispose();
    oracle.dispose();
  }
});

test('M512 explicit caller-passed options.textLayoutKernel wins over the default facade', () => {
  const real = instantiateCore();
  const { exports: spied, calls } = spyExports(real);
  let callerMeasureCalls = 0;
  let callerBreakCalls = 0;
  const inner = createTextLayoutKernel({ exports: spied, memory: spied.memory }, { fontAssetBytes: FAF1_BYTES });
  const callerFacade = {
    get available() { return inner.available; },
    get disposed() { return inner.disposed; },
    get handle() { return inner.handle; },
    get fontAssetId() { return inner.fontAssetId; },
    measure(text, options) {
      callerMeasureCalls += 1;
      return inner.measure(text, options);
    },
    breakOpportunities(text, options) {
      callerBreakCalls += 1;
      return inner.breakOpportunities(text, options);
    },
    clusterBoundaries(text) { return inner.clusterBoundaries(text); },
    kinsokuIntervals(kind) { return inner.kinsokuIntervals(kind); },
    dispose() { inner.dispose(); },
  };
  const engine = createAssemblyFontEngine({
    shaperExports: spied,
    fontAsset: FAF1_BYTES,
    fontFamily: 'FixtureSans',
    defaultFontSizePx: 16,
    textLayoutKernel: callerFacade,
  });
  try {
    const measured = engine.measureText('alpha beta', { family: 'FixtureSans', sizePx: 16, whiteSpace: 'nowrap' });
    assert.ok(measured.width > 0);
    assert.ok(callerMeasureCalls > 0, 'caller facade measure() was used');
    assert.ok(callerBreakCalls > 0, 'caller facade breakOpportunities() was used');
    assert.equal(engine.getStats().textLayoutKernel, 'caller');
    // The caller facade owns the session; the engine's default facade was never created.
    assert.equal(calls.sessionNew, 1, 'no extra layout session created by the engine');
  } finally {
    engine.dispose();
  }
  // Caller-owned facade is disposed by the engine (same dispose contract as the default facade).
  assert.equal(callerFacade.disposed, true, 'caller facade disposed with the engine');
});

test('M512 stripped exports without air_layout_text_* keep the unbound JS path (no throw)', () => {
  const real = instantiateCore();
  const stripped = {};
  for (const key of Object.keys(real)) {
    if (key.startsWith('air_layout_text_') || key.startsWith('air_layout_session_')
      || key === 'air_layout_register_font_asset') continue;
    stripped[key] = real[key];
  }
  stripped.memory = real.memory;
  assert.equal(typeof stripped.air_layout_text_measure, 'undefined');
  assert.equal(typeof stripped.air_layout_text_abi_version, 'undefined');
  const engine = createAssemblyFontEngine({
    shaperExports: stripped,
    fontAsset: FAF1_BYTES,
    fontFamily: 'FixtureSans',
    defaultFontSizePx: 16,
  });
  try {
    const measured = engine.measureText('alpha beta', { family: 'FixtureSans', sizePx: 16, whiteSpace: 'nowrap' });
    assert.ok(measured.width > 0, 'feature-absent exports keep the JS oracle measurement');
    const laid = engine.layoutText({
      text: 'alpha beta',
      font: { family: 'FixtureSans', sizePx: 16 },
      whiteSpace: 'nowrap',
      lineHeightPx: 20,
    });
    assert.ok(laid.width > 0);
    assert.equal(engine.getStats().textLayoutKernel, 'js-oracle');
  } finally {
    engine.dispose();
  }
});

test('M512 facade session is released on fontEngine.dispose()', () => {
  const { engine, calls } = createKernelEngine();
  engine.measureText('alpha beta', { family: 'FixtureSans', sizePx: 16, whiteSpace: 'nowrap' });
  assert.ok(calls.sessionNew > 0, 'facade session created lazily on first layout');
  assert.equal(calls.sessionFree, 0, 'session still alive before dispose');
  const result = engine.dispose();
  assert.equal(result.disposed, true);
  assert.equal(calls.sessionFree, calls.sessionNew, 'air_layout_session_free called for every created session');
  // Second dispose is idempotent and does not free twice.
  engine.dispose();
  assert.equal(calls.sessionFree, calls.sessionNew, 'no double free on repeated dispose');
});

test('M512 kernel measure failure fails closed typed (no silent JS fallback on dist-v5)', () => {
  const real = instantiateCore();
  const failing = {
    air_layout_text_measure: () => TEXT_LAYOUT_KERNEL_ABI.STATUS.FONT_ADVANCE,
  };
  const { exports: spied } = spyExports(real, failing);
  const engine = createAssemblyFontEngine({
    shaperExports: spied,
    fontAsset: FAF1_BYTES,
    fontFamily: 'FixtureSans',
    defaultFontSizePx: 16,
  });
  try {
    assert.throws(
      () => engine.measureText('alpha beta', { family: 'FixtureSans', sizePx: 16, whiteSpace: 'nowrap' }),
      (error) => error instanceof TextLayoutKernelError
        && error.code === TEXT_LAYOUT_KERNEL_ERROR.KERNEL_STATUS
        && error.status === TEXT_LAYOUT_KERNEL_ABI.STATUS.FONT_ADVANCE,
      'kernel status error propagates as typed TextLayoutKernelError',
    );
  } finally {
    engine.dispose();
  }
});

test('M512 facade creation failure is sticky: every later measure/layout throws the same typed error', () => {
  const real = instantiateCore();
  // Case 1: air_layout_text_abi_version returns 2 (ABI version mismatch).
  const wrongAbi = {};
  for (const key of Object.keys(real)) wrongAbi[key] = real[key];
  wrongAbi.memory = real.memory;
  wrongAbi.air_layout_text_abi_version = () => 2;
  const engine1 = createAssemblyFontEngine({
    shaperExports: wrongAbi,
    fontAsset: FAF1_BYTES,
    fontFamily: 'FixtureSans',
    defaultFontSizePx: 16,
  });
  try {
    let firstError = null;
    for (let call = 0; call < 3; call += 1) {
      let thrown = null;
      try {
        engine1.measureText('alpha beta', { family: 'FixtureSans', sizePx: 16, whiteSpace: 'nowrap' });
      } catch (error) {
        thrown = error;
      }
      assert.ok(thrown instanceof TextLayoutKernelError, `measure call ${call + 1}: expected typed TextLayoutKernelError, got ${thrown ? thrown.name : 'no error'}`);
      assert.equal(thrown.code, TEXT_LAYOUT_KERNEL_ERROR.ABI_VERSION_MISMATCH, `measure call ${call + 1}: ABI mismatch code`);
      if (firstError === null) firstError = thrown;
      else assert.equal(thrown, firstError, `measure call ${call + 1}: same sticky error instance rethrown`);
    }
    assert.throws(
      () => engine1.layoutText({
        text: 'alpha beta',
        font: { family: 'FixtureSans', sizePx: 16 },
        whiteSpace: 'nowrap',
        lineHeightPx: 20,
      }),
      (error) => error === firstError,
      'layoutText after failed creation rethrows the sticky typed error (never a silent JS result)',
    );
    assert.equal(engine1.getStats().textLayoutKernel, 'error', 'stats report the failed kernel init');
  } finally {
    engine1.dispose();
  }

  // Case 2: air_layout_session_new removed (missing session export).
  const noSession = {};
  for (const key of Object.keys(real)) {
    if (key !== 'air_layout_session_new') noSession[key] = real[key];
  }
  noSession.memory = real.memory;
  const engine2 = createAssemblyFontEngine({
    shaperExports: noSession,
    fontAsset: FAF1_BYTES,
    fontFamily: 'FixtureSans',
    defaultFontSizePx: 16,
  });
  try {
    let firstError = null;
    for (let call = 0; call < 3; call += 1) {
      let thrown = null;
      try {
        engine2.measureText('alpha beta', { family: 'FixtureSans', sizePx: 16, whiteSpace: 'nowrap' });
      } catch (error) {
        thrown = error;
      }
      assert.ok(thrown instanceof TextLayoutKernelError, `no-session call ${call + 1}: expected typed TextLayoutKernelError`);
      assert.equal(thrown.code, TEXT_LAYOUT_KERNEL_ERROR.MISSING_EXPORTS, `no-session call ${call + 1}: missing exports code`);
      if (firstError === null) firstError = thrown;
      else assert.equal(thrown, firstError, `no-session call ${call + 1}: same sticky error instance rethrown`);
    }
    assert.throws(
      () => engine2.layoutText({ text: 'alpha beta', font: { family: 'FixtureSans', sizePx: 16 }, whiteSpace: 'nowrap' }),
      (error) => error === firstError,
      'layoutText after missing-session creation failure rethrows the sticky typed error',
    );
    assert.equal(engine2.getStats().textLayoutKernel, 'error');
  } finally {
    engine2.dispose();
  }
});

test('M512 string CSS length options (px/em/rem/%) match the unbound oracle width/rect/line.x', () => {
  const kernel = createKernelEngine();
  const oracle = createUnboundEngine();
  try {
    const base = { font: { family: 'FixtureSans', sizePx: 16 }, lineHeightPx: 20 };
    const cases = [
      { name: "width:'200px' center", opts: { text: 'alpha beta', whiteSpace: 'nowrap', textAlign: 'center', width: '200px' } },
      { name: "width:'200px' right", opts: { text: 'alpha beta', whiteSpace: 'nowrap', textAlign: 'right', width: '200px' } },
      { name: "width:'200px' left", opts: { text: 'alpha beta', whiteSpace: 'nowrap', textAlign: 'left', width: '200px' } },
      { name: "maxWidth:'200px' right", opts: { text: 'alpha beta', whiteSpace: 'nowrap', textAlign: 'right', maxWidth: '200px' } },
      { name: "maxWidth:'200px' center", opts: { text: 'alpha beta', whiteSpace: 'nowrap', textAlign: 'center', maxWidth: '200px' } },
      { name: "maxWidth:'10em' wrap", opts: { text: 'alpha beta gamma', whiteSpace: 'normal', maxWidth: '10em' } },
      { name: "width:'50%' center", opts: { text: 'alpha beta', whiteSpace: 'nowrap', textAlign: 'center', width: '50%' } },
      { name: "width:'8rem' center", opts: { text: 'alpha beta', whiteSpace: 'nowrap', textAlign: 'center', width: '8rem' } },
      { name: "maxWidth:'50%' wrap", opts: { text: 'alpha beta', whiteSpace: 'normal', maxWidth: '50%' } },
    ];
    for (const entry of cases) {
      const kResult = kernel.engine.layoutText({ ...base, ...entry.opts });
      const oResult = oracle.layoutText({ ...base, ...entry.opts });
      closeTo(kResult.width, oResult.width, 0.5, `${entry.name}: result.width`);
      assert.ok(kResult.rect && oResult.rect, `${entry.name}: rect present`);
      closeTo(kResult.rect.width, oResult.rect.width, 0.5, `${entry.name}: result.rect.width`);
      closeTo(kResult.height, oResult.height, 0.5, `${entry.name}: result.height`);
      assert.equal(kResult.lines.length, oResult.lines.length, `${entry.name}: line count`);
      for (let i = 0; i < kResult.lines.length; i += 1) {
        closeTo(kResult.lines[i].x, oResult.lines[i].x, 0.5, `${entry.name}: line ${i}.x`);
        closeTo(kResult.lines[i].width, oResult.lines[i].width, 0.5, `${entry.name}: line ${i}.width`);
      }
    }
  } finally {
    kernel.engine.dispose();
    oracle.dispose();
  }
});

test('M512 kernel width parity against raw layoutText oracle (direct call)', () => {
  const { engine } = createKernelEngine();
  try {
    const style = { family: 'FixtureSans', sizePx: 16, lineHeight: 20, whiteSpace: 'nowrap' };
    const measured = engine.measureText('alpha beta gamma', style);
    const oracle = rawLayoutText({
      text: 'alpha beta gamma',
      font: { family: 'FixtureSans', sizePx: 16 },
      metricsProvider: engine.metricsProvider,
      lineHeightPx: 20,
      whiteSpace: 'nowrap',
    });
    closeTo(measured.width, oracle.width, 0.5, 'kernel measureText vs raw layoutText oracle');
  } finally {
    engine.dispose();
  }
});
