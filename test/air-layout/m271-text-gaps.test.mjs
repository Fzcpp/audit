// M271: layout kernel text gaps parity — soft-hyphen line-end replacement,
// text-align justify expansion, ellipsis provider-glyph metric authority.
// Runs the committed default (feature-off) wasm through the JS rust-layout
// wrapper with a synthetic v2 FAF1 FontAsset (provider metric authority) and
// compares against the JS text-layout oracle (src/air-font/text-layout.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRustLayout, setDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';
import {
  encodeFontAsset,
  decodeFontAsset,
  advanceForCodePoint,
  kernForPair,
} from '../../src/air-font/font-asset.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { el, text, charMeasurer } from './helpers.mjs';
import { STYLE_U32, TEXT_ALIGN, writeStyleU32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url)),
);
setDefaultLayoutWasmSource(WASM_BYTES);
const BASE_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES)).exports;

// Provider FontAsset (v2, 1000 units/em, 16px): space=4px, '-'=6px, A-F=10px,
// a-d=8px, U+00AD=0 (hidden zero-width), U+2026=12px.
const FONT_BYTES = encodeFontAsset({
  version: 2,
  unitsPerEm: 1000,
  fontSizePx: 16,
  ascenderUnits: 800,
  descenderUnits: 200,
  lineGapUnits: 0,
  xHeightUnits: 500,
  faceIndex: 0,
  fontHash: 0x27100001,
  metricAlgoVersion: 1,
  shapingFlags: 0,
  codePoints: [0x20, 0x2d, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x61, 0x62, 0x63, 0x64, 0xad, 0x2026],
  advancesUnits: [250, 375, 625, 625, 625, 625, 625, 625, 500, 500, 500, 500, 0, 750],
});
const ASSET = decodeFontAsset(new Uint8Array(FONT_BYTES));

const LINE_FLAG_ELLIPSIS = 1 << 2;
const LINE_FLAG_JUSTIFY = 1 << 3;
const LINE_FLAG_SOFT_HYPHEN = 1 << 4;
const OUT_FLAG_ELLIPSIS = 1 << 4;
const LINE_STRIDE = 40;
const LINE_OFF_NODE_ROW = 0;
const LINE_OFF_START_CHAR = 8;
const LINE_OFF_END_CHAR = 12;
const LINE_OFF_W = 24;
const LINE_OFF_FLAGS = 36;
const OUT_STRIDE = 136;
const OUT_OFF_FLAGS_OUT = 116;

function makeProvider(asset) {
  return {
    getAdvance(_face, codePoint) {
      const value = advanceForCodePoint(asset, codePoint);
      if (value === undefined) throw new Error(`asset missing U+${codePoint.toString(16)}`);
      return value;
    },
    getKern(_face, left, right) {
      return kernForPair(asset, left, right);
    },
    getMetrics() {
      return { ascent: asset.ascent, descent: asset.descent, lineGap: asset.lineGap };
    },
  };
}

function createSpyEngine() {
  const capture = { lines: [], rows: [] };
  const spy = {};
  for (const key of Object.keys(BASE_EXPORTS)) spy[key] = BASE_EXPORTS[key];
  spy.air_layout_relayout = (...args) => {
    const status = BASE_EXPORTS.air_layout_relayout(...args);
    if (status !== 0) return status;
    const handle = args[0];
    const dv = new DataView(BASE_EXPORTS.memory.buffer);
    const lineCount = BASE_EXPORTS.air_layout_lines_count(handle) >>> 0;
    const linePtr = BASE_EXPORTS.air_layout_lines_ptr(handle) >>> 0;
    const lineStride = BASE_EXPORTS.air_layout_lines_stride() >>> 0;
    capture.lines = [];
    for (let i = 0; i < lineCount; i += 1) {
      const off = linePtr + i * lineStride;
      capture.lines.push({
        nodeRow: dv.getUint32(off + LINE_OFF_NODE_ROW, true),
        startChar: dv.getUint32(off + LINE_OFF_START_CHAR, true),
        endChar: dv.getUint32(off + LINE_OFF_END_CHAR, true),
        w: dv.getFloat32(off + LINE_OFF_W, true),
        flags: dv.getUint32(off + LINE_OFF_FLAGS, true) >>> 0,
      });
    }
    const outCount = BASE_EXPORTS.air_layout_output_count(handle) >>> 0;
    const outPtr = BASE_EXPORTS.air_layout_output_ptr(handle) >>> 0;
    const outStride = BASE_EXPORTS.air_layout_output_stride() >>> 0;
    capture.rows = [];
    for (let i = 0; i < outCount; i += 1) {
      const off = outPtr + i * outStride;
      capture.rows.push({ flagsOut: dv.getUint32(off + OUT_OFF_FLAGS_OUT, true) >>> 0 });
    }
    return status;
  };
  return { engine: createRustLayout({ layoutExports: spy }), capture };
}

const round3 = (value) => Math.round(value * 1000) / 1000;

function layoutWith(engine, root, options) {
  return engine.layoutTree(root, {
    getStyleRecord: (node) => (node && node.record ? node.record : null),
    viewport: { width: 200, height: 100 },
    ...options,
  });
}

// ---------------------------------------------------------------------------
// text-align: justify (CSS Text 3 §7.3)
// ---------------------------------------------------------------------------

test('M271 justify: soft-wrapped lines expand to the content width, last line stays natural (kernel vs layoutText oracle)', () => {
  const { engine, capture } = createSpyEngine();
  const t = text('aa bb cc dd', { whiteSpace: 'normal' });
  const root = el({ width: 40, whiteSpace: 'normal' }, [t]);
  t.parentNode = root;
  writeStyleU32(root.record, STYLE_U32.TEXT_ALIGN, TEXT_ALIGN.JUSTIFY);
  const res = layoutWith(engine, root, {
    fontAssets: [{ family: 'Latin', bytes: FONT_BYTES }],
  });
  engine.dispose();

  const oracle = layoutText({
    text: 'aa bb cc dd',
    font: { sizePx: 16 },
    lineHeightPx: 20,
    whiteSpace: 'normal',
    textAlign: 'justify',
    maxWidth: 40,
    metricsProvider: makeProvider(ASSET),
  });
  assert.deepEqual(oracle.lines.map((line) => round3(line.width)), [40, 36]);
  assert.equal(oracle.lines[0].justifyExtra, 4);
  assert.equal(oracle.lines[1].justifyExtra, undefined);

  const box = res.nodes.get(t);
  assert.equal(box.lines.length, oracle.lines.length);
  assert.deepEqual(box.lines.map((line) => round3(line.w)), oracle.lines.map((line) => round3(line.width)));

  const lines = capture.lines.filter((line) => line.nodeRow === 1);
  assert.equal(lines.length, 2);
  assert.notEqual(lines[0].flags & LINE_FLAG_JUSTIFY, 0, 'LINE_FLAG_JUSTIFY on the soft-wrapped line');
  assert.equal(lines[1].flags & LINE_FLAG_JUSTIFY, 0, 'last (paragraph-end) line is not justified');
  assert.equal(round3(lines[0].w), 40, 'justified line width = content width');
  assert.equal(round3(lines[1].w), 36, 'last line natural width');
  assert.equal(lines[0].startChar, 0);
  assert.equal(lines[0].endChar, 5);
  assert.equal(lines[1].startChar, 6);
  assert.equal(lines[1].endChar, 11);
});

test('M271 justify: left default and pre-wrap hard breaks are not stretched', () => {
  // text-align left: natural widths, no LINE_FLAG_JUSTIFY.
  {
    const { engine, capture } = createSpyEngine();
    const t = text('aa bb cc dd', { whiteSpace: 'normal' });
    const root = el({ width: 40, whiteSpace: 'normal' }, [t]);
    t.parentNode = root;
    const res = layoutWith(engine, root, { fontAssets: [{ family: 'Latin', bytes: FONT_BYTES }] });
    engine.dispose();
    assert.deepEqual(res.nodes.get(t).lines.map((line) => round3(line.w)), [36, 36]);
    const lines = capture.lines.filter((line) => line.nodeRow === 1);
    assert.equal(lines.every((line) => (line.flags & LINE_FLAG_JUSTIFY) === 0), true);
  }
  // pre-wrap hard break: the line before "\n" is a paragraph end -> no stretch.
  {
    const { engine, capture } = createSpyEngine();
    const t = text('aa bb\ncc dd', { whiteSpace: 'pre-wrap' });
    const root = el({ width: 40, whiteSpace: 'pre-wrap' }, [t]);
    t.parentNode = root;
    writeStyleU32(root.record, STYLE_U32.TEXT_ALIGN, TEXT_ALIGN.JUSTIFY);
    const res = layoutWith(engine, root, { fontAssets: [{ family: 'Latin', bytes: FONT_BYTES }] });
    engine.dispose();
    const oracle = layoutText({
      text: 'aa bb\ncc dd',
      font: { sizePx: 16 },
      lineHeightPx: 20,
      whiteSpace: 'pre-wrap',
      textAlign: 'justify',
      maxWidth: 40,
      metricsProvider: makeProvider(ASSET),
    });
    assert.deepEqual(oracle.lines.map((line) => round3(line.width)), [36, 36]);
    assert.deepEqual(res.nodes.get(t).lines.map((line) => round3(line.w)), [36, 36]);
    const lines = capture.lines.filter((line) => line.nodeRow === 1);
    assert.equal(lines.every((line) => (line.flags & LINE_FLAG_JUSTIFY) === 0), true);
  }
});

// ---------------------------------------------------------------------------
// Soft-hyphen (U+00AD) line-end replacement
// ---------------------------------------------------------------------------

test('M271 soft hyphen: soft-wrap line end renders the provider hyphen advance and flags LINE_FLAG_SOFT_HYPHEN', () => {
  const { engine, capture } = createSpyEngine();
  const t = text('aaaa\u00ADbb', { whiteSpace: 'normal' });
  const root = el({ width: 40, whiteSpace: 'normal' }, [t]);
  t.parentNode = root;
  const res = layoutWith(engine, root, { fontAssets: [{ family: 'Latin', bytes: FONT_BYTES }] });
  engine.dispose();

  const oracle = layoutText({
    text: 'aaaa\u00ADbb',
    font: { sizePx: 16 },
    lineHeightPx: 20,
    whiteSpace: 'normal',
    maxWidth: 40,
    metricsProvider: makeProvider(ASSET),
  });
  assert.deepEqual(oracle.lines.map((line) => round3(line.width)), [38, 16]);

  const box = res.nodes.get(t);
  assert.equal(box.lines.length, 2);
  assert.deepEqual(box.lines.map((line) => round3(line.w)), oracle.lines.map((line) => round3(line.width)));

  const lines = capture.lines.filter((line) => line.nodeRow === 1);
  assert.equal(lines.length, 2);
  assert.notEqual(lines[0].flags & LINE_FLAG_SOFT_HYPHEN, 0, 'line 0 renders the hyphen');
  assert.equal(lines[1].flags & LINE_FLAG_SOFT_HYPHEN, 0, 'line 1 has no hyphen');
  assert.equal(round3(lines[0].w), 38, '32 content + 6 provider hyphen advance');
  assert.equal(round3(lines[1].w), 16);
  assert.equal(lines[0].startChar, 0);
  assert.equal(lines[0].endChar, 5, 'the U+00AD slot closes line 0');
  assert.equal(lines[1].startChar, 5);
  assert.equal(lines[1].endChar, 7);
});

test('M271 soft hyphen M748: content + hyphen over the limit rejects the breakpoint (one overflow line, hyphen hidden)', () => {
  const { engine, capture } = createSpyEngine();
  const t = text('aaaa\u00ADbb', { whiteSpace: 'normal' });
  const root = el({ width: 32, whiteSpace: 'normal' }, [t]);
  t.parentNode = root;
  const res = layoutWith(engine, root, { fontAssets: [{ family: 'Latin', bytes: FONT_BYTES }] });
  engine.dispose();

  const oracle = layoutText({
    text: 'aaaa\u00ADbb',
    font: { sizePx: 16 },
    lineHeightPx: 20,
    whiteSpace: 'normal',
    maxWidth: 32,
    metricsProvider: makeProvider(ASSET),
  });
  assert.deepEqual(oracle.lines.map((line) => round3(line.width)), [48]);

  const box = res.nodes.get(t);
  assert.equal(box.lines.length, 1);
  assert.equal(round3(box.lines[0].w), 48);
  const lines = capture.lines.filter((line) => line.nodeRow === 1);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].flags & LINE_FLAG_SOFT_HYPHEN, 0, 'hyphen stays hidden');
  assert.equal(round3(lines[0].w), 48);
});

test('M271 soft hyphen fail-safe: no provider hyphen metric -> break still applies, no hyphen advance or flag', () => {
  const { engine, capture } = createSpyEngine();
  const t = text('aaaa\u00ADbb', { whiteSpace: 'normal' });
  const root = el({ width: 40, whiteSpace: 'normal' }, [t]);
  t.parentNode = root;
  const res = layoutWith(engine, root, { measureTextRun: charMeasurer(10, 20) });
  engine.dispose();
  const box = res.nodes.get(t);
  assert.equal(box.lines.length, 2, 'UAX #14 BA break after U+00AD still applies');
  assert.equal(round3(box.lines[0].w), 50, 'explicit advances only (5 chars x 10), no hyphen advance guessed');
  assert.equal(round3(box.lines[1].w), 20);
  const lines = capture.lines.filter((line) => line.nodeRow === 1);
  assert.equal(lines.every((line) => (line.flags & LINE_FLAG_SOFT_HYPHEN) === 0), true);
});

// ---------------------------------------------------------------------------
// Ellipsis flag + provider ellipsis glyph metric authority
// ---------------------------------------------------------------------------

test('M271 ellipsis: provider FontAsset U+2026 advance drives the kernel flag and truncation (no JS post-pass)', () => {
  const { engine, capture } = createSpyEngine();
  const t = text('ABCDEF', { whiteSpace: 'nowrap' });
  const root = el({ width: 40, overflow: 'hidden', whiteSpace: 'nowrap' }, [t]);
  t.parentNode = root;
  const res = layoutWith(engine, root, {
    fontAssets: [{ family: 'Latin', bytes: FONT_BYTES }],
    getTextOverflow: (node) => (node === t ? 'ellipsis' : null),
  });
  engine.dispose();
  const box = res.nodes.get(t);
  assert.equal(box.ellipsis, true, 'kernel FLAG_ELLIPSIS set from the provider U+2026 advance');
  assert.equal(box.ellipsisText, 'AB\u2026', 'kept 20px prefix + 12px provider ellipsis <= 40px budget');
  assert.equal(round3(box.w), 40);
  assert.equal(round3(box.lines[0].w), 40);
  const lines = capture.lines.filter((line) => line.nodeRow === 1);
  assert.equal(lines.length, 1);
  assert.notEqual(lines[0].flags & LINE_FLAG_ELLIPSIS, 0, 'LINE_FLAG_ELLIPSIS set');
  assert.equal(lines[0].startChar, 0);
  assert.equal(lines[0].endChar, 3, '2 kept chars + reserved virtual ellipsis slot');
  const row = capture.rows.find((entry, index) => index === 1);
  assert.ok(row);
  assert.notEqual(row.flagsOut & OUT_FLAG_ELLIPSIS, 0, 'node FLAG_ELLIPSIS set');
});

test('M271 ellipsis fail-safe: without a provider ellipsis glyph the kernel neither truncates nor sets flags', () => {
  const { engine, capture } = createSpyEngine();
  const t = text('ABCDEF', { whiteSpace: 'nowrap' });
  const root = el({ width: 40, overflow: 'hidden', whiteSpace: 'nowrap' }, [t]);
  t.parentNode = root;
  const res = layoutWith(engine, root, {
    getTextOverflow: (node) => (node === t ? 'ellipsis' : null),
    measureTextRun: (input) => {
      if (String(input.text).includes('\u2026')) throw new Error('no ellipsis glyph in font');
      return { width: Array.from(String(input.text)).length * 10, height: 20 };
    },
  });
  engine.dispose();
  const box = res.nodes.get(t);
  assert.equal(box.ellipsis, undefined, 'no truncation without a measurable provider ellipsis glyph');
  assert.equal(round3(box.w), 60);
  const lines = capture.lines.filter((line) => line.nodeRow === 1);
  assert.equal(lines.every((line) => (line.flags & LINE_FLAG_ELLIPSIS) === 0), true);
  const row = capture.rows.find((entry, index) => index === 1);
  assert.ok(row);
  assert.equal(row.flagsOut & OUT_FLAG_ELLIPSIS, 0);
});
