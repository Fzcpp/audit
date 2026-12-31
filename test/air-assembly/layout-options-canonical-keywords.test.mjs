// M1494: canonical keyword / grammar / grid-track convergence tests for
// `air-assembly/layout-options.mjs`.
//
// Pins the M1494 refactor that removes duplicate keyword lists and grammar
// parsers from layout-options and delegates to the canonical air-style /
// air-contracts modules:
//   - white-space / word-break / overflow-wrap / text-align keyword sets and
//     enum tables derive from `air-contracts/side-records.mjs` and the frozen
//     `style-contract.mjs` enums (same slot order as resolver.mjs emission).
//     values.mjs exports no white-space/word-break/overflow-wrap parser, so the
//     canonical oracle here is StyleResolver's computed side-record keyword
//     (the resolver mirrors the side-records arrays) plus the emitted slot;
//   - `text-overflow` delegates to values.mjs `parseTextOverflow`;
//   - `font-style` base keyword/angle validation delegates to values.mjs
//     `parseFontStyle` (explicit `oblique <angle>` keeps its angle text for the
//     air-font descriptor consumers);
//   - table styles delegate to air-style/table-style.mjs parsers, including
//     border-spacing grammar;
//   - serializeGridTrack / serializeGridTrackList emit canonical lossless CSS
//     track strings that values.mjs `parseGridTrackList` round-trips (units
//     validated through values.mjs `parseLength` incl. `ch`, exponent-free
//     numbers, fit-content/minmax guards).
//
// Pure Node (no browser): real VirtualDocument + StyleResolver + layout-options
// hooks, plus a pure-Node layout engine smoke run.
import '../air-layout/wasm-default.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  adaptGridStyleRecord,
  buildLayoutCallContext,
  createResolverLayoutHooks,
  serializeGridTrack,
  serializeGridTrackList,
} from '../../src/air-assembly/layout-options.mjs';
import {
  parseFontStyle,
  parseGridTrackList,
  parseTextOverflow,
} from '../../src/air-style/values.mjs';
import {
  BORDER_COLLAPSE_KEYWORDS,
  CAPTION_SIDE_KEYWORDS,
  EMPTY_CELLS_KEYWORDS,
  TABLE_LAYOUT_KEYWORDS,
  parseBorderCollapse,
  parseBorderSpacing,
  parseCaptionSide,
  parseEmptyCells,
  parseTableLayout,
} from '../../src/air-style/table-style.mjs';
import {
  OVERFLOW_WRAP_KEYWORDS,
  WHITE_SPACE_KEYWORDS,
  WORD_BREAK_KEYWORDS,
} from '../../src/air-contracts/side-records.mjs';
import {
  STYLE_U32,
  TEXT_ALIGN,
  WHITE_SPACE,
  createStyleRecord,
  readStyleU32,
  writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';

const VP = { width: 800, height: 600 };
const ELEMENT = { nodeType: 1, tagName: 'DIV' };

function decls(selector, pairs, order = 0) {
  return {
    selector,
    declarations: pairs.map(([prop, value]) => ({ prop, value })),
    media: null,
    order,
  };
}

function findByClass(node, cls) {
  if (!node || typeof node !== 'object') return null;
  try {
    if ((node.getAttribute?.('class') || '').split(/\s+/).includes(cls)) return node;
  } catch (_classError) {
    // Continue into children.
  }
  for (const child of Array.from(node.childNodes || [])) {
    const found = findByClass(child, cls);
    if (found) return found;
  }
  return null;
}

function resolveWithRules(html, rules) {
  const doc = buildDocumentFromHtml(html);
  const resolver = new StyleResolver({});
  resolver.setRules(rules || []);
  resolver.resolveTree(doc.documentElement, { viewport: VP });
  return { doc, resolver };
}

function hooksFor(resolver) {
  return createResolverLayoutHooks(resolver, { viewport: VP });
}

const WHITE_SPACE_SLOT_BY_KEYWORD = Object.freeze({
  normal: WHITE_SPACE.NORMAL,
  nowrap: WHITE_SPACE.NOWRAP,
  pre: WHITE_SPACE.PRE,
  'pre-wrap': WHITE_SPACE.PRE_WRAP,
  'pre-line': WHITE_SPACE.PRE_LINE,
  // The frozen WHITE_SPACE enum has no BREAK_SPACES slot; the resolver keeps
  // the u32 slot at NORMAL and preserves the keyword on the side record.
  'break-spaces': WHITE_SPACE.NORMAL,
});

const TEXT_ALIGN_SLOT_BY_KEYWORD = Object.freeze({
  left: TEXT_ALIGN.LEFT,
  center: TEXT_ALIGN.CENTER,
  right: TEXT_ALIGN.RIGHT,
  justify: TEXT_ALIGN.JUSTIFY,
  start: TEXT_ALIGN.START,
  end: TEXT_ALIGN.END,
});

const KEYWORD_FIELD_BY_PROP = Object.freeze({
  'white-space': 'whiteSpace',
  'word-break': 'wordBreak',
  'overflow-wrap': 'overflowWrap',
});

const CANONICAL_KEYWORDS_BY_PROP = Object.freeze({
  'white-space': WHITE_SPACE_KEYWORDS,
  'word-break': WORD_BREAK_KEYWORDS,
  'overflow-wrap': OVERFLOW_WRAP_KEYWORDS,
});

// ---------------------------------------------------------------------------
// 1. Enum slot round-trip identity against canonical resolver emission
// ---------------------------------------------------------------------------

test('M1494 WHITE_SPACE / TEXT_ALIGN enum tables round-trip every slot against canonical resolver emission', () => {
  // The layout-options enum -> keyword tables must be exact inverses of the
  // slot indices resolver.mjs emits from the frozen style-contract enums.
  assert.deepEqual(
    Object.keys(WHITE_SPACE).map((key) => key.toLowerCase().replace(/_/g, '-')).sort(),
    Object.keys(WHITE_SPACE_SLOT_BY_KEYWORD).filter((kw) => kw !== 'break-spaces').sort(),
  );
  assert.deepEqual(
    Object.keys(TEXT_ALIGN).map((key) => key.toLowerCase()).sort(),
    Object.keys(TEXT_ALIGN_SLOT_BY_KEYWORD).sort(),
  );

  for (const [keyword, slot] of Object.entries(WHITE_SPACE_SLOT_BY_KEYWORD)) {
    const { doc, resolver } = resolveWithRules(
      '<div class="t">x</div>',
      [decls('.t', [['white-space', keyword]])],
    );
    const el = findByClass(doc.documentElement, 't');
    const hooks = hooksFor(resolver);
    const record = resolver.resolveNode(el, { viewport: VP });
    assert.equal(readStyleU32(record, STYLE_U32.WHITE_SPACE), slot, `resolver slot for white-space: ${keyword}`);
    const entry = resolver._lookupSideEntry(el);
    assert.equal(entry.whiteSpace, keyword, `canonical resolver computed white-space: ${keyword}`);
    const mapped = hooks.getTextStyle(el, VP);
    assert.equal(mapped.whiteSpace, keyword, `layout-options whiteSpace for ${keyword}`);
    const extras = resolver.getBoxExtras(el);
    if (extras && typeof extras.whiteSpace === 'string') {
      assert.equal(extras.whiteSpace, keyword, `boxExtras whiteSpace for ${keyword}`);
    }

    // Inverse direction: slot -> keyword through layout-options with no side
    // channels (record-only resolver), proving index-for-index identity. The
    // break-spaces keyword shares the NORMAL slot and is covered separately
    // through the side channels below.
    if (keyword !== 'break-spaces') {
      const synthetic = createStyleRecord();
      writeStyleU32(synthetic, STYLE_U32.WHITE_SPACE, slot);
      const slotHooks = createResolverLayoutHooks({ resolveNode: () => synthetic }, { viewport: VP });
      assert.equal(slotHooks.getTextStyle(ELEMENT, VP).whiteSpace, keyword, `slot ${slot} -> ${keyword}`);
    }
  }

  // Frozen enum lossiness is explicit: break-spaces keeps slot NORMAL, while
  // the canonical computed keyword survives through side/effective channels.
  {
    const { doc, resolver } = resolveWithRules(
      '<div class="t">x</div>',
      [decls('.t', [['white-space', 'break-spaces']])],
    );
    const el = findByClass(doc.documentElement, 't');
    const record = resolver.resolveNode(el, { viewport: VP });
    assert.equal(readStyleU32(record, STYLE_U32.WHITE_SPACE), WHITE_SPACE.NORMAL);
    assert.equal(resolver._lookupSideEntry(el).whiteSpace, 'break-spaces');
    assert.equal(resolver.getBoxExtras(el).whiteSpace, 'break-spaces');
    assert.equal(hooksFor(resolver).getTextStyle(el, VP).whiteSpace, 'break-spaces');
  }

  for (const [keyword, slot] of Object.entries(TEXT_ALIGN_SLOT_BY_KEYWORD)) {
    const { doc, resolver } = resolveWithRules(
      '<div class="t">x</div>',
      [decls('.t', [['text-align', keyword]])],
    );
    const el = findByClass(doc.documentElement, 't');
    const record = resolver.resolveNode(el, { viewport: VP });
    assert.equal(readStyleU32(record, STYLE_U32.TEXT_ALIGN), slot, `resolver slot for text-align: ${keyword}`);
    assert.equal(hooksFor(resolver).getTextStyle(el, VP).textAlign, keyword, `layout-options textAlign for ${keyword}`);

    const synthetic = createStyleRecord();
    writeStyleU32(synthetic, STYLE_U32.TEXT_ALIGN, slot);
    const slotHooks = createResolverLayoutHooks({ resolveNode: () => synthetic }, { viewport: VP });
    assert.equal(slotHooks.getTextStyle(ELEMENT, VP).textAlign, keyword, `text-align slot ${slot} -> ${keyword}`);
  }
});

test('M1494 every canonical white-space / word-break / overflow-wrap keyword resolves identically', () => {
  assert.ok(WHITE_SPACE_KEYWORDS.includes('break-spaces'));
  assert.deepEqual([...WHITE_SPACE_KEYWORDS].sort(), ['break-spaces', 'normal', 'nowrap', 'pre', 'pre-line', 'pre-wrap']);
  assert.deepEqual([...WORD_BREAK_KEYWORDS].sort(), ['break-all', 'break-word', 'keep-all', 'normal']);
  assert.deepEqual([...OVERFLOW_WRAP_KEYWORDS].sort(), ['anywhere', 'break-word', 'normal']);

  for (const keyword of WHITE_SPACE_KEYWORDS) {
    const { doc, resolver } = resolveWithRules(
      '<div class="t">x</div>',
      [decls('.t', [['white-space', keyword]])],
    );
    const el = findByClass(doc.documentElement, 't');
    const entry = resolver._lookupSideEntry(el);
    const style = hooksFor(resolver).getTextStyle(el, VP);
    assert.equal(entry.whiteSpace, keyword, `canonical whiteSpace ${keyword}`);
    assert.equal(style.whiteSpace, entry.whiteSpace, `layout-options whiteSpace parity ${keyword}`);
    const record = resolver.resolveNode(el, { viewport: VP });
    assert.equal(
      readStyleU32(record, STYLE_U32.WHITE_SPACE),
      WHITE_SPACE_SLOT_BY_KEYWORD[keyword],
      `white-space slot invariant ${keyword}`,
    );
  }

  for (const [prop, field, keywords] of [
    ['word-break', 'wordBreak', WORD_BREAK_KEYWORDS],
    ['overflow-wrap', 'overflowWrap', OVERFLOW_WRAP_KEYWORDS],
  ]) {
    for (const keyword of keywords) {
      const { doc, resolver } = resolveWithRules(
        '<div class="t">x</div>',
        [decls('.t', [[prop, keyword]])],
      );
      const el = findByClass(doc.documentElement, 't');
      const entry = resolver._lookupSideEntry(el);
      const style = hooksFor(resolver).getTextStyle(el, VP);
      assert.equal(entry[field], keyword, `canonical ${prop} ${keyword}`);
      assert.equal(style[field], entry[field], `layout-options ${field} parity ${keyword}`);
      const extras = resolver.getBoxExtras(el);
      if (extras && typeof extras[field] === 'string') {
        assert.equal(extras[field], keyword, `boxExtras ${field} ${keyword}`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 2. >=120 keyword & edge-case parity strings
// ---------------------------------------------------------------------------

const VALUE_VARIANTS = [
  (value) => value,
  (value) => value.toUpperCase(),
  (value) => value.split('-').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('-'),
  (value) => `  ${value}  `,
  (value) => `\t${value}\n`,
  (value) => `${value} !important`,
];

const EDGE_VALUES_BY_PROP = {
  'white-space': [
    '', ' ', 'banana', 'pre wrap', 'break_spaces', 'breakspaces', 'auto', 'none', 'start',
    '10px', 'calc(1px)', '-webkit-nowrap', 'normal normal', 'var(--missing-ws)',
    'inherit', 'initial', 'unset', 'revert',
  ],
  'word-break': [
    '', ' ', 'banana', 'anywhere', 'auto-phrase', 'break all', 'break_all', 'auto', 'none',
    '10px', 'calc(1px)', '-webkit-break-all', 'normal normal', 'var(--missing-wb)',
    'inherit', 'initial', 'unset', 'revert',
  ],
  'overflow-wrap': [
    '', ' ', 'banana', 'word-wrap', 'break-all', 'keep-all', 'break word', 'break_word', 'auto',
    'none', '10px', 'calc(1px)', '-webkit-anywhere', 'normal normal', 'var(--missing-ow)',
    'inherit', 'initial', 'unset', 'revert',
  ],
};

const KEYWORD_PARITY_CASES = [];
for (const prop of ['white-space', 'word-break', 'overflow-wrap']) {
  for (const keyword of CANONICAL_KEYWORDS_BY_PROP[prop]) {
    for (const variant of VALUE_VARIANTS) KEYWORD_PARITY_CASES.push({ prop, value: variant(keyword) });
  }
  for (const value of EDGE_VALUES_BY_PROP[prop]) KEYWORD_PARITY_CASES.push({ prop, value });
}

test('M1494 >=120 keyword and edge-case strings match canonical StyleResolver resolution', () => {
  assert.ok(KEYWORD_PARITY_CASES.length >= 120, `expected >=120 parity inputs, got ${KEYWORD_PARITY_CASES.length}`);

  for (const { prop, value } of KEYWORD_PARITY_CASES) {
    const { doc, resolver } = resolveWithRules(
      '<div class="t">x</div>',
      [decls('.t', [[prop, value]])],
    );
    const el = findByClass(doc.documentElement, 't');
    const field = KEYWORD_FIELD_BY_PROP[prop];
    const entry = resolver._lookupSideEntry(el);
    assert.ok(entry, `${prop}:${JSON.stringify(value)} resolved side entry exists`);
    const canonical = entry[field];
    const style = hooksFor(resolver).getTextStyle(el, VP);
    assert.equal(
      style[field],
      canonical,
      `${prop}:${JSON.stringify(value)} layout-options must match canonical resolver keyword`,
    );
    const extras = resolver.getBoxExtras(el);
    if (extras && typeof extras[field] === 'string') {
      assert.equal(extras[field], canonical, `${prop}:${JSON.stringify(value)} boxExtras parity`);
    }
    if (prop === 'white-space') {
      const record = resolver.resolveNode(el, { viewport: VP });
      assert.equal(
        readStyleU32(record, STYLE_U32.WHITE_SPACE),
        WHITE_SPACE_SLOT_BY_KEYWORD[canonical],
        `${prop}:${JSON.stringify(value)} slot invariant for computed ${canonical}`,
      );
    }
  }
});

test('M1494 inherit / initial / unset / revert and property aliases preserve canonical parent inherited values', () => {
  const parentDecls = [
    ['white-space', 'pre-wrap'],
    ['word-break', 'keep-all'],
    ['overflow-wrap', 'anywhere'],
  ];
  const parentValue = { whiteSpace: 'pre-wrap', wordBreak: 'keep-all', overflowWrap: 'anywhere' };
  const initialValue = { whiteSpace: 'normal', wordBreak: 'normal', overflowWrap: 'normal' };
  const childCases = [
    { child: [['white-space', 'inherit'], ['word-break', 'inherit'], ['overflow-wrap', 'inherit']], expected: parentValue },
    { child: [['white-space', 'unset'], ['word-break', 'unset'], ['overflow-wrap', 'unset']], expected: parentValue },
    { child: [['white-space', 'revert'], ['word-break', 'revert'], ['overflow-wrap', 'revert']], expected: parentValue },
    { child: [['white-space', 'initial'], ['word-break', 'initial'], ['overflow-wrap', 'initial']], expected: initialValue },
    // Invalid declarations are ignored at the cascade: the inherited value wins.
    { child: [['white-space', 'banana'], ['word-break', 'anywhere'], ['overflow-wrap', 'break-all']], expected: parentValue },
    { child: [], expected: parentValue },
  ];

  for (const { child, expected } of childCases) {
    const rules = [decls('.p', parentDecls, 0)];
    if (child.length > 0) rules.push(decls('.t', child, 1));
    const { doc, resolver } = resolveWithRules('<div class="p"><span class="t">x</span></div>', rules);
    const el = findByClass(doc.documentElement, 't');
    const entry = resolver._lookupSideEntry(el);
    const style = hooksFor(resolver).getTextStyle(el, VP);
    assert.equal(style.whiteSpace, entry.whiteSpace);
    assert.equal(style.wordBreak, entry.wordBreak);
    assert.equal(style.overflowWrap, entry.overflowWrap);
    assert.deepEqual(
      { whiteSpace: style.whiteSpace, wordBreak: style.wordBreak, overflowWrap: style.overflowWrap },
      expected,
      `child ${JSON.stringify(child)} must resolve to the CSS cascade value`,
    );
  }

  // Inherited break-spaces must survive past the frozen NORMAL slot.
  {
    const { doc, resolver } = resolveWithRules(
      '<div class="p"><span class="t">x</span></div>',
      [decls('.p', [['white-space', 'break-spaces']], 0)],
    );
    const el = findByClass(doc.documentElement, 't');
    assert.equal(resolver._lookupSideEntry(el).whiteSpace, 'break-spaces');
    assert.equal(hooksFor(resolver).getTextStyle(el, VP).whiteSpace, 'break-spaces');
  }

  // Property aliases: word-wrap folds onto overflow-wrap; vendor prefixes are
  // normalized by both the resolver and layout-options.
  for (const [prop, value, field, expected] of [
    ['word-wrap', 'anywhere', 'overflowWrap', 'anywhere'],
    ['word-wrap', 'break-word', 'overflowWrap', 'break-word'],
    ['-webkit-word-break', 'keep-all', 'wordBreak', 'keep-all'],
    ['-webkit-overflow-wrap', 'anywhere', 'overflowWrap', 'anywhere'],
    ['-webkit-white-space', 'pre-line', 'whiteSpace', 'pre-line'],
  ]) {
    const { doc, resolver } = resolveWithRules(
      '<div class="t">x</div>',
      [decls('.t', [[prop, value]])],
    );
    const el = findByClass(doc.documentElement, 't');
    const entry = resolver._lookupSideEntry(el);
    const style = hooksFor(resolver).getTextStyle(el, VP);
    assert.equal(entry[field], expected, `canonical resolver alias ${prop}: ${value}`);
    assert.equal(style[field], expected, `layout-options alias ${prop}: ${value}`);
  }

  // UA default: <pre> resolves white-space: pre through the enum slot.
  {
    const { doc, resolver } = resolveWithRules('<pre class="t">x</pre>', []);
    const el = findByClass(doc.documentElement, 't');
    const record = resolver.resolveNode(el, { viewport: VP });
    assert.equal(readStyleU32(record, STYLE_U32.WHITE_SPACE), WHITE_SPACE.PRE);
    assert.equal(hooksFor(resolver).getTextStyle(el, VP).whiteSpace, 'pre');
  }
});

test('M1494 invalid keywords are ignore-on-raw-channel (omitted) and cascade-ignored (canonical default)', () => {
  // Documented adapter contract: raw per-field channels drop invalid keywords
  // (field omitted, never defaulted to `normal` locally); the CSS cascade
  // ignores invalid declarations, so a real resolver still supplies the
  // computed default or inherited value.
  const rawInvalid = createResolverLayoutHooks({
    _lookupSideEntry: () => ({ computedBox: { relevant: true, whiteSpace: 'banana', wordBreak: 'exceptional', overflowWrap: 'pre-wrap' } }),
  }, { viewport: VP }).getTextStyle(ELEMENT, VP);
  assert.equal(rawInvalid?.whiteSpace, undefined, 'invalid whiteSpace omitted on raw channel');
  assert.equal(rawInvalid?.wordBreak, undefined, 'invalid wordBreak omitted on raw channel');
  assert.equal(rawInvalid?.overflowWrap, undefined, 'pre-wrap is not an overflow-wrap keyword: omitted');

  const rawNormalized = createResolverLayoutHooks({
    _lookupSideEntry: () => ({ computedBox: { relevant: true, whiteSpace: '  PRE-WRAP !important ', wordBreak: 'BREAK-ALL', overflowWrap: 'Anywhere' } }),
  }, { viewport: VP }).getTextStyle(ELEMENT, VP);
  assert.equal(rawNormalized.whiteSpace, 'pre-wrap');
  assert.equal(rawNormalized.wordBreak, 'break-all');
  assert.equal(rawNormalized.overflowWrap, 'anywhere');

  const { doc, resolver } = resolveWithRules(
    '<div class="t">x</div>',
    [decls('.t', [['white-space', 'banana'], ['word-break', 'anywhere'], ['overflow-wrap', 'break-all']])],
  );
  const el = findByClass(doc.documentElement, 't');
  const entry = resolver._lookupSideEntry(el);
  const style = hooksFor(resolver).getTextStyle(el, VP);
  assert.equal(entry.whiteSpace, 'normal');
  assert.equal(entry.wordBreak, 'normal');
  assert.equal(entry.overflowWrap, 'normal');
  assert.equal(style.whiteSpace, 'normal');
  assert.equal(style.wordBreak, 'normal');
  assert.equal(style.overflowWrap, 'normal');
});

// ---------------------------------------------------------------------------
// 3. Canonical text-overflow / table-style / font-style delegation
// ---------------------------------------------------------------------------

test('M1494 text-overflow delegates to canonical values.mjs parseTextOverflow across channels', () => {
  const values = [
    'ellipsis', 'clip', 'ELLIPSIS', 'Clip', '  clip  ', '  Ellipsis\t',
    'ellipsis !important', 'ellipsis!important', 'clip !important', 'clip ellipsis',
    'ellipsis clip', '', ' ', 'bogus', 'inherit', 'initial', 'unset', 'auto',
    'var(--x)', 'ellipsis ! important',
  ];
  for (const raw of values) {
    const expected = parseTextOverflow(raw) ?? undefined;
    const accessor = createResolverLayoutHooks(
      { getTextOverflow: () => raw },
      { viewport: VP },
    );
    assert.equal(accessor.getTextOverflow(ELEMENT, VP), expected, `getTextOverflow accessor ${JSON.stringify(raw)}`);
    const side = createResolverLayoutHooks(
      { _lookupSideEntry: () => ({ effective: new Map([['text-overflow', raw]]) }) },
      { viewport: VP },
    );
    assert.equal(side.getTextOverflow(ELEMENT, VP), expected, `getTextOverflow side record ${JSON.stringify(raw)}`);
  }
  assert.equal(parseTextOverflow('ellipsis'), 'ellipsis');
  assert.equal(parseTextOverflow('bogus'), null);
  const wrapped = createResolverLayoutHooks(
    { getTextOverflow: () => ({ textOverflow: 'ELLIPSIS !important' }) },
    { viewport: VP },
  );
  assert.equal(wrapped.getTextOverflow(ELEMENT, VP), 'ellipsis');
});

test('M1494 table-style keywords and border-spacing grammar delegate to canonical table-style parsers', () => {
  const stripImportant = (raw) => (typeof raw === 'string'
    ? raw.replace(/\s*!important\s*$/i, '')
    : raw);
  const expectedTableKeyword = (parser, raw) => {
    if (typeof raw !== 'string') return undefined;
    const stripped = stripImportant(raw);
    if (stripped.trim() === '') return undefined;
    const parsed = parser(stripped);
    return parsed === null ? undefined : parsed;
  };
  const expectedBorderSpacing = (raw) => {
    if (typeof raw !== 'string') return undefined;
    const stripped = stripImportant(raw);
    if (stripped.trim() === '') return undefined;
    const parsed = parseBorderSpacing(stripped);
    return parsed === null ? undefined : parsed.join(' ').toLowerCase();
  };

  const TABLE_SPECS = [
    ['tableLayout', parseTableLayout, TABLE_LAYOUT_KEYWORDS],
    ['borderCollapse', parseBorderCollapse, BORDER_COLLAPSE_KEYWORDS],
    ['captionSide', parseCaptionSide, CAPTION_SIDE_KEYWORDS],
    ['emptyCells', parseEmptyCells, EMPTY_CELLS_KEYWORDS],
  ];
  const sharedEdges = [
    '', ' ', 'banana', 'inherit', 'initial', 'unset', 'var(--x)', 'calc(1px)', '10px',
    42, null, undefined, 'FIXE\u212A',
  ];

  for (const [field, parser, keywords] of TABLE_SPECS) {
    const inputs = [];
    for (const keyword of keywords) {
      inputs.push(keyword, keyword.toUpperCase(), `  ${keyword}  `, `${keyword} !important`);
    }
    inputs.push(...sharedEdges);
    for (const raw of inputs) {
      const expected = expectedTableKeyword(parser, raw);
      const viaSide = createResolverLayoutHooks(
        { _lookupSideEntry: () => ({ tableStyle: { [field]: raw } }) },
        { viewport: VP },
      ).getTableStyle(ELEMENT, VP);
      assert.equal(viaSide?.[field], expected, `table ${field} side ${JSON.stringify(raw)}`);
      if (expected === undefined) assert.equal(viaSide, undefined, `table ${field} empty record ${JSON.stringify(raw)}`);
      const viaAccessor = createResolverLayoutHooks(
        { getTableStyle: () => ({ [field]: raw }) },
        { viewport: VP },
      ).getTableStyle(ELEMENT, VP);
      assert.equal(viaAccessor?.[field], expected, `table ${field} accessor ${JSON.stringify(raw)}`);
    }
  }

  // Canonical-specific guards: Kelvin lookalike and non-CSS NBSP padding are
  // rejected exactly like table-style.mjs; border-spacing math tokens are
  // accepted by the canonical parser where the old local regex rejected them.
  const kelvin = createResolverLayoutHooks(
    { _lookupSideEntry: () => ({ tableStyle: { tableLayout: 'FIXE\u212A' } }) },
    { viewport: VP },
  ).getTableStyle(ELEMENT, VP);
  assert.equal(kelvin, undefined);
  const nbsp = createResolverLayoutHooks(
    { _lookupSideEntry: () => ({ tableStyle: { tableLayout: 'fixed\u00a0' } }) },
    { viewport: VP },
  ).getTableStyle(ELEMENT, VP);
  assert.equal(nbsp, undefined);

  const spacingInputs = [
    '0', '0px', '10px', '5px 3px', '2px  4PX', '1em 2rem', '10vw 5vh', '10ch',
    '100%', '2%', '-1px', '10', '5', '0 0', '1px 2px 3px', 'inherit', 'banana',
    'calc(4px + 2px)', 'calc(-4px)', 'calc(100% - 2px)', 'min(10px, 2em)',
    'clamp(10px, 2vw, 20px)', '0px !important', '10PX 20PX', '2px\u00a0', ' 2px ',
    'bogus junk', 42, null, undefined,
  ];
  for (const raw of spacingInputs) {
    const expected = expectedBorderSpacing(raw);
    const result = createResolverLayoutHooks(
      { _lookupSideEntry: () => ({ tableStyle: { borderSpacing: raw } }) },
      { viewport: VP },
    ).getTableStyle(ELEMENT, VP);
    assert.equal(result?.borderSpacing, expected, `border-spacing ${JSON.stringify(raw)}`);
    if (expected === undefined) assert.equal(result, undefined, `border-spacing empty record ${JSON.stringify(raw)}`);
  }
  assert.equal(
    parseBorderSpacing('2px  4PX').join(' ').toLowerCase(),
    '2px 4px',
    'existing adapter contract keeps border-spacing tokens lowercased',
  );
  // Old local regex silently accepted bare non-zero numbers and rejected calc();
  // canonical table-style grammar rejects the former and accepts the latter.
  assert.equal(expectedBorderSpacing('10'), undefined);
  assert.equal(expectedBorderSpacing('calc(4px + 2px)'), 'calc(4px + 2px)');
  assert.equal(expectedBorderSpacing('calc(-4px)'), undefined);

  // Real resolver path: table-style side record normalizes through the same
  // canonical parsers.
  const { doc, resolver } = resolveWithRules(
    '<table class="t"><tr><td>x</td></tr></table>',
    [decls('.t', [
      ['table-layout', 'fixed'],
      ['border-collapse', 'collapse'],
      ['border-spacing', '5px 3PX'],
      ['caption-side', 'block-end'],
      ['empty-cells', 'hide'],
    ])],
  );
  const table = findByClass(doc.documentElement, 't');
  const tableStyle = hooksFor(resolver).getTableStyle(table, VP);
  assert.deepEqual(tableStyle, {
    tableLayout: 'fixed',
    borderCollapse: 'collapse',
    borderSpacing: '5px 3px',
    captionSide: 'block-end',
    emptyCells: 'hide',
  });
  assert.equal(tableStyle.borderSpacing, expectedBorderSpacing('5px 3PX'));
  assert.equal(tableStyle.captionSide, parseCaptionSide('block-end'));
  assert.equal(tableStyle.tableLayout, parseTableLayout('fixed'));
});

test('M1494 font-style delegates to canonical parseFontStyle and rejects bare angles like the resolver', () => {
  const expectedFontStyle = (raw) => {
    if (typeof raw !== 'string') return undefined;
    const keyword = raw.trim().toLowerCase().replace(/\s*!important\s*$/i, '').trim();
    if (!keyword) return undefined;
    const parsed = parseFontStyle(keyword);
    if (parsed === 'normal' || parsed === 'italic') return parsed;
    if (parsed === 'oblique') {
      const angle = /^oblique\s+(.+)$/.exec(keyword);
      return angle ? `oblique ${angle[1].replace(/\s+/g, ' ')}` : 'oblique';
    }
    return undefined;
  };

  const rawValues = [
    'normal', 'italic', 'oblique', 'NORMAL', '  Italic  ', 'OBLIQUE',
    'oblique 10deg', 'OBLIQUE 10DEG', 'oblique 0.5turn', 'oblique 10rad',
    'oblique 200grad', 'oblique -5deg', 'oblique 10deg !important',
    '10deg', '-5deg', 'oblique 10 deg', 'banana', 'auto',
    'inherit', 'initial', 'var(--x)', 'calc(1px)', '',
  ];
  for (const raw of rawValues) {
    const expected = expectedFontStyle(raw);
    const style = createResolverLayoutHooks(
      { _lookupSideEntry: () => ({ computedBox: { relevant: true, fontStyle: raw } }) },
      { viewport: VP },
    ).getTextStyle(ELEMENT, VP);
    assert.equal(style?.fontStyle, expected, `font-style raw ${JSON.stringify(raw)}`);
  }
  // Canonical parseFontStyle validates every CSS angle unit; the adapter
  // preserves the validated angle text for air-font's descriptor consumers
  // (locked by M1057), while the base keyword stays `oblique`.
  assert.equal(parseFontStyle('oblique 0.5turn'), 'oblique');
  assert.equal(expectedFontStyle('oblique 0.5turn'), 'oblique 0.5turn');
  assert.equal(parseFontStyle('10deg'), null, 'canonical parser rejects bare angles');
  assert.equal(expectedFontStyle('10deg'), undefined);

  // Real resolver parity: CSS-valid keywords match the canonical resolver
  // output; invalid/bare-angle declarations fall back to the computed default
  // `normal` exactly like the resolver.
  for (const value of ['normal', 'italic', 'oblique', '10deg', '-5deg', 'banana', 'inherit', 'initial']) {
    const { doc, resolver } = resolveWithRules(
      '<div class="t">x</div>',
      [decls('.t', [['font-style', value]])],
    );
    const el = findByClass(doc.documentElement, 't');
    const canonical = resolver.getBoxExtras(el)?.fontStyle ?? 'normal';
    const mapped = hooksFor(resolver).getTextStyle(el, VP).fontStyle;
    if (!value.includes('oblique ')) {
      assert.equal(mapped, canonical, `font-style ${value} matches resolver computed ${canonical}`);
    }
  }
  const obliqueAngle = resolveWithRules(
    '<div class="t">x</div>',
    [decls('.t', [['font-style', 'oblique 10deg']])],
  );
  const obliqueEl = findByClass(obliqueAngle.doc.documentElement, 't');
  assert.equal(obliqueAngle.resolver.getBoxExtras(obliqueEl).fontStyle, 'oblique');
  const obliqueMapped = hooksFor(obliqueAngle.resolver).getTextStyle(obliqueEl, VP).fontStyle;
  assert.equal(obliqueMapped, 'oblique 10deg');
  assert.equal(parseFontStyle(obliqueMapped), 'oblique');
});

// ---------------------------------------------------------------------------
// 4. Grid track round-trip identity (parse -> serialize -> parse) >= 60 lists
// ---------------------------------------------------------------------------

function assertTracksClose(actual, expected, label, tol = 1e-9) {
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${label}: expected array`);
    assert.equal(actual.length, expected.length, `${label}: array length`);
    for (let i = 0; i < expected.length; i += 1) {
      assertTracksClose(actual[i], expected[i], `${label}[${i}]`, tol);
    }
    return;
  }
  if (expected && typeof expected === 'object') {
    assert.ok(actual && typeof actual === 'object' && !Array.isArray(actual), `${label}: expected object`);
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${label}: keys`);
    for (const key of Object.keys(expected)) {
      if (typeof expected[key] === 'number') {
        assert.equal(typeof actual[key], 'number', `${label}.${key}: number`);
        const diff = Math.abs(actual[key] - expected[key]);
        const scale = Math.max(1, Math.abs(expected[key]));
        assert.ok(diff <= tol * scale, `${label}.${key}: ${actual[key]} vs ${expected[key]}`);
      } else {
        assertTracksClose(actual[key], expected[key], `${label}.${key}`, tol);
      }
    }
    return;
  }
  assert.equal(actual, expected, label);
}

const TRACK_LISTS = [
  // units / numbers
  '100px 1fr',
  '10ch 2rem',
  '0 0px 0% 0fr',
  '1.5fr 2.25fr',
  '10PX 20%',
  '10vw 40vh 30em 40rem',
  '5.5px 6.25em 7.5rem 8.125vw 9.375vh 10.5ch 11.75%',
  '10e2px 0.5fr',
  '0.0000001fr 100px',
  '100fr 0fr',
  '0.1px 0.2em 0.3rem 0.4%',
  '123456.789px 0.0001em',
  // keywords
  'auto',
  'min-content',
  'max-content',
  'auto min-content max-content 1fr',
  'auto auto auto',
  'min-content min-content',
  'max-content 100px auto',
  // minmax
  'minmax(100px, 1fr)',
  'minmax(50%, 200px)',
  'minmax(200px, 300px)',
  'minmax(auto, 1fr)',
  'minmax(min-content, max-content)',
  'minmax(10em, 20rem)',
  'minmax(5vw, 10vh)',
  'minmax(10ch, 20%)',
  'minmax(0, 1fr) minmax(100px, 2fr) minmax(auto, auto)',
  // fit-content
  'fit-content(80px)',
  'fit-content(50%)',
  'fit-content(10em)',
  'fit-content(5rem)',
  'fit-content(10vw)',
  'fit-content(10vh)',
  'fit-content(10ch)',
  'fit-content(0)',
  // repeat integer
  'repeat(2, 1fr)',
  'repeat(3, 1fr 20px)',
  'repeat(4, 100px 1fr auto)',
  'repeat(2, [x] 10px [y])',
  'repeat(2, minmax(50px, 1fr))',
  'repeat(2, fit-content(80px))',
  'repeat(2, 10% 20px 1fr)',
  '100px repeat(2, 1fr) 50px',
  '[start] repeat(3, minmax(10px, 1fr)) [end]',
  'repeat(12, 1fr)',
  'repeat(6, minmax(0, 1fr))',
  'minmax(10px, 1fr) repeat(2, 20px) [z]',
  // auto repeat
  'repeat(auto-fill, 100px)',
  'repeat(auto-fit, 100px)',
  'repeat(auto-fill, minmax(140px, 1fr))',
  'repeat(auto-fit, minmax(100px, 1fr))',
  'repeat(auto-fit, 10px [x])',
  'repeat(auto-fill, [a] 50px [b] 60px)',
  '20px repeat(auto-fill, minmax(50px, 1fr)) 20px',
  '[left] repeat(auto-fit, minmax(80px, 1fr)) [right]',
  'repeat(auto-fill, minmax(min-content, 100px))',
  'repeat(auto-fit, minmax(100px, max-content))',
  // line names
  '[a] 100px',
  '[a b] 1fr',
  '[a b] 100px [c]',
  '[main-start] 1fr [main-end]',
  '[col1 col2 col-3 col_4] 20px 30px',
  '[a] 100px [b] 1fr [c]',
  'repeat(2, [line] 10px)',
  '[x] repeat(2, [a b] 1fr [c]) [y]',
  // combos
  'minmax(100px, 1fr) minmax(50px, 2fr)',
  'auto 1fr auto',
  'fit-content(100px) 1fr',
  'minmax(0, 1fr) auto minmax(0, 2fr)',
  'fit-content(20%) fit-content(30vw) fit-content(10ch)',
  'minmax(10px, 1fr) auto min-content max-content fit-content(5rem)',
  '1fr 1fr 1fr 1fr 1fr 1fr',
  '100px 200px 300px 400px 500px 600px 700px 800px',
  '0.5fr 1.5fr 2.5fr 3.5fr',
  'minmax(10px, 20px) minmax(30px, 40px) minmax(50px, 60px)',
];

test('M1494 >=60 grid track lists round-trip parse -> serialize -> parse deep-equal', () => {
  assert.ok(TRACK_LISTS.length >= 60, `expected >=60 track lists, got ${TRACK_LISTS.length}`);

  for (const text of TRACK_LISTS) {
    const parsed = parseGridTrackList(text);
    assert.ok(Array.isArray(parsed) && parsed.length > 0, `parseGridTrackList(${JSON.stringify(text)})`);
    const serialized = serializeGridTrackList(parsed);
    const reparsed = parseGridTrackList(serialized);
    assert.ok(Array.isArray(reparsed), `serialized track list must re-parse: ${JSON.stringify(text)} -> ${JSON.stringify(serialized)}`);
    assertTracksClose(reparsed, parsed, `round-trip ${JSON.stringify(text)}`);
    assert.equal(
      serializeGridTrackList(reparsed),
      serialized,
      `serialization is idempotent for ${JSON.stringify(text)}`,
    );

    // adaptGridStyleRecord (the resolver hook path) uses the same serializer.
    const adapted = adaptGridStyleRecord({ templateColumns: parsed, templateRows: [], autoRows: [] });
    assert.equal(adapted.gridTemplateColumns, serialized, `adaptGridStyleRecord ${JSON.stringify(text)}`);
    assertTracksClose(parseGridTrackList(adapted.gridTemplateColumns), parsed, `adapted round-trip ${JSON.stringify(text)}`);
  }

  // Canonical edge assertions: units accepted by values.mjs parseLength are
  // preserved (not silently rewritten to px), exponent notation is expanded so
  // values.mjs and js-layout both re-parse it, and invalid units degrade.
  assert.ok(TRACK_LISTS.includes('10ch 2rem'));
  assert.equal(serializeGridTrackList(parseGridTrackList('10ch 2rem')), '10ch 2rem');
  assert.equal(serializeGridTrackList(parseGridTrackList('10e2px 0.5fr')), '1000px 0.5fr');
  assert.equal(serializeGridTrackList(parseGridTrackList('0.0000001fr 100px')), '0.0000001fr 100px');
  assert.equal(serializeGridTrack({ type: 'length', unit: 'zz', value: 10 }), 'auto', 'unknown unit degrades to auto');
  assert.equal(serializeGridTrack({ type: 'length', unit: 'ch', value: 10 }), '10ch');

  // Auto-track grammar (`grid-auto-rows` / `grid-auto-columns`) round-trips too.
  const AUTO_TRACK_LISTS = [
    '100px', 'auto', 'min-content max-content', '10px 20% 1fr',
    'minmax(10px, 1fr)', 'fit-content(80px)', '10ch 2rem 3vw', '0 0fr 5px',
  ];
  for (const text of AUTO_TRACK_LISTS) {
    const parsed = parseGridTrackList(text, { kind: 'auto' });
    assert.ok(Array.isArray(parsed) && parsed.length > 0, `auto parse ${JSON.stringify(text)}`);
    const serialized = serializeGridTrackList(parsed);
    const reparsed = parseGridTrackList(serialized, { kind: 'auto' });
    assertTracksClose(reparsed, parsed, `auto round-trip ${JSON.stringify(text)}`);
    assert.equal(serializeGridTrackList(reparsed), serialized);
  }
});

test('M1494 grid serializer documents empty/none, unsupported syntax, fit-content and calc degradation', () => {
  // Documented empty-list boundary (locked by existing API tests): `none`
  // parses to `[]`, the serializer emits '' (no explicit tracks), and the
  // canonical parser yields null for the empty string. Callers treat '' as
  // "no explicit tracks", same as air-layout's parseTrackList.
  assert.deepEqual(parseGridTrackList('none'), []);
  assert.equal(serializeGridTrackList([]), '');
  assert.equal(parseGridTrackList(''), null);
  assert.deepEqual(adaptGridStyleRecord({ templateColumns: [], templateRows: [] }), {
    gridTemplateColumns: '',
    gridTemplateRows: '',
  });

  // Unsupported canonical syntax parses to null (skip cleanly, never minted
  // into a structured track by parseGridTrackList): subgrid / masonry / nested
  // repeat / fr minmax minimum / provably negative calc.
  for (const unsupported of [
    'subgrid',
    'masonry',
    'subgrid 100px',
    'repeat(auto-fill, 1fr)',
    'repeat(2, repeat(2, 1fr))',
    'minmax(1fr, 100px)',
    'calc(10px - 20px)',
  ]) {
    assert.equal(parseGridTrackList(unsupported), null, `unsupported ${JSON.stringify(unsupported)}`);
  }
  assert.equal(serializeGridTrack({ type: 'minmax', min: { type: 'line-names', names: ['x'] }, max: { type: 'fr', value: 1 } }), 'auto');
  assert.equal(serializeGridTrack({ type: 'fit-content', value: { type: 'fr', value: 1 } }), 'auto');
  assert.equal(
    serializeGridTrack({ type: 'fit-content', value: { type: 'length', unit: 'calc', value: 0, expression: 'calc(10px + 2px)' } }),
    'auto',
    'fit-content(calc) without context degrades to auto instead of unparsable fit-content(auto)',
  );

  // calc() tracks: locked adapter contract (existing tests): no context or a
  // `%` expression degrades to auto; otherwise evaluateCalc folds to px so
  // air-layout's parser (which cannot read calc()) can consume it. Every
  // serialized output must still be canonical parseable.
  const CALC_CTX = { parentFontSize: 16, rootFontSize: 20, viewport: { width: 400, height: 300 } };
  const CALC_CONTEXT = { getCalcContext: () => CALC_CTX };
  const CALC_CASES = [
    ['calc(50px + 50px)', 'auto', '100px'],
    ['calc(2rem + 10px)', 'auto', '50px'],
    ['calc(2em + 10px)', 'auto', '42px'],
    ['calc(100% - 20px)', 'auto', 'auto'],
    ['calc(10px * 2 + 5px)', 'auto', '25px'],
    ['min(50px, 10vw)', 'auto', '40px'],
    ['max(50px, 10vw)', 'auto', '50px'],
    ['clamp(10px, 2vw, 30px)', 'auto', '10px'],
    ['minmax(calc(20px + 10px), 1fr)', 'minmax(auto, 1fr)', 'minmax(30px, 1fr)'],
    ['fit-content(calc(10px + 2px))', 'auto', 'fit-content(12px)'],
    ['calc(50px + 50px) 1fr', 'auto 1fr', '100px 1fr'],
    ['10px calc(1rem + 4px)', '10px auto', '10px 24px'],
  ];
  for (const [text, noContextExpected, contextExpected] of CALC_CASES) {
    const parsed = parseGridTrackList(text);
    assert.ok(Array.isArray(parsed) && parsed.length > 0, `calc parse ${text}`);
    const noContext = serializeGridTrackList(parsed);
    assert.equal(noContext, noContextExpected, `calc no-context ${text}`);
    assert.ok(Array.isArray(parseGridTrackList(noContext)), `calc no-context output parseable ${text}`);
    const withContext = serializeGridTrackList(parsed, CALC_CONTEXT);
    assert.equal(withContext, contextExpected, `calc context ${text}`);
    assert.ok(Array.isArray(parseGridTrackList(withContext)), `calc context output parseable ${text}`);
    assert.equal(
      serializeGridTrackList(parseGridTrackList(withContext)),
      withContext,
      `calc serialized output is idempotent ${text}`,
    );
  }
  // Fit-content calc evaluates to px with a context and round-trips.
  const fitCalc = parseGridTrackList('fit-content(calc(10px + 2px))');
  const fitCalcOut = serializeGridTrackList(fitCalc, CALC_CONTEXT);
  assert.equal(fitCalcOut, 'fit-content(12px)');
  assert.deepEqual(parseGridTrackList(fitCalcOut), [{ type: 'fit-content', value: { type: 'length', unit: 'px', value: 12 } }]);
});

// ---------------------------------------------------------------------------
// 5. End-to-end: layout-options output feeds a pure-Node layout run
// ---------------------------------------------------------------------------

test('M1494 layout-options grid output drives a pure-Node layout run with non-zero boxes', () => {
  const engine = createLayoutEngine({});

  // Scenario A: 100px minmax(50px, 1fr) + gap + auto rows.
  {
    const { doc, resolver } = resolveWithRules(
      '<div class="g"><div class="a"></div><div class="b"></div></div>',
      [
        decls('.g', [
          ['display', 'grid'],
          ['width', '300px'],
          ['grid-template-columns', '100px minmax(50px, 1fr)'],
          ['grid-auto-rows', '20px'],
          ['column-gap', '10px'],
        ], 0),
        decls('.a, .b', [['height', '20px']], 1),
      ],
    );
    const g = findByClass(doc.documentElement, 'g');
    const a = findByClass(doc.documentElement, 'a');
    const b = findByClass(doc.documentElement, 'b');
    const hooks = hooksFor(resolver);
    const adapted = hooks.getGridStyle(g, VP);
    assert.equal(adapted.gridTemplateColumns, '100px minmax(50px, 1fr)');
    assert.equal(adapted.gridTemplateColumns, serializeGridTrackList(resolver.getGridStyle(g).templateColumns));
    assert.equal(adapted.gridAutoRows, '20px');
    const ctx = buildLayoutCallContext({
      viewport: VP,
      getStyleRecord: (node) => resolver.resolveNode(node, { viewport: VP }),
    }, hooks, {});
    const result = engine.layoutTree(g, ctx);
    const aBox = result.nodes.get(a);
    const bBox = result.nodes.get(b);
    assert.ok(aBox && bBox, 'grid items laid out');
    assert.ok(aBox.w > 0 && aBox.h > 0 && bBox.w > 0 && bBox.h > 0, 'non-zero boxes');
    assert.ok(Math.abs(aBox.w - 100) < 1e-4, `a width ${aBox.w}`);
    assert.ok(Math.abs(aBox.h - 20) < 1e-4);
    assert.ok(Math.abs(bBox.x - 110) < 1e-4, `b x ${bBox.x}`);
    assert.ok(Math.abs(bBox.w - 190) < 1e-4, `b width ${bBox.w}`);
    assert.ok(Math.abs(bBox.h - 20) < 1e-4);
  }

  // Scenario B: repeat(auto-fit, minmax(100px, 1fr)) expands to three columns.
  {
    const { doc, resolver } = resolveWithRules(
      '<div class="g"><div class="a"></div><div class="b"></div><div class="c"></div></div>',
      [
        decls('.g', [
          ['display', 'grid'],
          ['width', '300px'],
          ['grid-template-columns', 'repeat(auto-fit, minmax(100px, 1fr))'],
          ['grid-auto-rows', '20px'],
        ], 0),
      ],
    );
    const g = findByClass(doc.documentElement, 'g');
    const hooks = hooksFor(resolver);
    assert.equal(hooks.getGridStyle(g, VP).gridTemplateColumns, 'repeat(auto-fit, minmax(100px, 1fr))');
    const ctx = buildLayoutCallContext({
      viewport: VP,
      getStyleRecord: (node) => resolver.resolveNode(node, { viewport: VP }),
    }, hooks, {});
    const result = engine.layoutTree(g, ctx);
    const boxes = ['a', 'b', 'c'].map((cls) => result.nodes.get(findByClass(doc.documentElement, cls)));
    for (let i = 0; i < boxes.length; i += 1) {
      assert.ok(boxes[i] && boxes[i].w > 0 && boxes[i].h > 0, `auto-fit box ${i} non-zero`);
      assert.ok(Math.abs(boxes[i].x - i * 100) < 1e-4, `auto-fit box ${i} x=${boxes[i]?.x}`);
      assert.ok(Math.abs(boxes[i].w - 100) < 1e-4, `auto-fit box ${i} w=${boxes[i]?.w}`);
      assert.ok(Math.abs(boxes[i].h - 20) < 1e-4, `auto-fit box ${i} h=${boxes[i]?.h}`);
    }
  }

  // Scenario C: named grid lines survive the serializer as transport and the
  // layout engine still places tracks from the adapted string.
  {
    const { doc, resolver } = resolveWithRules(
      '<div class="g"><div class="a"></div><div class="b"></div></div>',
      [
        decls('.g', [
          ['display', 'grid'],
          ['width', '300px'],
          ['grid-template-columns', '[start] 100px [mid] minmax(50px, 1fr) [end]'],
          ['grid-auto-rows', '30px'],
        ], 0),
      ],
    );
    const g = findByClass(doc.documentElement, 'g');
    const a = findByClass(doc.documentElement, 'a');
    const b = findByClass(doc.documentElement, 'b');
    const hooks = hooksFor(resolver);
    assert.equal(
      hooks.getGridStyle(g, VP).gridTemplateColumns,
      '[start] 100px [mid] minmax(50px, 1fr) [end]',
    );
    const ctx = buildLayoutCallContext({
      viewport: VP,
      getStyleRecord: (node) => resolver.resolveNode(node, { viewport: VP }),
    }, hooks, {});
    const result = engine.layoutTree(g, ctx);
    const aBox = result.nodes.get(a);
    const bBox = result.nodes.get(b);
    assert.ok(aBox && bBox && aBox.w > 0 && bBox.w > 0, 'named-line grid boxes non-zero');
    assert.ok(Math.abs(aBox.x) < 1e-4 && Math.abs(aBox.w - 100) < 1e-4);
    assert.ok(Math.abs(bBox.x - 100) < 1e-4 && Math.abs(bBox.w - 200) < 1e-4);
  }
});
