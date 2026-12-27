import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GENERIC_FONT_FAMILIES,
  resolveGenericFamily,
  parseFontFamilyList,
  createFontStack,
} from '../../src/air-font-stack/index.mjs';

test('quoted generic keywords resolve literally, not through the generic map', () => {
  const stack = createFontStack();
  assert.deepEqual(stack.resolveChain('"serif"').map((f) => f.family), []);
  assert.deepEqual(stack.resolveChain('serif').map((f) => f.family), ['Times New Roman']);
  assert.deepEqual(stack.resolveChain('"sans-serif"').map((f) => f.family), []);
  assert.deepEqual(stack.resolveChain("'monospace'").map((f) => f.family), []);
});

test('unquoted escaped generic keywords resolve generically on the decoded string', () => {
  const stack = createFontStack();
  assert.deepEqual(stack.resolveChain(String.raw`s\65 rif`).map((f) => f.family), ['Times New Roman']);
  assert.deepEqual(stack.resolveChain(String.raw`\73 erif`).map((f) => f.family), ['Times New Roman']);
  assert.deepEqual(stack.resolveChain(String.raw`s\61 ns-serif`).map((f) => f.family), ['Arial']);
  assert.deepEqual(stack.resolveChain(String.raw`system-\75 i`).map((f) => f.family), ['Segoe UI']);
  assert.deepEqual(stack.resolveChain(String.raw`S\45 RIF`).map((f) => f.family), ['Times New Roman']);
});

test('literal face named as a generic keyword wins only for quoted input', () => {
  const literal = { family: 'serif', weight: 400, file: 'lit-serif.ttf' };
  const times = { family: 'Times New Roman', weight: 400, file: 'times.ttf' };
  const stack = createFontStack({ faces: [literal, times] });
  assert.deepEqual(stack.resolveChain('"serif"'), [literal]);
  assert.deepEqual(stack.resolveChain(String.raw`s\65 rif`), [times]);
  assert.deepEqual(stack.resolveChain(String.raw`\73 erif`), [times]);
  assert.deepEqual(stack.resolveChain('serif'), [times]);
});

test('escaped non-generic names keep literal lookup', () => {
  const stack = createFontStack();
  assert.deepEqual(stack.resolveChain(String.raw`Ari\61 l`).map((f) => f.family), ['Arial']);
  assert.deepEqual(stack.resolveChain(String.raw`Micr\6f soft YaHei`).map((f) => f.family), ['Microsoft YaHei']);
});

test('parsed arrays resolve purely by value, ignoring original quoting', () => {
  const stack = createFontStack();
  assert.deepEqual(stack.resolveChain(parseFontFamilyList('"serif"')).map((f) => f.family), ['Times New Roman']);
  assert.deepEqual(stack.resolveChain([...parseFontFamilyList('"serif"')]).map((f) => f.family), ['Times New Roman']);
  assert.deepEqual(stack.resolveChain(parseFontFamilyList('"serif", Arial')).map((f) => f.family), ['Times New Roman', 'Arial']);
  assert.deepEqual(stack.resolveChain(parseFontFamilyList(String.raw`s\65 rif, Arial`)).map((f) => f.family), ['Times New Roman', 'Arial']);
});

test('mutation, spread, reorder and replacement cannot leak stale kind metadata', () => {
  const stack = createFontStack();
  const parsed = parseFontFamilyList('Arial, "serif"');
  const reversed = [...parsed].reverse();
  assert.deepEqual(stack.resolveChain(reversed).map((f) => f.family), ['Times New Roman', 'Arial']);
  const replaced = [...parsed];
  replaced[1] = 'monospace';
  assert.deepEqual(stack.resolveChain(replaced).map((f) => f.family), ['Arial', 'Consolas']);
  const mutated = parseFontFamilyList('Arial, "serif"');
  mutated[1] = 'monospace';
  assert.deepEqual(stack.resolveChain(mutated).map((f) => f.family), ['Arial', 'Consolas']);
  const mutatedQuoted = parseFontFamilyList('Arial, "serif"');
  mutatedQuoted[0] = 'sans-serif';
  assert.deepEqual(stack.resolveChain(mutatedQuoted).map((f) => f.family), ['Arial', 'Times New Roman']);
});

test('resolveChain string input keeps quoted-literal vs generic distinction', () => {
  const stack = createFontStack();
  assert.deepEqual(stack.resolveChain('"serif"').map((f) => f.family), []);
  assert.deepEqual(stack.resolveChain('Arial, "serif"').map((f) => f.family), ['Arial']);
  assert.deepEqual(stack.resolveChain('"serif", serif').map((f) => f.family), ['Times New Roman']);
});

test('hand-built family arrays keep legacy generic resolution', () => {
  const stack = createFontStack();
  assert.deepEqual(stack.resolveChain(['serif']).map((f) => f.family), ['Times New Roman']);
  assert.deepEqual(stack.resolveChain(['"serif"']).map((f) => f.family), []);
  assert.deepEqual(stack.resolveChain(['-apple-system']).map((f) => f.family), []);
});

test('vendor system-ui names are ordinary literal names, not generic keywords', () => {
  assert.equal(resolveGenericFamily('-apple-system'), null);
  assert.equal(resolveGenericFamily('BlinkMacSystemFont'), null);
  assert.equal(resolveGenericFamily('blinkmacsystemfont'), null);
  assert.equal(Object.prototype.hasOwnProperty.call(GENERIC_FONT_FAMILIES, '-apple-system'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(GENERIC_FONT_FAMILIES, 'blinkmacsystemfont'), false);
  const stack = createFontStack();
  assert.deepEqual(stack.resolveChain('-apple-system').map((f) => f.family), []);
  assert.deepEqual(stack.resolveChain('BlinkMacSystemFont').map((f) => f.family), []);
  assert.deepEqual(stack.resolveChain('-apple-system, Arial').map((f) => f.family), ['Arial']);
  assert.deepEqual(stack.resolveChain('-apple-system, BlinkMacSystemFont, Roboto, sans-serif').map((f) => f.family), ['Arial']);
});

test('literal faces named -apple-system or BlinkMacSystemFont stay reachable', () => {
  const apple = { family: '-apple-system', weight: 400, file: 'lit-apple.ttf' };
  const blink = { family: 'BlinkMacSystemFont', weight: 400, file: 'lit-blink.ttf' };
  const arial = { family: 'Arial', weight: 400, file: 'arial.ttf' };
  const stack = createFontStack({ faces: [apple, blink, arial] });
  assert.deepEqual(stack.resolveChain('-apple-system'), [apple]);
  assert.deepEqual(stack.resolveChain('BlinkMacSystemFont'), [blink]);
  assert.deepEqual(stack.resolveChain('"-apple-system"'), [apple]);
  assert.deepEqual(stack.resolveChain(['-apple-system']), [apple]);
  assert.deepEqual(stack.resolveChain('-apple-system, Arial'), [apple, arial]);
});

test('parseFontFamilyList output stays byte-identical for kind-tracked inputs', () => {
  assert.deepEqual(parseFontFamilyList('"serif", sans-serif'), ['serif', 'sans-serif']);
  assert.deepEqual(parseFontFamilyList(String.raw`s\65 rif, Arial`), ['serif', 'Arial']);
  assert.deepEqual(parseFontFamilyList('Arial, "Segoe UI", serif'), ['Arial', 'Segoe UI', 'serif']);
  assert.deepEqual(parseFontFamilyList('-apple-system, BlinkMacSystemFont'), ['-apple-system', 'BlinkMacSystemFont']);
});

test('long quoted/escaped generic stacks stay linear and deduplicated', () => {
  const stack = createFontStack();
  const parts = [];
  for (let i = 0; i < 1200; i += 1) parts.push(`"serif"`);
  parts.push('serif', String.raw`s\65 rif`, 'Arial', 'sans-serif');
  const chain = stack.resolveChain(parts.join(', '));
  assert.deepEqual(chain.map((f) => f.family), ['Times New Roman', 'Arial']);
});

test('array chain of 1200 quoted-form names stays linear and value-based', () => {
  const stack = createFontStack();
  const names = [];
  for (let i = 0; i < 1200; i += 1) names.push('serif');
  names.push('Arial', 'sans-serif');
  assert.deepEqual(stack.resolveChain(names).map((f) => f.family), ['Times New Roman', 'Arial']);
});
