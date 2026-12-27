import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FONT_STACK_ERROR,
  FontStackError,
  GENERIC_FONT_FAMILIES,
  resolveGenericFamily,
  createFontStack,
} from '../../src/air-font-stack/index.mjs';

function assertStackError(fn, code, message) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof FontStackError, `${message ?? ''}: expected FontStackError, got ${err && err.name}`);
    assert.equal(err.code, code);
    assert.equal(err.errorCode, code);
    return true;
  }, message);
}

test('genericFamilies override remaps a generic keyword for this stack only', () => {
  const custom = createFontStack({ genericFamilies: { serif: 'Arial' } });
  assert.deepEqual(custom.resolveChain('serif').map((f) => f.family), ['Arial']);
  assert.deepEqual(custom.resolveChain('sans-serif').map((f) => f.family), ['Arial']);
  const plain = createFontStack();
  assert.deepEqual(plain.resolveChain('serif').map((f) => f.family), ['Times New Roman']);
  assert.equal(resolveGenericFamily('serif'), 'Times New Roman');
  assert.equal(GENERIC_FONT_FAMILIES.serif, 'Times New Roman');
});

test('genericFamilies keys are trimmed and lowercased, values trimmed', () => {
  const stack = createFontStack({ genericFamilies: { '  SERIF ': '  Arial  ' } });
  assert.deepEqual(stack.resolveChain('serif').map((f) => f.family), ['Arial']);
  assert.deepEqual(stack.resolveChain('SERIF').map((f) => f.family), ['Arial']);
});

test('genericFamilies can map vendor names without touching literal fallback order', () => {
  const stack = createFontStack({ genericFamilies: { '-apple-system': 'Segoe UI' } });
  assert.deepEqual(stack.resolveChain('-apple-system, Arial').map((f) => f.family), ['Segoe UI', 'Arial']);
  assert.deepEqual(stack.resolveChain('Arial, -apple-system').map((f) => f.family), ['Arial', 'Segoe UI']);
  const plain = createFontStack();
  assert.deepEqual(plain.resolveChain('-apple-system, Arial').map((f) => f.family), ['Arial']);
});

test('quoted string names stay literal under a custom generic map', () => {
  const literal = { family: 'serif', weight: 400, file: 'lit-serif.ttf' };
  const stack = createFontStack({
    faces: [literal, { family: 'Arial', weight: 400, file: 'arial.ttf' }],
    genericFamilies: { serif: 'Arial' },
  });
  assert.deepEqual(stack.resolveChain('"serif"'), [literal]);
  assert.deepEqual(stack.resolveChain('serif').map((f) => f.family), ['Arial']);
  assert.deepEqual(stack.resolveChain(['serif']).map((f) => f.family), ['Arial']);
});

test('genericFamilies override to an unknown family resolves to an empty chain slot', () => {
  const stack = createFontStack({ genericFamilies: { serif: 'No Such Family', monospace: 'Arial' } });
  assert.deepEqual(stack.resolveChain('serif, monospace, Arial').map((f) => f.family), ['Arial']);
});

test('genericFamilies rejects malformed shapes with INVALID_OPTIONS', () => {
  for (const bad of [null, [], 'serif', 42, true]) {
    assertStackError(() => createFontStack({ genericFamilies: bad }), FONT_STACK_ERROR.INVALID_OPTIONS, String(bad));
  }
  assertStackError(() => createFontStack({ genericFamilies: { serif: '' } }), FONT_STACK_ERROR.INVALID_OPTIONS);
  assertStackError(() => createFontStack({ genericFamilies: { serif: '   ' } }), FONT_STACK_ERROR.INVALID_OPTIONS);
  assertStackError(() => createFontStack({ genericFamilies: { serif: 42 } }), FONT_STACK_ERROR.INVALID_OPTIONS);
  assertStackError(() => createFontStack({ genericFamilies: { serif: null } }), FONT_STACK_ERROR.INVALID_OPTIONS);
  assertStackError(() => createFontStack({ genericFamilies: { '': 'Arial' } }), FONT_STACK_ERROR.INVALID_OPTIONS);
  assertStackError(() => createFontStack({ genericFamilies: { '   ': 'Arial' } }), FONT_STACK_ERROR.INVALID_OPTIONS);
});

test('genericFamilies option is additive: omitted option keeps every default mapping', () => {
  const stack = createFontStack({ genericFamilies: {} });
  assert.deepEqual(stack.resolveChain('serif').map((f) => f.family), ['Times New Roman']);
  assert.deepEqual(stack.resolveChain('system-ui').map((f) => f.family), ['Segoe UI']);
  assert.deepEqual(stack.resolveChain(String.raw`s\65 rif`).map((f) => f.family), ['Times New Roman']);
});

test('a 1200-name stack stays linear under a custom generic map', () => {
  const stack = createFontStack({ genericFamilies: { serif: 'Arial' } });
  const names = [];
  for (let i = 0; i < 1200; i += 1) names.push('serif');
  names.push('Arial', 'sans-serif');
  assert.deepEqual(stack.resolveChain(names).map((f) => f.family), ['Arial']);
  const parts = [];
  for (let i = 0; i < 1200; i += 1) parts.push(String.raw`s\65 rif`);
  assert.deepEqual(stack.resolveChain(parts.join(', ')).map((f) => f.family), ['Arial']);
});
