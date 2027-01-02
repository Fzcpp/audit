/**
 * M959 FONTENGINEHOT: differential checks against the audit-tower-base baseline module.
 *
 * Compares the exported behavior of the optimized font-engine against the baseline source
 * extracted with `git show audit-tower-base:src/air-assembly/font-engine.mjs` (baseline copy is
 * written to a temp directory with its relative imports absolutized, never into the repo).
 * Also locks the deep-freeze monotonic invariants of cached layout results.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as current from '../../src/air-assembly/font-engine.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const engineDir = join(here, '..', '..', 'src', 'air-assembly');
const enginePath = join(engineDir, 'font-engine.mjs');

function loadBaseline() {
  let source;
  try {
    source = execFileSync('git', ['show', '13b183b4259c24b9fdf574fcc5d744781d02094c:src/air-assembly/font-engine.mjs'], {
      cwd: engineDir,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (_gitError) {
    return null;
  }
  const rewritten = source.replace(
    /(from\s+)(['"])(\.\.?\/[^'"]+)\2/g,
    (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(join(engineDir, spec)).href}'`,
  );
  const dir = mkdtempSync(join(tmpdir(), 'font-engine-baseline-'));
  const file = join(dir, 'font-engine-baseline.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return {
    file,
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
}

function assetFor({ fontHash = 0x0badf00d, advance = 620 } = {}) {
  return {
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash,
    codePoints: [0x20, 0x41, 0x42, 0x56, 0x4e2d],
    advancesUnits: [250, advance, advance, advance, advance],
    kernPairsUnits: [[0x41, 0x56, -80], [0x41, 0x42, -40]],
    coverageIntervals: [{ start: 0x20, end: 0x7e }, { start: 0x4e00, end: 0x4e2d }],
  };
}

function makeEngine(mod) {
  return mod.createAssemblyFontEngine({
    fontAsset: { family: 'TestSans', asset: encodeFontAsset(assetFor()) },
    fontAssets: {
      AltSans: encodeFontAsset(assetFor({ fontHash: 0x11112222, advance: 500 })),
      BoldSans: encodeFontAsset(assetFor({ fontHash: 0x33334444, advance: 700 })),
    },
    fontFamily: 'TestSans',
    defaultFontSizePx: 20,
  });
}

const FAMILY_INPUTS = [
  'TestSans', 'AltSans, TestSans', '"Foo, Bar", serif', 'Consolas, Segoe UI Symbol, sans-serif',
  '', '   ', 'serif', 'monospace', 'UnknownFamily, sans-serif', "'Quoted', serif",
  ['TestSans', 'AltSans'], ['Foo, Bar', 'serif'], ['TestSans', 'TestSans'], [], ['', '  '],
];

const STYLE_INPUTS = [
  { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal' },
  { fontFamily: 'AltSans', fontSize: 24, fontWeight: 'bold', fontStyle: 'italic' },
  { fontFamilyList: 'TestSans, AltSans', fontSize: 16, fontWeight: 700, lineHeight: 1.4 },
  { familyList: ['BoldSans', 'TestSans'], sizePx: 32, lineHeightPx: 40 },
  { font: 'italic 600 18px/1.5 "Foo, Bar", serif' },
  { fontFamilyCss: 'AltSans, TestSans', fontWeight: '300', fontStyle: 'oblique 10deg' },
  { familyCss: 'BoldSans', fontSizePx: 12 },
  { family: 'TestSans', fontFamily: 'AltSans', sizePx: 20, weight: '700', style: 'italic' },
  {}, null, { sizePx: 18 },
];

test('M959 baseline differential: exports, parseFamilyListInput, descriptors and layouts match', async () => {
  const baseline = loadBaseline();
  if (baseline === null) {
    test.skip('audit-tower-base baseline ref unavailable');
    return;
  }
  try {
    const base = await import(pathToFileURL(baseline.file).href);
    assert.deepEqual(Object.keys(current).sort(), Object.keys(base).sort(), 'export surface identical');

    for (const input of FAMILY_INPUTS) {
      let got;
      let want;
      try { got = current.parseFamilyListInput(input); } catch (e) { got = { threw: e.name }; }
      try { want = base.parseFamilyListInput(input); } catch (e) { want = { threw: e.name }; }
      assert.deepEqual(got, want, `parseFamilyListInput(${JSON.stringify(input)})`);
      if (got && got.names !== undefined) {
        assert.notEqual(current.parseFamilyListInput(input).names, got.names, 'fresh names array each call');
      }
    }

    for (const style of STYLE_INPUTS) {
      for (const [family, size] of [['font', 16], ['TestSans', 20]]) {
        let got;
        let want;
        try { got = current.fontDescriptorFromStyle(style, family, size); } catch (e) { got = { threw: e.name }; }
        try { want = base.fontDescriptorFromStyle(style, family, size); } catch (e) { want = { threw: e.name }; }
        assert.deepEqual(got, want, `descriptor ${JSON.stringify(style)} ${family}/${size}`);
        if (got && Object.isFrozen) {
          assert.equal(Object.isFrozen(got), false, 'public descriptor stays unfrozen');
          if (Array.isArray(got.familyList)) assert.equal(Object.isFrozen(got.familyList), false);
        }
      }
    }

    const cur = makeEngine(current);
    const ref = makeEngine(base);
    try {
      const face = { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal' };
      for (const cp of [0x20, 0x41, 0x42, 0x56, 0x4e2d]) {
        assert.deepEqual(
          cur.metricsProvider.getAdvanceForCodePoint({ ...face }, cp),
          ref.metricsProvider.getAdvanceForCodePoint({ ...face }, cp),
        );
        assert.deepEqual(
          cur.metricsProvider.getMetrics({ ...face }),
          ref.metricsProvider.getMetrics({ ...face }),
        );
      }
      assert.equal(
        cur.metricsProvider.getKern({ ...face }, 0x41, 0x56),
        ref.metricsProvider.getKern({ ...face }, 0x41, 0x56),
      );

      const layouts = [
        { text: 'AB AV', font: { ...face }, whiteSpace: 'nowrap', lineHeightPx: 24 },
        { text: 'A B A B', font: { ...face }, whiteSpace: 'normal', maxWidth: 30, lineHeightPx: 24 },
        { text: 'AB', font: { family: 'AltSans', sizePx: 32, weight: 700, style: 'italic' }, whiteSpace: 'nowrap' },
      ];
      for (const input of layouts) {
        const got = cur.layoutText(input);
        const want = ref.layoutText(input);
        assert.deepEqual(got, want, `layoutText ${input.text}`);
        assert.ok(Object.isFrozen(got), 'cached layout result stays frozen');
        assert.ok(Object.isFrozen(got.lines[0].glyphs[0]), 'cached glyph stays frozen');
        assert.equal(cur.layoutText(input), got, 'repeat hit returns same frozen instance');
        assert.throws(() => { got.width = 999; }, TypeError);
      }
    } finally {
      cur.dispose();
      ref.dispose();
    }
  } finally {
    baseline.cleanup();
  }
});

test('M959 baseline differential: frozen descriptor fast path matches live recompute and detects mutation', async () => {
  const baseline = loadBaseline();
  if (baseline === null) {
    test.skip('audit-tower-base baseline ref unavailable');
    return;
  }
  try {
    const base = await import(pathToFileURL(baseline.file).href);
    const cur = makeEngine(current);
    const ref = makeEngine(base);
    try {
      const frozen = Object.freeze({
        family: 'AltSans', fontFamily: 'AltSans', fontSize: 24, fontWeight: 'bold',
        fontStyle: 'italic', lineHeight: 1.4, familyList: Object.freeze(['AltSans', 'TestSans']),
      });
      for (let i = 0; i < 5; i += 1) {
        assert.deepEqual(
          cur.metricsProvider.getAdvanceForCodePoint(frozen, 0x41),
          ref.metricsProvider.getAdvanceForCodePoint(frozen, 0x41),
        );
        assert.equal(cur.metricsProvider.getKern(frozen, 0x41, 0x56), ref.metricsProvider.getKern(frozen, 0x41, 0x56));
      }
      // Negative: unfrozen object mutated in place must never be treated as frozen.
      const mutable = { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal' };
      assert.deepEqual(
        cur.metricsProvider.getAdvanceForCodePoint(mutable, 0x41),
        ref.metricsProvider.getAdvanceForCodePoint({ ...mutable }, 0x41),
      );
      mutable.weight = 700;
      assert.deepEqual(
        cur.metricsProvider.getAdvanceForCodePoint(mutable, 0x41),
        ref.metricsProvider.getAdvanceForCodePoint({ ...mutable }, 0x41),
      );
      mutable.family = 'AltSans';
      assert.deepEqual(
        cur.metricsProvider.getAdvanceForCodePoint(mutable, 0x41),
        ref.metricsProvider.getAdvanceForCodePoint({ ...mutable }, 0x41),
      );
    } finally {
      cur.dispose();
      ref.dispose();
    }
  } finally {
    baseline.cleanup();
  }
});

test('M959 deep-freeze contract: cached layout frozen deeply, unfrozen writes rejected, mutated inputs recompute', () => {
  const engine = makeEngine(current);
  try {
    const input = { text: 'AB AV', font: { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal' }, whiteSpace: 'nowrap', lineHeightPx: 24 };
    const first = engine.layoutText(input);
    const seen = new Set();
    const stack = [first];
    while (stack.length > 0) {
      const value = stack.pop();
      if (!value || typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      assert.ok(Object.isFrozen(value), 'every reachable layout object is frozen');
      if (Array.isArray(value)) for (const item of value) stack.push(item);
      else for (const key of Object.keys(value)) stack.push(value[key]);
    }
    assert.ok(seen.size > 3, 'layout graph has nested frozen objects');
    // Negative: an unfrozen caller mutation of the input must produce a fresh layout, never reuse.
    const mutatedInput = { text: 'AB AV', font: { family: 'AltSans', sizePx: 20, weight: 400, style: 'normal' }, whiteSpace: 'nowrap', lineHeightPx: 24 };
    const alt = engine.layoutText(mutatedInput);
    assert.notEqual(alt.width, first.width, 'different family yields different width');
    assert.equal(engine.layoutText({ ...input, font: { ...input.font } }).width, first.width);
  } finally {
    engine.dispose();
  }
});
