import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { readStyleF32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { matchSelector, matches, parseSelectorList } from '../../src/air-style/selector.mjs';
import { expandShorthand, parseColor, resolveVars, shorthandLonghands } from '../../src/air-style/values.mjs';
import { STYLE_U32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { SIDE_TABLE_REF_WORD, createSideTables } from '../../src/air-contracts/style-side-tables.mjs';
import { addSideRowRuntime } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  buildStyleRecordV2FromResolved,
  createStyleRecordV2EmitContext,
} from '../../src/air-style/style-record-v2-emit.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';
import { append, doc, el } from './helpers.mjs';

function hexChannels(color) {
  return [color.r, color.g, color.b];
}

test('M31 emitter side-row memo matches the contract and invalidates on external table changes', () => {
  const css = `
    .a { background: linear-gradient(red, blue); object-position: 10% 20%; font-family: Inter; }
    .b { background: linear-gradient(red, blue); object-position: 10% 20%; font-family: Inter; }
    .c { color: #fff; }
  `;
  const rules = compileCssTextsToRules([css]).rules;
  const viewport = { width: 400, height: 300 };
  const makeTree = () => doc([
    el('div', { className: 'a' }),
    el('div', { className: 'b' }),
    el('div', { className: 'c' }),
  ]);

  const resolver = new StyleResolver().setRules(rules);
  const root = makeTree();
  resolver.resolveTree(root, { viewport });
  const tables = resolver.getStyleRecordV2SideTables();

  const fresh = new StyleResolver().setRules(rules);
  fresh.resolveTree(makeTree(), { viewport });
  const freshTables = fresh.getStyleRecordV2SideTables();
  for (const kind of Object.keys(tables)) {
    assert.deepEqual(tables[kind], freshTables[kind], `side table ${kind} matches fresh resolver`);
  }
  assert.equal(tables.images.length, 1, 'identical object-position rows dedupe to one images row');
  assert.equal(tables.backgroundLayers.length, 1, 'identical background layers dedupe to one row');
  assert.equal(tables.textExtras.length, 1, 'identical text extras dedupe to one row');

  const nodeA = root.childNodes[0];
  const nodeB = root.childNodes[1];
  const wordsA = resolver.getStyleRecordV2(nodeA);
  const wordsB = resolver.getStyleRecordV2(nodeB);
  assert.equal(wordsA[SIDE_TABLE_REF_WORD.images], 1);
  assert.equal(wordsB[SIDE_TABLE_REF_WORD.images], 1);
  const expectedImagesRow = JSON.parse(JSON.stringify(tables.images[0]));

  addSideRowRuntime(tables, 'images', { marker: 'external' });
  assert.equal(tables.images.length, 2);
  resolver.invalidateAll();
  resolver.resolveTree(root, { viewport });
  assert.equal(resolver.getStyleRecordV2(nodeA)[SIDE_TABLE_REF_WORD.images], 1, 'contract dedupe still finds row 1 after external append');
  assert.equal(tables.images.length, 2, 'no duplicate row is appended after external append');
  assert.equal(tables.images[1].marker, 'external');
  assert.deepEqual(tables.images[0], expectedImagesRow);

  tables.images.length = 0;
  resolver.invalidateAll();
  resolver.resolveTree(root, { viewport });
  assert.equal(resolver.getStyleRecordV2(nodeA)[SIDE_TABLE_REF_WORD.images], 1);
  assert.equal(tables.images.length, 1, 'truncated table forces the memo to re-intern the row');
  assert.deepEqual(tables.images[0], expectedImagesRow);

  const replacement = [];
  tables.images = replacement;
  resolver.invalidateAll();
  resolver.resolveTree(root, { viewport });
  assert.equal(resolver.getStyleRecordV2(nodeA)[SIDE_TABLE_REF_WORD.images], 1);
  assert.equal(replacement.length, 1, 'replaced table array forces the memo to re-intern the row');
  assert.deepEqual(replacement[0], expectedImagesRow);
  assert.equal(tables.backgroundLayers.length, 1, 'untouched tables keep their memoized dedupe');
});

test('M31 emitter parse caches stay context-sensitive for vw object-position', () => {
  const rules = compileCssTextsToRules(['.obj { object-position: calc(10vw + 1px) 20%; }']).rules;
  const resolver = new StyleResolver().setRules(rules);
  const node = el('div', { className: 'obj' });
  const record = resolver.resolveNode(node, { viewport: { width: 100, height: 50 } });
  const boxExtras = resolver.getBoxExtras(node);
  assert.equal(typeof boxExtras.objectPosition, 'string');
  const snapshot = {
    record,
    computedBox: resolver._lookupSideEntry(node).computedBox,
    gridStyle: null,
    tableStyle: null,
    flexBasis: null,
    marginAuto: null,
    animationStyle: null,
    backgroundLayers: null,
    styleShadows: null,
    transformRecord: null,
    gradient: null,
    image: null,
    fontFamily: null,
    fontSize: 16,
    rootFontSize: 16,
  };
  const tables = createSideTables();
  const ctxSmall = createStyleRecordV2EmitContext({ tables, viewport: { width: 100, height: 50 } });
  const ctxLarge = createStyleRecordV2EmitContext({ tables, viewport: { width: 1000, height: 500 } });

  const wordsSmall = buildStyleRecordV2FromResolved(snapshot, ctxSmall);
  const smallId = wordsSmall[SIDE_TABLE_REF_WORD.images];
  const rowSmall = tables.images[smallId - 1];
  assert.equal(rowSmall.objectPositionX.value, 11);
  assert.equal(rowSmall.objectPositionY.value, 20);

  const wordsLarge = buildStyleRecordV2FromResolved(snapshot, ctxLarge);
  const largeId = wordsLarge[SIDE_TABLE_REF_WORD.images];
  const rowLarge = tables.images[largeId - 1];
  assert.equal(rowLarge.objectPositionX.value, 101, 'same text under a different viewport must not reuse the cached axis');
  assert.notEqual(largeId, smallId);

  const wordsSmallAgain = buildStyleRecordV2FromResolved(snapshot, ctxSmall);
  assert.deepEqual(Array.from(wordsSmallAgain), Array.from(wordsSmall), 'repeating the small context reproduces the cached result');
  assert.equal(tables.images[wordsSmallAgain[SIDE_TABLE_REF_WORD.images] - 1].objectPositionX.value, 11);
});

test('M31 parseColor cache isolates caller mutations and skips context-dependent forms', () => {
  const first = parseColor('#123456');
  const second = parseColor('#123456');
  assert.deepEqual(first, second);
  assert.notEqual(first, second);
  first.r = 999;
  assert.equal(parseColor('#123456').r, second.r, 'mutating a result must not poison the cache');
  assert.equal(parseColor('not-a-color'), null);
  assert.equal(parseColor('not-a-color'), null);

  const curRed = parseColor('color-mix(in srgb, currentColor 50%, white)', { r: 1, g: 0, b: 0, a: 1 });
  const curBlue = parseColor('color-mix(in srgb, currentColor 50%, white)', { r: 0, g: 0, b: 1, a: 1 });
  assert.notDeepEqual(curRed, curBlue, 'color-mix with currentColor is evaluated per currentColor');
  const namedCurrent = parseColor('currentcolor', { r: 0.25, g: 0.5, b: 0.75, a: 1 });
  assert.equal(namedCurrent.g, 0.5);
  assert.notDeepEqual(parseColor('currentcolor', '#0f0'), parseColor('currentcolor', '#00f'));
});

test('M31 side-table validation cache tracks viewport, safe-area and font-size context', () => {
  const viewportRules = compileCssTextsToRules(['.g { display: grid; row-gap: calc(100vw - 200px); }']).rules;
  const resolver = new StyleResolver().setRules(viewportRules);
  const g = el('div', { className: 'g' });
  const vpSmall = { width: 100, height: 100 };
  const vpLarge = { width: 400, height: 100 };
  assert.equal(readStyleF32(resolver.resolveNode(g, { viewport: vpSmall }), STYLE_U32.GAP_Y), 0);
  assert.equal(readStyleF32(resolver.resolveNode(g, { viewport: vpLarge }), STYLE_U32.GAP_Y), 200);
  const smallAgain = resolver.resolveNode(g, { viewport: vpSmall });
  assert.equal(readStyleF32(smallAgain, STYLE_U32.GAP_Y), 0);
  const freshSmall = new StyleResolver().setRules(viewportRules).resolveNode(g, { viewport: vpSmall });
  assert.deepEqual(Array.from(smallAgain.u32), Array.from(freshSmall.u32));

  const safeAreaRules = compileCssTextsToRules(['.se { display: grid; row-gap: calc(env(safe-area-inset-left) - 10px); }']).rules;
  const resolverSa = new StyleResolver().setRules(safeAreaRules);
  const se = el('div', { className: 'se' });
  const vpZero = { width: 300, height: 200, safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 } };
  const vpInset = { width: 300, height: 200, safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 20 } };
  assert.equal(readStyleF32(resolverSa.resolveNode(se, { viewport: vpZero }), STYLE_U32.GAP_Y), 0);
  assert.equal(readStyleF32(resolverSa.resolveNode(se, { viewport: vpInset }), STYLE_U32.GAP_Y), 10);
  assert.equal(readStyleF32(resolverSa.resolveNode(se, { viewport: vpZero }), STYLE_U32.GAP_Y), 0);

  const fontRules = compileCssTextsToRules(['.fs { display: grid; row-gap: calc(2em - 100px); }']).rules;
  const resolverFs = new StyleResolver().setRules(fontRules);
  const vp = { width: 300, height: 200 };
  const smallFont = el('div', { className: 'fs', style: { fontSize: '40px' } });
  const bigFont = el('div', { className: 'fs', style: { fontSize: '100px' } });
  assert.equal(readStyleF32(resolverFs.resolveNode(smallFont, { viewport: vp }), STYLE_U32.GAP_Y), 0);
  assert.equal(readStyleF32(resolverFs.resolveNode(bigFont, { viewport: vp }), STYLE_U32.GAP_Y), 100);
});

test('M31 inherited custom-property maps stay isolated across parent/child/grandchild', () => {
  const rules = compileCssTextsToRules([`
    .root { --c: red; color: var(--c); }
    .child { color: var(--c, black); }
    .grand { --c: blue; color: var(--c); }
    .reset { --c: initial; color: var(--c, black); }
  `]).rules;
  const resolver = new StyleResolver().setRules(rules);
  const viewport = { width: 300, height: 200 };
  const rootNode = el('div', { className: 'root' });
  const child = el('div', { className: 'child' });
  const grand = el('div', { className: 'grand' });
  const reset = el('div', { className: 'reset' });
  append(rootNode, child);
  append(rootNode, grand);
  append(rootNode, reset);
  const colorOf = (node) => hexChannels({
    r: readStyleF32(resolver.resolveNode(node, { viewport }), STYLE_U32.COLOR_R),
    g: readStyleF32(resolver.resolveNode(node, { viewport }), STYLE_U32.COLOR_G),
    b: readStyleF32(resolver.resolveNode(node, { viewport }), STYLE_U32.COLOR_B),
  });

  resolver.resolveTree(rootNode, { viewport });
  assert.deepEqual(colorOf(rootNode), [1, 0, 0]);
  assert.deepEqual(colorOf(child), [1, 0, 0]);
  assert.deepEqual(colorOf(grand), [0, 0, 1]);
  assert.deepEqual(colorOf(reset), [0, 0, 0]);

  rootNode.style = { '--c': 'lime' };
  resolver.invalidateAll();
  resolver.resolveTree(rootNode, { viewport });
  assert.deepEqual(colorOf(rootNode), [0, 1, 0]);
  assert.deepEqual(colorOf(child), [0, 1, 0], 'child inherits the updated parent custom property');
  assert.deepEqual(colorOf(grand), [0, 0, 1], 'grandchild override survives the parent update');
  assert.deepEqual(colorOf(reset), [0, 0, 0], 'initial still deletes the inherited entry');
  assert.deepEqual(colorOf(child), [0, 1, 0], 'resolving the grandchild never mutates the shared parent map');
});

test('M31 selector matching reads live pseudo-state sets and reuses cycle guards safely', () => {
  const node = el('button', { className: 'btn' });
  const states = new Set(['hover']);
  assert.equal(matchSelector(':hover', node, states).matched, true);
  assert.equal(matchSelector(':focus', node, states).matched, false);
  states.delete('hover');
  assert.equal(matchSelector(':hover', node, states).matched, false);
  states.add('FOCUS');
  assert.equal(matchSelector(':focus', node, states).matched, true);
  assert.equal(matches(node, ':active', { active: true }), true);
  assert.equal(matches(node, ':active', { active: false }), false);
  assert.equal(matches(node, ':active', ['ACTIVE']), true);

  const cyclicA = el('div', { className: 'b' });
  const cyclicB = el('div', { className: 'none' });
  cyclicA.parentNode = cyclicB;
  cyclicB.parentNode = cyclicA;
  assert.equal(matchSelector(parseSelectorList('.a .b'), cyclicA).matched, false, 'cyclic parent chain terminates');

  const root = el('div', { className: 'a' });
  const leaf = el('span', { className: 'b' });
  append(root, leaf);
  assert.equal(matchSelector(parseSelectorList('.a .b'), leaf).matched, true, 'cycle guard pool does not leak between matches');
  assert.equal(matchSelector(parseSelectorList('.a .b'), root).matched, false);

  const outer = el('div', { className: 'outer' });
  const inner = el('div', { className: 'inner' });
  append(outer, inner);
  assert.equal(matchSelector(parseSelectorList(':is(.outer) .inner'), inner).matched, true);
  assert.equal(matchSelector(parseSelectorList(':is(.outer) .inner'), outer).matched, false);
  assert.equal(matchSelector(parseSelectorList('div .missing'), inner).matched, false);
  assert.equal(matchSelector(parseSelectorList('div .inner'), inner).matched, true);
});

test('M31 class token matching preserves source precedence and token boundaries', () => {
  const node = el('div', { className: 'alpha\tbeta\ngamma' });
  assert.equal(matches(node, '.beta'), true);
  assert.equal(matches(node, '.bet'), false);
  assert.equal(matches(node, '.gamma'), true);
  assert.equal(matches(node, '.alpha\tbeta'), false);
  assert.equal(matches(node, '.Gamma'), false);

  const attrEmpty = el('div', { className: 'x' });
  attrEmpty.attributes = { class: '' };
  attrEmpty.classList = { contains: (t) => t === 'y' };
  assert.equal(matches(attrEmpty, '.x'), false);
  assert.equal(matches(attrEmpty, '.y'), false);

  const classNameWins = el('div', { className: 'x' });
  classNameWins.classList = { contains: (t) => t === 'y' };
  assert.equal(matches(classNameWins, '.x'), true);
  assert.equal(matches(classNameWins, '.y'), false);

  const listOnly = el('div', { className: '' });
  listOnly.classList = { contains: (t) => t === 'y' };
  assert.equal(matches(listOnly, '.y'), true);

  const attrSource = el('div', { className: '' });
  attrSource.attributes = { class: 'a b' };
  assert.equal(matches(attrSource, '.b'), true);
  assert.equal(matches(attrSource, '.bb'), false);

  const split = el('div', { className: 'a b' });
  assert.equal(matches(split, '.a\\ b'), false, 'escaped-whitespace class selector never matches split tokens');
  assert.equal(matches(split, '.a\\9 b'), false, 'hex-escaped tab in class selector never matches');
  const single = el('div', { className: 'a b' });
  single.attributes = { class: 'a b' };
  assert.equal(matches(single, 'div.a\\ b'), false);
  assert.equal(matches(single, '.a'), true);
  assert.equal(matches(single, '.b'), true);
});

test('M31 value caches preserve expandShorthand, shorthandLonghands and resolveVars behavior', () => {
  const margin = expandShorthand('margin', '1px 2px');
  assert.deepEqual(margin, { 'margin-top': '1px', 'margin-right': '2px', 'margin-bottom': '1px', 'margin-left': '2px' });
  assert.deepEqual(expandShorthand('margin', '1px 2px'), margin);
  assert.equal(expandShorthand('margin', 'var(--x)'), null);
  assert.equal(expandShorthand('margin', 'var(--x)'), null);
  assert.equal(expandShorthand('margin', '1px 2px 3px 4px 5px'), null);
  assert.deepEqual(expandShorthand('margin', '1px 2px 3px 4px'), {
    'margin-top': '1px', 'margin-right': '2px', 'margin-bottom': '3px', 'margin-left': '4px',
  });
  assert.deepEqual(
    Object.keys(expandShorthand('border', '1px solid red')).sort(),
    [
      'border-top-width', 'border-top-style', 'border-top-color',
      'border-right-width', 'border-right-style', 'border-right-color',
      'border-bottom-width', 'border-bottom-style', 'border-bottom-color',
      'border-left-width', 'border-left-style', 'border-left-color',
    ].sort(),
  );

  assert.deepEqual(shorthandLonghands('margin'), ['margin-top', 'margin-right', 'margin-bottom', 'margin-left']);
  assert.deepEqual(shorthandLonghands('border-top'), ['border-top-width', 'border-top-style', 'border-top-color']);
  assert.deepEqual(shorthandLonghands('unknown-prop'), ['unknown-prop']);
  assert.deepEqual(shorthandLonghands('margin'), ['margin-top', 'margin-right', 'margin-bottom', 'margin-left']);

  assert.equal(resolveVars('12px', () => undefined), '12px');
  assert.equal(resolveVars('var(--a)', (n) => (n === '--a' ? '4px' : undefined)), '4px');
  assert.equal(resolveVars('calc(var(--a) * 2)', (n) => (n === '--a' ? '4px' : undefined)), 'calc(4px * 2)');
  assert.equal(resolveVars('12px', null), null);
  assert.equal(resolveVars('plain', () => undefined, { maxDepth: -1 }), null, 'negative maxDepth still rejects var-free input');
  assert.equal(resolveVars('plain', () => undefined, { maxDepth: 0 }), 'plain');
  assert.equal(resolveVars('var(--a)', (n) => (n === '--a' ? '4px' : undefined), { maxDepth: -1 }), null);
  assert.equal(resolveVars('var(--a)', (n) => (n === '--a' ? '4px' : undefined), { maxDepth: 0 }), null);
  assert.throws(() => resolveVars('plain', () => undefined, null), TypeError, 'null options keeps base TypeError');
});

test('M31 value caches return fresh copies so callers cannot poison them', () => {
  const first = shorthandLonghands('margin');
  const second = shorthandLonghands('margin');
  assert.notEqual(first, second, 'each call returns a fresh array');
  first.push('MUTATED');
  assert.deepEqual(shorthandLonghands('margin'), ['margin-top', 'margin-right', 'margin-bottom', 'margin-left']);

  const firstExpand = expandShorthand('margin', '1px 2px');
  const secondExpand = expandShorthand('margin', '1px 2px');
  assert.notEqual(firstExpand, secondExpand, 'each call returns a fresh object');
  firstExpand['margin-top'] = 'MUTATED';
  firstExpand.extra = 'MUTATED';
  assert.deepEqual(expandShorthand('margin', '1px 2px'), {
    'margin-top': '1px', 'margin-right': '2px', 'margin-bottom': '1px', 'margin-left': '2px',
  });
  assert.equal(expandShorthand('margin', 'var(--x)'), null);
  assert.equal(expandShorthand('margin', 'var(--x)'), null);

  const borderFirst = shorthandLonghands('border-bottom');
  borderFirst.length = 0;
  assert.deepEqual(shorthandLonghands('border-bottom'), ['border-bottom-width', 'border-bottom-style', 'border-bottom-color']);

  const fallbackFirst = shorthandLonghands('unknown-prop');
  fallbackFirst.push('MUTATED');
  assert.deepEqual(shorthandLonghands('unknown-prop'), ['unknown-prop'], 'longhand fallback is also copy-on-return');

  const logicalFirst = shorthandLonghands('margin-inline');
  logicalFirst.push('MUTATED');
  assert.deepEqual(shorthandLonghands('margin-inline'), ['margin-inline-start', 'margin-inline-end']);
});

test('M31 escaped-whitespace class selectors never match split class tokens end to end', () => {
  const rules = compileCssTextsToRules([
    '.a\\ b { color: red; }',
    'div.a\\ b { background-color: blue; }',
    '.a { color: #00ff00; }',
  ]).rules;
  const resolver = new StyleResolver().setRules(rules);
  const node = el('div', { className: 'a b' });
  const rec = resolver.resolveNode(node, { viewport: { width: 100, height: 100 } });
  assert.deepEqual([
    readStyleF32(rec, STYLE_U32.COLOR_R),
    readStyleF32(rec, STYLE_U32.COLOR_G),
    readStyleF32(rec, STYLE_U32.COLOR_B),
  ], [0, 1, 0], 'only the plain .a rule applies to class="a b"');

  const attrNode = el('div', { className: '' });
  attrNode.attributes = { class: 'a b' };
  const attrRec = resolver.resolveNode(attrNode, { viewport: { width: 100, height: 100 } });
  assert.deepEqual([
    readStyleF32(attrRec, STYLE_U32.COLOR_R),
    readStyleF32(attrRec, STYLE_U32.COLOR_G),
  ], [0, 1], 'attribute class source behaves the same');
});

test('M31 shared rule declaration templates preserve cascade ties and AST-object selectors', () => {
  const tied = new StyleResolver().setRules([
    { selector: '.t', declarations: { color: 'red' }, order: 5 },
    { selector: '.t', declarations: { color: 'blue' }, order: 5 },
  ]);
  const tiedNode = el('div', { className: 't' });
  const tiedRec = tied.resolveNode(tiedNode, { viewport: { width: 100, height: 100 } });
  assert.deepEqual([
    readStyleF32(tiedRec, STYLE_U32.COLOR_R),
    readStyleF32(tiedRec, STYLE_U32.COLOR_B),
  ], [0, 1], 'equal-order stability keeps collection order (later blue wins)');

  const astRules = new StyleResolver().setRules([
    { selector: parseSelectorList('#x, .other'), declarations: { color: 'red' }, order: 0 },
    { selector: '.t', declarations: { color: 'blue' }, order: 1 },
  ]);
  const astNode = el('div', { className: 't', id: 'x' });
  const astRec = astRules.resolveNode(astNode, { viewport: { width: 100, height: 100 } });
  assert.deepEqual([
    readStyleF32(astRec, STYLE_U32.COLOR_R),
    readStyleF32(astRec, STYLE_U32.COLOR_B),
  ], [1, 0], 'AST-object selectors keep live per-match specificity');

  const listRules = compileCssTextsToRules([
    '#x { color: red; }',
    '.a, #x { color: blue; }',
    '.a { color: #00ff00; }',
  ]).rules;
  const listResolver = new StyleResolver().setRules(listRules);
  const withId = el('div', { className: 'a', id: 'x' });
  const recWithId = listResolver.resolveNode(withId, { viewport: { width: 100, height: 100 } });
  assert.deepEqual([
    readStyleF32(recWithId, STYLE_U32.COLOR_R),
    readStyleF32(recWithId, STYLE_U32.COLOR_G),
    readStyleF32(recWithId, STYLE_U32.COLOR_B),
  ], [0, 0, 1], 'selector-list rule uses the highest matched specificity (#x)');
  const classOnly = el('div', { className: 'a' });
  const recClassOnly = listResolver.resolveNode(classOnly, { viewport: { width: 100, height: 100 } });
  assert.deepEqual([
    readStyleF32(recClassOnly, STYLE_U32.COLOR_R),
    readStyleF32(recClassOnly, STYLE_U32.COLOR_G),
  ], [0, 1], 'selector-list rule matched via .a is beaten by the later .a rule');
});
