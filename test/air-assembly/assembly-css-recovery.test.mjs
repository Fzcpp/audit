import test from 'node:test';
import assert from 'node:assert/strict';

import { createAir1RuntimeAssembly } from './helpers.mjs';
import {
  combineMediaQueries,
  parseCssTextToRules,
  splitTopLevelCss,
} from '../../src/air-assembly/css-text.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  decodeDrawInstances,
  colorMatches,
  assertClose,
} from './helpers.mjs';

const WASM = readFontShaperWasm();

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.viewport || { width: 800, height: 600, dpr: 1 },
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: options.html === undefined ? '' : options.html,
    cssTexts: options.cssTexts,
  });
  return { gl, platform, handle };
}

test('partial invalid selector list keeps valid complex selectors and drops only the invalid ones', () => {
  const compiled = compileCssTextsToRules(['.good, .bad..syntax { color: red; width: 20px; }']);
  assert.equal(compiled.rules.length, 1, 'rule with one valid selector survives');
  assert.equal(compiled.rules[0].selector, '.good');
  assert.deepEqual(compiled.rules[0].declarations, [
    { prop: 'color', value: 'red', important: false },
    { prop: 'width', value: '20px', important: false },
  ]);
  assert.equal(compiled.stats.skippedSelectors.length, 1);
  assert.equal(compiled.stats.skippedSelectors[0].selector, '.bad..syntax');
  assert.equal(compiled.stats.skippedRules, 0);
  assert.equal(compiled.stats.ruleCount, 1);

  const allInvalid = compileCssTextsToRules(['.bad..a, .bad..b { color: red; }']);
  assert.equal(allInvalid.rules.length, 0, 'rule with no valid selector is skipped');
  assert.equal(allInvalid.stats.skippedRules, 1);
  assert.equal(allInvalid.stats.skippedSelectors.length, 2);

  const reordered = compileCssTextsToRules(['.bad..syntax, .first, #ok { color: red; }']);
  assert.equal(reordered.rules.length, 1);
  assert.equal(reordered.rules[0].selector, '.first, #ok');
  assert.equal(reordered.stats.skippedSelectors.length, 1);
});

test('partial invalid selector list renders through the assembly while keeping stats', () => {
  const { gl, handle } = build({
    html: '<div class="good"></div>',
    cssTexts: ['.good, .bad..syntax { width: 40px; height: 20px; background: #00ff00; }'],
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.instanceCount, 1);
    const stats = handle.getStats().css;
    assert.equal(stats.ruleCount, 1);
    assert.equal(stats.sourceCount, 0, 'no runtime CSS text compile');
    assert.equal(stats.skippedRules, 0);
    assert.equal(stats.skippedSelectors.length, 0);
    assert.ok(stats.precompiledDiagnosticsCount >= 1, 'baked diagnostics record the dropped selector');
    const [instance] = decodeDrawInstances(gl);
    assertClose(assert, instance.posSize[2], 40);
    assertClose(assert, instance.posSize[3], 20);
    assert.ok(colorMatches(instance.color, [0, 1, 0, 1]));
  } finally {
    closeHandle(handle);
  }
});

test('nested @media with comma lists distributes into a cross-product of AND groups', () => {
  assert.equal(combineMediaQueries('screen, print', '(min-width: 500px)'), 'screen and (min-width: 500px), print and (min-width: 500px)');
  assert.equal(
    combineMediaQueries('(min-width: 400px), (min-height: 900px)', '(max-width: 1000px)'),
    '(min-width: 400px) and (max-width: 1000px), (min-height: 900px) and (max-width: 1000px)',
  );
  assert.equal(combineMediaQueries(null, ' (min-width: 500px) '), '(min-width: 500px)');

  const parsed = parseCssTextToRules('@media screen, print { @media (min-width: 500px) { .a { color: red; } } }');
  assert.equal(parsed.rules.length, 1);
  assert.equal(parsed.rules[0].media, 'screen and (min-width: 500px), print and (min-width: 500px)');
});

test('nested comma @media applies inner condition to every outer group in the assembly', () => {
  const html = [
    '<style>',
    '@media screen, print {',
    '  @media (min-width: 500px) {',
    '    .m { width: 50px; height: 20px; background: #00ff00; }',
    '  }',
    '}',
    '</style>',
    '<div class="m"></div>',
  ].join('');
  const wide = build({ html, viewport: { width: 800, height: 600, dpr: 1 } });
  const narrow = build({ html, viewport: { width: 400, height: 300, dpr: 1 } });
  try {
    const wideRes = wide.handle.renderFrame(10);
    const narrowRes = narrow.handle.renderFrame(10);
    assert.equal(wideRes.instanceCount, 1, 'wide viewport matches screen and (min-width: 500px)');
    assert.equal(wideRes.drawCalls, 1);
    assert.equal(narrowRes.instanceCount, 0, 'narrow viewport must not match via bare screen group');
    assert.equal(narrowRes.drawCalls, 0);
    const [instance] = decodeDrawInstances(wide.gl);
    assertClose(assert, instance.posSize[2], 50);
    assert.ok(colorMatches(instance.color, [0, 1, 0, 1]));
  } finally {
    closeHandle(wide.handle);
    closeHandle(narrow.handle);
  }
});

test('@media height and nested min-height queries evaluate against viewport height', () => {
  const exactHtml = [
    '<style>@media (height: 600px) { .h { width: 40px; height: 20px; background: #0000ff; } }</style>',
    '<div class="h"></div>',
  ].join('');
  const exact = build({ html: exactHtml, viewport: { width: 800, height: 600, dpr: 1 } });
  const shorter = build({ html: exactHtml, viewport: { width: 800, height: 500, dpr: 1 } });
  try {
    const exactRes = exact.handle.renderFrame(10);
    assert.equal(exactRes.instanceCount, 1);
    assert.equal(exactRes.drawCalls, 1);
    const [instance] = decodeDrawInstances(exact.gl);
    assertClose(assert, instance.posSize[2], 40);
    assert.ok(colorMatches(instance.color, [0, 0, 1, 1]));
    assert.equal(shorter.handle.renderFrame(10).instanceCount, 0, 'height:600px must not match 500px viewport');
  } finally {
    closeHandle(exact.handle);
    closeHandle(shorter.handle);
  }

  const nestedHtml = [
    '<style>',
    '@media screen, print {',
    '  @media (min-height: 600px) {',
    '    .tall { width: 60px; height: 20px; background: #ff8000; }',
    '  }',
    '}',
    '</style>',
    '<div class="tall"></div>',
  ].join('');
  const tallScreen = build({ html: nestedHtml, viewport: { width: 800, height: 700, dpr: 1 } });
  const shortScreen = build({ html: nestedHtml, viewport: { width: 800, height: 500, dpr: 1 } });
  try {
    assert.equal(tallScreen.handle.renderFrame(10).instanceCount, 1, 'nested min-height matches tall viewport');
    assert.equal(shortScreen.handle.renderFrame(10).instanceCount, 0, 'nested min-height rejects short viewport');
  } finally {
    closeHandle(tallScreen.handle);
    closeHandle(shortScreen.handle);
  }
});

test('escaped comma in a selector stays one complex selector instead of splitting the list', () => {
  const single = compileCssTextsToRules([String.raw`.a\,b { width: 40px; height: 20px; background: #00ff00; }`]);
  assert.equal(single.rules.length, 1);
  assert.equal(single.rules[0].selector, String.raw`.a\,b`);
  assert.equal(single.stats.ruleCount, 1);
  assert.equal(single.stats.skippedSelectors.length, 0, 'escaped comma must not split into selectors');
  assert.equal(single.stats.skippedRules, 0);

  const mixed = compileCssTextsToRules([String.raw`.a\,b, .ok { color: red; }`]);
  assert.equal(mixed.rules.length, 1);
  assert.equal(mixed.rules[0].selector, String.raw`.a\,b, .ok`);
  assert.equal(mixed.stats.skippedSelectors.length, 0);
  assert.deepEqual(
    splitTopLevelCss(String.raw`.a\,b, .ok`, ','),
    [String.raw`.a\,b`, ' .ok'],
  );

  const recovery = compileCssTextsToRules([String.raw`.bad..syntax, .a\,b { color: blue; }`]);
  assert.equal(recovery.rules.length, 1);
  assert.equal(recovery.rules[0].selector, String.raw`.a\,b`);
  assert.equal(recovery.stats.skippedSelectors.length, 1);
  assert.equal(recovery.stats.skippedSelectors[0].selector, '.bad..syntax');

  const { gl, handle } = build({
    html: [
      String.raw`<style>.a\,b { width: 40px; height: 20px; background: #00ff00; }</style>`,
      '<b style="display:block;width:10px;height:10px;background:#ff0000"></b>',
      '<div class="a,b"></div>',
    ].join(''),
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(handle.getStats().css.skippedSelectors.length, 0, 'escaped selector is valid as a whole');
    const instances = decodeDrawInstances(gl);
    const green = instances.filter((inst) => colorMatches(inst.color, [0, 1, 0, 1]));
    const red = instances.filter((inst) => colorMatches(inst.color, [1, 0, 0, 1]));
    assert.equal(green.length, 1, 'exactly the div with class "a,b" gets the green rule');
    assertClose(assert, green[0].posSize[2], 40, 1e-4, 'escaped-comma class width');
    assertClose(assert, green[0].posSize[3], 20, 1e-4, 'escaped-comma class height');
    assert.equal(red.length, 1, 'the <b> element keeps only its own inline style');
    assertClose(assert, red[0].posSize[2], 10, 1e-4, '<b> width');
    assertClose(assert, red[0].posSize[3], 10, 1e-4, '<b> height');
    assert.equal(instances.length, 2, 'bare <b> tag must not match the corrupted selector "b"');
  } finally {
    closeHandle(handle);
  }
});

test('escaped comma in media queries does not split OR groups', () => {
  assert.deepEqual(
    splitTopLevelCss(String.raw`screen\,print, print`, ','),
    [String.raw`screen\,print`, ' print'],
  );
  assert.equal(
    combineMediaQueries(String.raw`screen\,print, print`, '(min-width: 500px)'),
    String.raw`screen\,print and (min-width: 500px), print and (min-width: 500px)`,
  );
  assert.equal(
    combineMediaQueries(String.raw`screen\,print`, '(min-width: 500px)'),
    String.raw`screen\,print and (min-width: 500px)`,
  );
});
