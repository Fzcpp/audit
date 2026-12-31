import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compileSelector,
  normalizeMediaQuery,
  normalizeDeclaration,
} from '../../tools/air-compiler/selector-compile.mjs';
import { extractRulesFromPage } from '../../tools/air-compiler/css-extract.mjs';
import { matchesMedia } from '../../src/air-style/media-query.mjs';

function makeStyle(entries) {
  const props = entries.map(([prop]) => prop);
  const values = new Map(entries.map(([prop, value]) => [prop, value]));
  const style = {
    length: props.length,
    item(i) {
      return props[i] === undefined ? '' : props[i];
    },
    getPropertyValue(prop) {
      return values.has(prop) ? values.get(prop) : '';
    },
    getPropertyPriority() {
      return '';
    },
  };
  for (let i = 0; i < props.length; i++) style[i] = props[i];
  return style;
}

function makeStyleRule(selectorText, entries, extra) {
  return Object.assign({
    type: 1,
    selectorText,
    style: makeStyle(entries),
    cssText: `${selectorText} { ... }`,
  }, extra || {});
}

function makeMediaRule(mediaText, cssRules) {
  return { type: 4, media: { mediaText }, cssRules };
}

function fakeEvaluate(doc) {
  return async (fn, arg) => fn(Object.assign({}, arg || {}, { documentOverride: doc }));
}

test('m590 normalizeMediaQuery parses height constraints and folds exact width/height', () => {
  assert.deepEqual(normalizeMediaQuery('(min-height: 400px)'), { minHeight: 400 });
  assert.deepEqual(normalizeMediaQuery('(max-height: 900px)'), { maxHeight: 900 });
  assert.deepEqual(
    normalizeMediaQuery('screen and (min-width: 600px) and (min-height: 400px) and (max-height: 900px)'),
    { minWidth: 600, minHeight: 400, maxHeight: 900 },
  );
  assert.deepEqual(normalizeMediaQuery('(height: 800px)'), { minHeight: 800, maxHeight: 800 });
  assert.deepEqual(normalizeMediaQuery('(width: 800px)'), { minWidth: 800, maxWidth: 800 });
  // Tightest exact bound wins against looser min/max on the same axis.
  assert.deepEqual(
    normalizeMediaQuery('(min-width: 600px) and (width: 800px) and (max-width: 1000px)'),
    { minWidth: 800, maxWidth: 800 },
  );
  assert.deepEqual(
    normalizeMediaQuery('(min-height: 300px) and (height: 800px)'),
    { minHeight: 800, maxHeight: 800 },
  );
  // Repeated exact width/height intersect as an interval instead of the last
  // value silently overwriting the first; unsatisfiable pairs (m647) fail
  // closed as unsupported instead of emitting an inverted min > max range.
  assert.deepEqual(
    normalizeMediaQuery('(width: 800px) and (width: 800px)'),
    { minWidth: 800, maxWidth: 800 },
  );
  assert.deepEqual(
    normalizeMediaQuery('(width: 800px) and (width: 600px)'),
    { unsupported: ['(width: 800px) and (width: 600px)'] },
  );
  assert.deepEqual(
    normalizeMediaQuery('(height: 800px) and (height: 600px)'),
    { unsupported: ['(height: 800px) and (height: 600px)'] },
  );
  assert.deepEqual(
    normalizeMediaQuery('(width: 800px) and (width: 600px) and (min-width: 500px) and (max-width: 1000px)'),
    { unsupported: ['(width: 800px) and (width: 600px) and (min-width: 500px) and (max-width: 1000px)'] },
  );
  // Repeated height constraints intersect like width constraints do.
  assert.deepEqual(
    normalizeMediaQuery('(min-height: 800px) and (min-height: 600px)'),
    { minHeight: 800 },
  );
  assert.deepEqual(
    normalizeMediaQuery('(max-height: 600px) and (max-height: 800px)'),
    { maxHeight: 600 },
  );
  // Height features combine with unsupported features honestly.
  assert.deepEqual(
    normalizeMediaQuery('(min-height: 400px) and (orientation: landscape)'),
    { minHeight: 400, unsupported: ['(orientation: landscape)'] },
  );
  // Comma lists of identical height queries collapse; mixed lists stay unsupported.
  assert.deepEqual(
    normalizeMediaQuery('(min-height: 400px), (min-height: 400px)'),
    { minHeight: 400 },
  );
  assert.deepEqual(
    normalizeMediaQuery('(min-height: 400px), (min-height: 500px)'),
    { unsupported: ['(min-height: 400px), (min-height: 500px)'] },
  );
});

test('m590 normalizeMediaQuery keeps pre-existing shapes byte-identical when heights unused', () => {
  assert.deepEqual(normalizeMediaQuery('screen and (min-width: 768px)'), { minWidth: 768 });
  assert.deepEqual(normalizeMediaQuery('(max-width: 480.5px)'), { maxWidth: 480.5 });
  assert.deepEqual(
    normalizeMediaQuery('screen and (min-width: 600px) and (max-width: 900px)'),
    { minWidth: 600, maxWidth: 900 },
  );
  assert.deepEqual(Object.keys(normalizeMediaQuery('(min-width: 600px)')), ['minWidth']);
  assert.equal(normalizeMediaQuery('screen'), null);
  assert.equal(normalizeMediaQuery(''), null);
});

test('m590 normalizeMediaQuery edge matrix: null, undefined, empty, mixed types', () => {
  assert.equal(normalizeMediaQuery(null), null);
  assert.equal(normalizeMediaQuery(undefined), null);
  assert.equal(normalizeMediaQuery('   '), null);
  assert.deepEqual(normalizeMediaQuery(0), { unsupported: ['0'] });
  assert.deepEqual(normalizeMediaQuery(123), { unsupported: ['123'] });
  assert.deepEqual(normalizeMediaQuery(true), { unsupported: ['true'] });
  assert.deepEqual(normalizeMediaQuery({}), { unsupported: ['[object Object]'] });
  assert.deepEqual(normalizeMediaQuery(new Set()), { unsupported: ['[object Set]'] });
  // Non-px height units stay unsupported rather than silently dropped.
  assert.deepEqual(normalizeMediaQuery('(min-height: 50em)'), { unsupported: ['(min-height: 50em)'] });
  assert.deepEqual(normalizeMediaQuery('(min-height)'), { unsupported: ['(min-height)'] });
});

test('m590 normalizeDeclaration parses hsl and hsla colors', () => {
  assert.deepEqual(normalizeDeclaration('color', 'hsl(120, 100%, 25%)').normalized, {
    r: 0, g: 128, b: 0, a: 1,
  });
  assert.deepEqual(normalizeDeclaration('color', 'hsl(0, 100%, 50%)').normalized, {
    r: 255, g: 0, b: 0, a: 1,
  });
  assert.deepEqual(normalizeDeclaration('color', 'hsl(240 100% 50%)').normalized, {
    r: 0, g: 0, b: 255, a: 1,
  });
  assert.deepEqual(normalizeDeclaration('color', 'hsla(120, 100%, 25%, 0.5)').normalized, {
    r: 0, g: 128, b: 0, a: 0.5,
  });
  assert.deepEqual(normalizeDeclaration('color', 'hsl(120 100% 25% / 50%)').normalized, {
    r: 0, g: 128, b: 0, a: 0.5,
  });
  // Hue wraps around the circle in both directions.
  assert.deepEqual(normalizeDeclaration('color', 'hsl(480, 100%, 50%)').normalized, {
    r: 0, g: 255, b: 0, a: 1,
  });
  assert.deepEqual(normalizeDeclaration('color', 'hsl(-120, 100%, 50%)').normalized, {
    r: 0, g: 0, b: 255, a: 1,
  });
  // Angle units convert to degrees.
  assert.deepEqual(normalizeDeclaration('color', 'hsl(0.5turn, 100%, 50%)').normalized, {
    r: 0, g: 255, b: 255, a: 1,
  });
  assert.deepEqual(normalizeDeclaration('color', 'hsl(200grad, 100%, 50%)').normalized, {
    r: 0, g: 255, b: 255, a: 1,
  });
  // Saturation and lightness clamp to the 0..100 percent range.
  assert.deepEqual(normalizeDeclaration('color', 'hsl(0, 200%, 50%)').normalized, {
    r: 255, g: 0, b: 0, a: 1,
  });
  assert.deepEqual(normalizeDeclaration('background-color', 'hsl(60, 100%, 50%)').normalized, {
    r: 255, g: 255, b: 0, a: 1,
  });
});

test('m590 normalizeDeclaration rejects malformed hsl as other and keeps hex/rgb unchanged', () => {
  const malformed = [
    'hsl(120, 100%)',
    'hsl(120, 100, 50%)',
    'hsl(foo, 100%, 50%)',
    'hsl(120 100% 50% / )',
    'hsla(120, 100%, 50%, 0.5, 9)',
  ];
  for (const value of malformed) {
    const result = normalizeDeclaration('color', value);
    assert.equal(result.kind, 'other', value);
    assert.equal(result.normalized, null, value);
    assert.equal(result.raw, value, value);
  }
  assert.deepEqual(normalizeDeclaration('color', '#ff0000').normalized, { r: 255, g: 0, b: 0, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'rgb(255, 0, 0)').normalized, { r: 255, g: 0, b: 0, a: 1 });
});

test('m590 normalizeDeclaration edge matrix: null, undefined, empty, non-string inputs', () => {
  assert.equal(normalizeDeclaration(null, null).kind, 'other');
  assert.equal(normalizeDeclaration(null, null).normalized, null);
  assert.equal(normalizeDeclaration('color', null).kind, 'other');
  assert.equal(normalizeDeclaration('color', undefined).kind, 'other');
  assert.equal(normalizeDeclaration('color', '').kind, 'other');
  assert.equal(normalizeDeclaration('', '#fff').kind, 'other');
  assert.equal(normalizeDeclaration('   ', '#fff').kind, 'other');
  assert.equal(normalizeDeclaration('color', '   ').kind, 'other');
  // Non-string prop/value inputs coerce through String() rather than throwing:
  // numeric prop 42 with value 42 yields a unitless number on an unknown prop.
  assert.equal(normalizeDeclaration(42, 42).kind, 'unit');
  assert.equal(normalizeDeclaration(new Map(), new Set()).kind, 'other');
  assert.equal(normalizeDeclaration({}, []).kind, 'other');
  // Custom properties keep their token stream even for function values.
  assert.equal(normalizeDeclaration('--accent', 'hsl(120, 100%, 25%)').normalized, 'hsl(120, 100%, 25%)');
});

test('m590 extractRulesFromPage skips keyframes and page subtrees without parse errors', async () => {
  // Real CSSOM shapes: CSSKeyframesRule type 7 (CSSRule.KEYFRAMES_RULE) whose
  // children are CSSKeyframeRule type 8 exposing keyText only (no
  // selectorText); CSSPageRule type 6 carrying a selectorText such as
  // ":first" or a page name that must not leak as an element selector.
  const doc = {
    styleSheets: [
      {
        href: 'kitchen.css',
        cssRules: [
          {
            type: 7,
            name: 'spin',
            cssRules: [
              { type: 8, keyText: 'from', style: makeStyle([['opacity', '0']]) },
              { type: 8, keyText: '50%', style: makeStyle([['opacity', '0.5']]) },
              { type: 8, keyText: 'to', style: makeStyle([['opacity', '1']]) },
            ],
          },
          { type: 6, selectorText: ':first', style: makeStyle([['margin', '1cm']]), cssText: '@page :first {}' },
          { type: 6, selectorText: 'chapter1', style: makeStyle([['margin', '2cm']]), cssText: '@page chapter1 {}' },
          makeStyleRule('.before', [['color', 'hsl(120, 100%, 25%)']]),
          makeStyleRule('.after', [['color', 'red']]),
        ],
      },
    ],
  };
  const data = await extractRulesFromPage(fakeEvaluate(doc));
  assert.deepEqual(data.rules.map((rule) => rule.selectorKey), ['.before', '.after']);
  assert.deepEqual(data.rules.map((rule) => rule.order), [0, 1]);
  assert.deepEqual(data.stats, {
    ruleCount: 2, selectorCount: 2, mediaRuleCount: 0, skippedSheets: 0, parseErrors: 0, droppedUnsupportedMedia: 0,
  });
  assert.deepEqual(data.parseErrorDetails, []);
  assert.deepEqual(data.rules[0].declarations[0].normalized, { r: 0, g: 128, b: 0, a: 1 });
  assert.deepEqual(data.rules[1].declarations[0].normalized, { r: 255, g: 0, b: 0, a: 1 });
});

test('m590 extractRulesFromPage preserves duplicate selectors and order', async () => {
  const doc = {
    styleSheets: [
      {
        href: 'dup.css',
        cssRules: [
          makeStyleRule('.dup', [['color', 'red']]),
          makeStyleRule('.dup', [['color', 'rgb(0, 0, 255)']]),
          makeStyleRule('.dup', [['opacity', '0.5']]),
        ],
      },
    ],
  };
  const data = await extractRulesFromPage(fakeEvaluate(doc));
  assert.deepEqual(data.rules.map((rule) => rule.selectorKey), ['.dup', '.dup', '.dup']);
  assert.deepEqual(data.rules.map((rule) => rule.order), [0, 1, 2]);
  assert.deepEqual(data.rules[1].declarations[0].normalized, { r: 0, g: 0, b: 255, a: 1 });
  assert.equal(data.stats.ruleCount, 3);
});

test('m590 extractRulesFromPage fails closed on unsupported-bearing media (paired with media-query matchesMedia)', async () => {
  const doc = {
    styleSheets: [
      {
        href: 'media.css',
        cssRules: [
          makeMediaRule('(min-height: 400px) and (orientation: landscape)', [
            makeStyleRule('.mixed', [['color', 'red']]),
          ]),
          makeMediaRule('(orientation: landscape)', [
            makeStyleRule('.unsupported-only', [['color', 'red']]),
          ]),
          makeMediaRule('(min-height: 50em)', [
            makeStyleRule('.non-px', [['color', 'red']]),
          ]),
          makeMediaRule('(min-height: 400px)', [
            makeStyleRule('.height-only', [['color', 'red']]),
          ]),
          makeMediaRule('screen and (min-width: 600px)', [
            makeStyleRule('.width-only', [['color', 'red']]),
          ]),
        ],
      },
    ],
  };
  const data = await extractRulesFromPage(fakeEvaluate(doc));
  // Unsupported-bearing rules are dropped fail-closed, never emitted: the
  // runtime matchesMedia ignores media.unsupported on objects, so keeping
  // them would make them apply unconditionally.
  assert.deepEqual(data.rules.map((rule) => rule.selectorKey), ['.height-only', '.width-only']);
  assert.deepEqual(data.rules.map((rule) => rule.order), [0, 1]);
  assert.deepEqual(data.rules[0].media, { minHeight: 400 });
  assert.deepEqual(data.rules[1].media, { minWidth: 600 });
  assert.equal(data.stats.ruleCount, 2);
  assert.equal(data.stats.droppedUnsupportedMedia, 3);
  assert.equal(data.unsupportedMediaDetails.length, 3);
  assert.equal(data.unsupportedMediaDetails[0].selectorText, '.mixed');
  assert.deepEqual(data.unsupportedMediaDetails[0].media, { minHeight: 400, unsupported: ['(orientation: landscape)'] });
  // Every emitted rule carries no unsupported payload.
  for (const rule of data.rules) {
    assert.equal(rule.media === null || rule.media.unsupported === undefined, true, rule.selectorKey);
  }
  // Runtime pairing: the surviving media objects gate correctly through the
  // real consumer, and the dropped mixed media would have failed OPEN
  // (matches in portrait at height 500) if it had been emitted.
  assert.equal(matchesMedia(data.rules[0].media, { width: 800, height: 100 }), false);
  assert.equal(matchesMedia(data.rules[0].media, { width: 800, height: 500 }), true);
  assert.equal(matchesMedia(data.rules[1].media, { width: 500, height: 800 }), false);
  assert.equal(matchesMedia(data.rules[1].media, { width: 800, height: 800 }), true);
  assert.equal(matchesMedia({ minHeight: 400, unsupported: ['(orientation: landscape)'] }, { width: 800, height: 500 }), true);
  assert.equal(matchesMedia({ unsupported: ['(min-height: 400px)'] }, { width: 800, height: 100 }), true);
});

test('m590 bulk guard: 1500 selector and media compiles stay linear and fast', () => {
  const started = performance.now();
  let checksum = 0;
  for (let i = 0; i < 1500; i++) {
    const compiled = compileSelector('div.card[data-x="1"]:hover > .child');
    checksum += compiled.specificity[0] + compiled.specificity[1] + compiled.specificity[2];
    const media = normalizeMediaQuery('(min-width: 600px) and (max-height: 900px)');
    checksum += media.minWidth + media.maxHeight;
    const decl = normalizeDeclaration('color', 'hsl(120, 100%, 25%)');
    checksum += decl.normalized.g;
  }
  const elapsed = performance.now() - started;
  assert.ok(checksum > 0);
  assert.ok(elapsed < 3000, `1500 iterations took ${elapsed}ms`);
});
