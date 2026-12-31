// M192: the assembly font engine exposes its normalized FontAsset entries
// (`getFontAssetSources()`) with canonical FAF1 bytes so the Rust layout kernel
// can register them via `air_layout_register_font_asset`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';
import { encodeFontAsset, decodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { createRustLayout, setDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';
import { createStyleRecord } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';

setDefaultLayoutWasmSource(new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url)),
));

const V2_BASE = {
  version: 2,
  unitsPerEm: 1000,
  fontSizePx: 16,
  ascenderUnits: 800,
  descenderUnits: 200,
  lineGapUnits: 0,
  xHeightUnits: 500,
  faceIndex: 0,
  fontHash: 0x11110001,
  metricAlgoVersion: 1,
  shapingFlags: 0,
};

function v2Asset(overrides = {}) {
  return { ...V2_BASE, ...overrides };
}

test('M192: getFontAssetSources returns canonical FAF1 bytes and family metadata for object input', () => {
  const engine = createAssemblyFontEngine({
    fontAsset: v2Asset({ codePoints: [0x20, 0x41], advancesUnits: [250, 600] }),
    fontAssetFamily: 'Latin',
  });
  try {
    const sources = engine.getFontAssetSources();
    assert.equal(sources.length, 1);
    assert.equal(sources[0].family, 'Latin');
    assert.equal(sources[0].familyKey, 'latin');
    assert.equal(sources[0].primary, true);
    assert.ok(sources[0].bytes instanceof Uint8Array);
    const decoded = decodeFontAsset(sources[0].bytes);
    assert.deepEqual(decoded.codePoints, [0x20, 0x41]);
    assert.deepEqual(decoded.advancesUnits, [250, 600]);
    assert.equal(engine.getFontAssetSources(), sources, 'source list is cached per engine');
    assert.equal(engine.getStats().fontAssetCount, 1);
  } finally {
    engine.dispose();
  }
});

test('M192: binary v1 FontAsset bytes are preserved verbatim with a primary flag', () => {
  const v1Bytes = encodeFontAsset({
    version: 1,
    unitsPerEm: 1000,
    fontSizePx: 16,
    ascent: 12.8,
    descent: 3.2,
    lineGap: 0,
    xHeight: 8,
    faceIndex: 0,
    fontHash: 0x22220001,
    codePoints: [0x20, 0x41],
    advances: [4, 8],
  }, { version: 1 });
  const engine = createAssemblyFontEngine({ fontAsset: v1Bytes });
  try {
    const sources = engine.getFontAssetSources();
    assert.equal(sources.length, 1);
    assert.equal(sources[0].family, null);
    assert.equal(sources[0].familyKey, null);
    assert.equal(sources[0].primary, true);
    assert.deepEqual(Array.from(sources[0].bytes), Array.from(v1Bytes));
  } finally {
    engine.dispose();
  }
});

test('M192: descriptor primary + Map family entries keep declaration order and family keys', () => {
  const latinBytes = encodeFontAsset(v2Asset({ codePoints: [0x41], advancesUnits: [600] }));
  const cjkObj = v2Asset({ fontHash: 0x33330001, codePoints: [0x4e2d], advancesUnits: [1000] });
  const engine = createAssemblyFontEngine({
    fontAsset: { family: 'Latin', bytes: latinBytes },
    fontAssets: new Map([['CJK', cjkObj]]),
  });
  try {
    const sources = engine.getFontAssetSources();
    assert.equal(sources.length, 2);
    assert.equal(sources[0].family, 'Latin');
    assert.equal(sources[0].familyKey, 'latin');
    assert.equal(sources[0].primary, true);
    assert.deepEqual(Array.from(sources[0].bytes), Array.from(latinBytes));
    assert.equal(sources[1].family, 'CJK');
    assert.equal(sources[1].familyKey, 'cjk');
    assert.equal(sources[1].primary, false);
    const decodedCjk = decodeFontAsset(sources[1].bytes);
    assert.deepEqual(decodedCjk.codePoints, [0x4e2d]);
    assert.deepEqual(decodedCjk.advancesUnits, [1000]);
  } finally {
    engine.dispose();
  }
});

test('M192: font engine sources drive the Rust layout FontChain end-to-end', () => {
  const engine = createAssemblyFontEngine({
    fontAsset: v2Asset({ codePoints: [0x20, 0x41, 0x42], advancesUnits: [250, 600, 600] }),
    fontAssetFamily: 'Latin',
  });
  try {
    const rust = createRustLayout();
    let hookCalls = 0;
    const textNode = { type: 'text', text: 'AB', record: createStyleRecord() };
    const root = { tag: 'DIV', children: [textNode], record: createStyleRecord() };
    const res = rust.layoutTree(root, {
      getStyleRecord: (n) => n.record || null,
      viewport: { width: 200, height: 200 },
      fontAssets: engine.getFontAssetSources(),
      measureTextRun: ({ text }) => {
        hookCalls += 1;
        return { width: Array.from(text).length * 99, height: 99 };
      },
    });
    const box = res.nodes.get(textNode);
    assert.equal(hookCalls, 0, 'registered FontAsset sources replace JS measurement');
    assert.ok(Math.abs(box.w - 19.2) <= 1e-3, `expected 19.2px from FAF1 advances, got ${box.w}`);
  } finally {
    engine.dispose();
  }
});

test('M192/M273: an engine without FontAsset options reports an empty source list and fails closed on metrics', () => {
  const fakeShaper = {
    getAdvance: () => 8,
    getMetrics: () => ({ unitsPerEm: 1000, ascent: 12, descent: 4, lineGap: 0 }),
    getKern: () => 0,
  };
  const engine = createAssemblyFontEngine({ shaper: fakeShaper });
  try {
    assert.deepEqual(engine.getFontAssetSources(), []);
    assert.equal(engine.getStats().fontAssetCount, 0);
    assert.equal(engine.getStats().metricsSource, 'missing-font-asset');
    assert.throws(
      () => engine.metricsProvider.getAdvance({ family: 'Any', sizePx: 16 }, 0x41),
      (err) => err && err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS'
        && err.details && err.details.reason === 'FONT_ASSET_REQUIRED',
      'missing FontAsset fails closed instead of the deleted 0.5em heuristic',
    );
  } finally {
    engine.dispose();
  }
});
