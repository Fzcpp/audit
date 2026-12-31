// M88: air-assembly hot-path round 3 — exact behavior parity + allocation
// discipline. Every optimization under test must be byte-identical to the
// pre-optimization behavior (deep-equal records, identical strings and
// parts arrays) while removing repeat work:
//
//  1. css-text `splitTopLevelCss`: a delimiter that never occurs returns
//     the source string itself as the sole part (no full scan, no slice
//     copy). Any present delimiter — even one that turns out protected
//     (quoted / escaped / nested) — still runs the historical scan, so
//     protected-delimiter verdicts are pinned verbatim below.
//  2. background-geometry `splitList` + `isSingleEntryText`: comma-free
//     text short-circuits to the single trimmed entry / single-entry
//     verdict; comma-bearing text (including protected commas) keeps the
//     historical top-level scan outcomes exactly. `parseBackgroundRepeatEntry`
//     folds case in place and `parseBackgroundBoxList` no longer re-trims
//     already-trimmed parts — outputs pinned through the public geometry.
//  3. image-resources object-position: one tokenization serves the
//     multi-layer comma probe and the axis walk (`specsFromCanonicalText`),
//     and the position-keyword membership test is a module-scope Set.
//     Offsets pinned across the keyword/edge/length/multi-layer matrix.
//  4. clip-path `isInheritClipPath`: one trim/lowercase fold serves both
//     the 'inherit' and 'keyword' verdicts — the inherit resolution
//     outcomes (string/record/keyword shapes, case/whitespace variants)
//     are pinned through `resolveClipPathForBox`.
//  5. layout-options: `TABLE_KEYWORD_PARSERS` and `PROP_ALIASES` hoisted
//     to module scope (previously rebuilt per `createResolverLayoutHooks`
//     call). Table-style and own-declaration answers pinned identically
//     across hook instances.
//  6. font-engine symbol rescue: `symbolFaceNameOf` runs once per
//     candidate (the symbol-like regex tests the already-normalized key).
//     Rescue routing/ranking pinned through the public metrics provider
//     (preferred-family rank still beats declaration order).
//
// Pure Node, deterministic: assertions use deep equality and exact
// values — never wall-clock timings.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  parseCssDeclarations,
  splitTopLevelCss,
} from '../../src/air-assembly/css-text.mjs';
import {
  parseBackgroundPositionEntry,
  parseBackgroundRepeatEntry,
  parseBackgroundSizeEntry,
  resolveBackgroundGeometry,
} from '../../src/air-assembly/background-geometry.mjs';
import { resolveObjectPositionOffsets } from '../../src/air-assembly/image-resources.mjs';
import { resolveClipPathForBox } from '../../src/air-assembly/clip-path.mjs';
import { createResolverLayoutHooks } from '../../src/air-assembly/layout-options.mjs';
import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { buildTestTtf } from './helpers.mjs';

const priorValueProvider = getValueCoreAdapterProvider();
const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(
    new URL('../../crates/audit-style-kernel/dist-values-ext/audit_style_kernel.wasm', import.meta.url),
  ))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
});

before(() => {
  setValueCoreAdapterProvider(valueCoreAdapter);
});

after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
});

const VIEWPORT = { width: 800, height: 600 };

// ---------------------------------------------------------------------------
// 1. splitTopLevelCss delimiter-free fast path (+ protected-delimiter scan)
// ---------------------------------------------------------------------------

test('m88 splitTopLevelCss returns the source itself when the delimiter is absent', () => {
  const noDelim = '.a{width:1px}';
  const parts = splitTopLevelCss(noDelim, ';');
  assert.deepEqual(parts, [noDelim]);
  assert.equal(parts[0], noDelim, 'sole part is the source string, not a slice copy');
  assert.deepEqual(splitTopLevelCss('', ','), ['']);
  assert.deepEqual(splitTopLevelCss(null, ','), ['']);
  assert.deepEqual(splitTopLevelCss(undefined, ';'), ['']);
  assert.deepEqual(splitTopLevelCss('abc', ';'), ['abc']);
  // Non-single-char delimiters never take the fast path (historical scan).
  assert.deepEqual(splitTopLevelCss('a,b', ''), ['a,b']);
  assert.deepEqual(splitTopLevelCss('a(b', '('), ['a(b']);
  // Delimiter present only inside quotes/parens/brackets/escapes: the full
  // scan still runs and yields the single unsplit part (byte-identical).
  assert.deepEqual(splitTopLevelCss('"a;b";c', ';'), ['"a;b"', 'c']);
  assert.deepEqual(splitTopLevelCss('a\\;b;c', ';'), ['a\\;b', 'c']);
  assert.deepEqual(splitTopLevelCss("f(a,b),g", ','), ['f(a,b)', 'g']);
  assert.deepEqual(splitTopLevelCss('[a,b],c', ','), ['[a,b]', 'c']);
  assert.deepEqual(splitTopLevelCss("'x,y',z", ','), ["'x,y'", 'z']);
  assert.deepEqual(splitTopLevelCss('x\\"y,z', ','), ['x\\"y', 'z']);
  assert.deepEqual(splitTopLevelCss('a(b', ',').length, 1);
  // Real splits unchanged.
  assert.deepEqual(splitTopLevelCss('a,b,c', ','), ['a', 'b', 'c']);
  assert.deepEqual(splitTopLevelCss('a;(b;c);d', ';'), ['a', '(b;c)', 'd']);
  assert.deepEqual(splitTopLevelCss(',', ','), ['', '']);
  // Declaration parsing (the main `;` consumer) is value-identical,
  // including a url() value whose payload carries a semicolon.
  assert.deepEqual(parseCssDeclarations('width: 1px; color: red !important; background: url(a;b)'), [
    { prop: 'width', value: '1px', important: false },
    { prop: 'color', value: 'red', important: true },
    { prop: 'background', value: 'url(a;b)', important: false },
  ]);
  assert.deepEqual(parseCssDeclarations('margin: 0 auto'), [
    { prop: 'margin', value: '0 auto', important: false },
  ]);
});

// ---------------------------------------------------------------------------
// 2. background-geometry comma-free splitList / isSingleEntryText
// ---------------------------------------------------------------------------

test('m88 background entry parsers keep verdicts (comma-free fast path + protected commas)', () => {
  // Comma-free entries parse exactly as before.
  assert.deepEqual(parseBackgroundSizeEntry('10px'), {
    kind: 'length', width: { value: 10, unit: 'px' }, height: null,
  });
  assert.deepEqual(parseBackgroundPositionEntry('10px'), {
    x: { type: 'length', length: { value: 10, unit: 'px' } },
    y: { type: 'keyword', keyword: 'center', offset: null },
  });
  assert.deepEqual(parseBackgroundSizeEntry('  10px 20px  '), {
    kind: 'length', width: { value: 10, unit: 'px' }, height: { value: 20, unit: 'px' },
  });
  // Top-level commas still invalidate the single-entry parsers.
  for (const text of ['10px, 20px', '"a,b"', 'a\\,b', 'calc(100% - 10px, 2px)', '']) {
    assert.deepEqual(parseBackgroundSizeEntry(text), { kind: 'length', width: null, height: null }, `size ${JSON.stringify(text)}`);
    assert.deepEqual(parseBackgroundPositionEntry(text), {
      x: { type: 'length', length: { value: 0, unit: '%' } },
      y: { type: 'length', length: { value: 0, unit: '%' } },
    }, `position ${JSON.stringify(text)}`);
  }
  // Repeat entries: case-folded verdicts unchanged on every token shape.
  assert.deepEqual(parseBackgroundRepeatEntry('repeat-x'), { x: 'repeat', y: 'no-repeat' });
  assert.deepEqual(parseBackgroundRepeatEntry('REPEAT NO-REPEAT'), { x: 'repeat', y: 'no-repeat' });
  assert.deepEqual(parseBackgroundRepeatEntry('repeat space round'), { x: 'repeat', y: 'repeat' });
  assert.deepEqual(parseBackgroundRepeatEntry('bogus'), { x: 'repeat', y: 'repeat' });
  assert.deepEqual(parseBackgroundRepeatEntry(null), { x: 'repeat', y: 'repeat' });
  assert.deepEqual(parseBackgroundRepeatEntry(42), { x: 'repeat', y: 'repeat' });
  assert.deepEqual(parseBackgroundRepeatEntry(''), { x: 'repeat', y: 'repeat' });
});

test('m88 resolveBackgroundGeometry keeps list verdicts (splitList fast path + box folds)', () => {
  const effective = new Map([
    ['background-size', '10px, 20px'],
    ['background-position', 'left, 50%'],
    ['background-repeat', 'repeat-x, space'],
    ['background-clip', 'text, bogus'],
    ['background-origin', 'padding-box, tex'],
  ]);
  const geometry = resolveBackgroundGeometry(effective, { layerCount: 2, viewport: VIEWPORT });
  assert.deepEqual(geometry.layers[0].size, { kind: 'length', width: { value: 10, unit: 'px' }, height: null });
  assert.deepEqual(geometry.layers[1].size, { kind: 'length', width: { value: 20, unit: 'px' }, height: null });
  assert.deepEqual(geometry.layers[0].position, {
    x: { type: 'keyword', keyword: 'left', offset: null },
    y: { type: 'keyword', keyword: 'center', offset: null },
  });
  assert.deepEqual(geometry.layers[1].position.x, { type: 'length', length: { value: 50, unit: '%' } });
  assert.deepEqual(geometry.layers[0].repeat, { x: 'repeat', y: 'no-repeat' });
  assert.deepEqual(geometry.layers[1].repeat, { x: 'space', y: 'space' });
  assert.equal(geometry.layers[0].clip, 'text');
  assert.equal(geometry.layers[1].clip, null, 'bogus clip keyword degrades to null as before');
  assert.equal(geometry.layers[0].origin, 'padding-box');
  assert.equal(geometry.layers[1].origin, null, "'tex' is not a visual-box keyword");

  // Comma-free single values cycle identically (fast-path shape).
  const single = resolveBackgroundGeometry(
    new Map([['background-size', '10px'], ['background-clip', ' TEXT ']]),
    { layerCount: 2, viewport: VIEWPORT },
  );
  assert.equal(single.layers[0].size, single.layers[1].size);
  assert.equal(single.layers[0].clip, 'text', 'case/whitespace fold of the box keyword is unchanged');
  assert.equal(single.layers[1].clip, 'text');

  // Empty list items still void the whole list (historical splitList null).
  const withEmpty = resolveBackgroundGeometry(
    new Map([['background-size', '10px,,20px']]),
    { layerCount: 1, viewport: VIEWPORT },
  );
  assert.deepEqual(withEmpty.layers[0].size, { kind: 'length', width: null, height: null });
});

// ---------------------------------------------------------------------------
// 3. image-resources object-position: single tokenization + keyword set
// ---------------------------------------------------------------------------

test('m88 resolveObjectPositionOffsets keeps verdicts (keywords, edges, lengths, multi-layer)', () => {
  const W = 200;
  const H = 100;
  const CW = 50;
  const CH = 50;
  // Keyword + percentage forms (the POSITION_KEYWORDS membership probe).
  assert.deepEqual(resolveObjectPositionOffsets('50% 50%', W, H, CW, CH), { x: 75, y: 25 });
  assert.deepEqual(resolveObjectPositionOffsets('left top', W, H, CW, CH), { x: 0, y: 0 });
  assert.deepEqual(resolveObjectPositionOffsets('right bottom', W, H, CW, CH), { x: 150, y: 50 });
  assert.deepEqual(resolveObjectPositionOffsets('center', W, H, CW, CH), { x: 75, y: 25 });
  // Single-token strings go through the canonical parser (`LEFT` -> left/center).
  assert.deepEqual(resolveObjectPositionOffsets('LEFT', W, H, CW, CH), { x: 0, y: 25 });
  assert.deepEqual(resolveObjectPositionOffsets({ x: 'end', y: 'start' }, W, H, CW, CH), { x: 150, y: 0 });
  assert.deepEqual(resolveObjectPositionOffsets(['right', '10px'], W, H, CW, CH), { x: 150, y: 10 });
  // Edge-offset and bare-length forms (token-walk path shared by both probes).
  assert.deepEqual(resolveObjectPositionOffsets('right 10px bottom 5%', W, H, CW, CH), { x: 140, y: 47.5 });
  assert.deepEqual(resolveObjectPositionOffsets('left 10px top 20px', W, H, CW, CH), { x: 10, y: 20 });
  assert.deepEqual(resolveObjectPositionOffsets('10px 20px', W, H, CW, CH), { x: 10, y: 20 });
  assert.deepEqual(resolveObjectPositionOffsets('25% 75%', W, H, CW, CH), { x: 37.5, y: 37.5 });
  // Multi-layer comma text is rejected to the centered fallback exactly as
  // before the single-tokenization merge (comma rides a token end).
  assert.deepEqual(resolveObjectPositionOffsets('left, top', W, H, CW, CH), { x: 75, y: 25 });
  assert.deepEqual(resolveObjectPositionOffsets('bogus', W, H, CW, CH), { x: 75, y: 25 });
  assert.deepEqual(resolveObjectPositionOffsets(null, W, H, CW, CH), { x: 75, y: 25 });
});

// ---------------------------------------------------------------------------
// 4. clip-path inherit probe: single fold verdicts
// ---------------------------------------------------------------------------

test('m88 clip inherit probe keeps verdicts (string/record/keyword shapes)', () => {
  const box = { x: 0, y: 0, w: 200, h: 100 };
  const parentCtx = { parentClipPath: 'inset(10px)' };
  const expected = { type: 'inset', rect: { x: 10, y: 10, w: 180, h: 80 }, round: null };

  // String forms go through clipPathKeyword (case/whitespace-insensitive).
  assert.deepEqual(resolveClipPathForBox('inherit', box, parentCtx), expected);
  assert.deepEqual(resolveClipPathForBox('  INHERIT ', box, parentCtx), expected);
  assert.equal(resolveClipPathForBox('none', box, parentCtx), null);
  assert.equal(resolveClipPathForBox(' NONE ', box, parentCtx), null);

  // Record forms go through isInheritClipPath (single-fold optimization).
  assert.deepEqual(resolveClipPathForBox({ type: 'inherit' }, box, parentCtx), expected);
  assert.deepEqual(resolveClipPathForBox({ type: '  InHeRiT  ' }, box, parentCtx), expected);
  assert.deepEqual(resolveClipPathForBox({ type: 'keyword', value: 'inherit' }, box, parentCtx), expected);
  assert.deepEqual(resolveClipPathForBox({ type: 'KEYWORD', value: '  Inherit ' }, box, parentCtx), expected);
  // Non-inherit records must NOT take the inherit path.
  assert.equal(resolveClipPathForBox({ type: 'keyword', value: 'none' }, box, parentCtx), null);
  assert.equal(resolveClipPathForBox({ type: 'inset' }, box, parentCtx), null);
  assert.equal(resolveClipPathForBox({ type: 42 }, box, parentCtx), null);
  // Inherit with no parent metadata resolves to null (fail-closed), as before.
  assert.equal(resolveClipPathForBox({ type: 'inherit' }, box, {}), null);
});

// ---------------------------------------------------------------------------
// 5. layout-options module-scope tables: per-hook answers unchanged
// ---------------------------------------------------------------------------

test('m88 layout hooks keep table-style + typography verdicts across instances (module-scope tables)', () => {
  const node = { nodeType: 1, tagName: 'DIV' };
  const makeHooks = (entry) => createResolverLayoutHooks({
    _lookupSideEntry: () => entry,
  }, { viewport: VIEWPORT });

  for (let round = 0; round < 2; round += 1) {
    const hooks = makeHooks({
      tableStyle: {
        tableLayout: 'fixed',
        borderCollapse: 'COLLAPSE',
        borderSpacing: ' 2px  4PX ',
        captionSide: 'bogus',
        emptyCells: 'hide',
      },
      effective: new Map([
        ['vertical-align', 'middle'],
        ['align-self', 'flex-end'],
      ]),
    });
    assert.deepEqual(hooks.getTableStyle(node, VIEWPORT), {
      tableLayout: 'fixed',
      borderCollapse: 'collapse',
      borderSpacing: '2px 4px',
      emptyCells: 'hide',
    }, `round ${round}: bogus caption-side dropped, spacing tokens lowercased`);
    assert.equal(hooks.getVerticalAlign(node, VIEWPORT), 'middle');
    assert.equal(hooks.getAlignSelf(node, VIEWPORT), 'flex-end');
  }

  // Kebab-spelled side record + !important tolerance (hand-built entries).
  const kebab = makeHooks({
    tableStyle: {
      'table-layout': 'auto !important',
      'border-collapse': 'separate',
      'border-spacing': '1px',
    },
    effective: new Map(),
  });
  assert.deepEqual(kebab.getTableStyle(node, VIEWPORT), {
    tableLayout: 'auto',
    borderCollapse: 'separate',
    borderSpacing: '1px',
  });

  // All-invalid record yields no declaration (undefined), as before.
  const empty = makeHooks({ tableStyle: { tableLayout: 'bogus' }, effective: new Map() });
  assert.equal(empty.getTableStyle(node, VIEWPORT), undefined);
});

// ---------------------------------------------------------------------------
// 6. font-engine symbol rescue: single name normalization per candidate
// ---------------------------------------------------------------------------

test('m88 symbol rescue routing unchanged (preferred rank beats declaration order)', () => {
  const MUSIC_NOTE = 0x266a;
  const PRIMARY_BYTES = buildTestTtf({ codePoints: [65, 0x4e00], advances: [600, 1000] });
  const SYMBOL_BYTES = buildTestTtf({ codePoints: [MUSIC_NOTE], advances: [800] });
  const EMOJI_BYTES = buildTestTtf({ codePoints: [MUSIC_NOTE], advances: [900] });
  const shaper = {
    openFace() { return {}; },
    getAdvance(face) {
      const byFamily = { PrimarySans: 11, 'Segoe UI Emoji': 44, 'Segoe UI Symbol': 33 };
      return byFamily[face && face.family] ?? 5;
    },
    getKern() { return 0; },
    getMetrics() { return { unitsPerEm: 1000, ascent: 16, descent: 4, lineGap: 0 }; },
  };

  // 'Segoe UI Symbol' declared LAST still wins via preferred rank (which now
  // reads the same normalized key as the symbol-like tier).
  const engine = createAssemblyFontEngine({
    shaper,
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'Segoe UI Emoji', bytes: EMOJI_BYTES, weight: 400, style: 'normal' },
      { family: 'Segoe UI Symbol', bytes: SYMBOL_BYTES, weight: 400, style: 'normal' },
    ],
    fontFamilies: ['PrimarySans'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    const picked = engine.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE);
    assert.equal(picked.face, 'Segoe UI Symbol');
    assert.equal(picked.covered, true);
    assert.equal(picked.advance, 33);
    assert.equal(engine.metricsProvider.getAdvance(style, MUSIC_NOTE), 33);
    // Latin stays on the primary face (rescue never steals chain coverage).
    assert.equal(engine.metricsProvider.getAdvance(style, 65), 11);
    assert.equal(
      engine.resolveRasterFont({ family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 }, MUSIC_NOTE).family,
      'Segoe UI Symbol',
    );
  } finally {
    engine.dispose();
  }

  // Without the preferred family, the emoji coverer rescues (symbol-like tier).
  const emojiOnly = createAssemblyFontEngine({
    shaper,
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'Segoe UI Emoji', bytes: EMOJI_BYTES },
    ],
    fontFamilies: ['PrimarySans'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    assert.equal(emojiOnly.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE).face, 'Segoe UI Emoji');
    assert.equal(emojiOnly.metricsProvider.getAdvance(style, MUSIC_NOTE), 44);
  } finally {
    emojiOnly.dispose();
  }
});
