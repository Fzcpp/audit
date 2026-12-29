import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FONT_STACK_ERROR,
  FontStackError,
  parseFontFamilyList,
  facesFromCatalog,
  matchFontFace,
  WINDOWS_FONT_CATALOG,
  createFontStack,
} from '../../src/air-font-stack/index.mjs';

// M28: parser/matcher caches must be behavior-transparent. Returning a fresh
// array per public call keeps the caches from leaking mutation across
// callers, and memoized normalization must never hide invalid faces or
// silently accept inputs the uncached path rejected.

test('M28 parseFontFamilyList cached path returns fresh mutable copies', () => {
  const value = '"Segoe UI", "Microsoft YaHei", sans-serif';
  const first = parseFontFamilyList(value);
  const second = parseFontFamilyList(value);
  assert.deepEqual(first, ['Segoe UI', 'Microsoft YaHei', 'sans-serif']);
  assert.deepEqual(second, first);
  assert.notEqual(first, second);
  first.push('Injected');
  first[0] = 'Mutated';
  assert.deepEqual(parseFontFamilyList(value), ['Segoe UI', 'Microsoft YaHei', 'sans-serif']);
  assert.deepEqual(second, ['Segoe UI', 'Microsoft YaHei', 'sans-serif']);
});

test('M28 parseFontFamilyList failures are not cached as successes', () => {
  assert.throws(
    () => parseFontFamilyList('Arial,'),
    (err) => err instanceof FontStackError && err.code === FONT_STACK_ERROR.INVALID_CSS_VALUE,
  );
  assert.throws(
    () => parseFontFamilyList('Arial,'),
    (err) => err instanceof FontStackError && err.code === FONT_STACK_ERROR.INVALID_CSS_VALUE,
  );
  assert.deepEqual(parseFontFamilyList('Arial'), ['Arial']);
});

test('M28 parseFontFamilyList overflows the bounded cache without corruption', () => {
  for (let i = 0; i < 2200; i += 1) {
    assert.deepEqual(parseFontFamilyList(`"Family ${i}", Arial`), [`Family ${i}`, 'Arial']);
  }
  assert.deepEqual(parseFontFamilyList('"Segoe UI", sans-serif'), ['Segoe UI', 'sans-serif']);
  assert.deepEqual(parseFontFamilyList('"Family 0", Arial'), ['Family 0', 'Arial']);
});

test('M28 facesFromCatalog caches per catalog identity but returns fresh arrays', () => {
  const catalog = { Custom: [{ file: 'custom.ttf', weight: 600, style: 'italic' }] };
  const first = facesFromCatalog(catalog);
  const second = facesFromCatalog(catalog);
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.equal(first[0], second[0]);
  assert.notEqual(first, second);
  first.pop();
  assert.equal(facesFromCatalog(catalog).length, 1);

  // The frozen default catalog takes the same cached path.
  const a = facesFromCatalog(WINDOWS_FONT_CATALOG);
  const b = facesFromCatalog();
  assert.equal(a.length, b.length);
  assert.equal(a[0], b[0]);
});

test('M28 facesFromCatalog never caches an invalid catalog', () => {
  const bad = { Broken: { file: 'broken.ttf', weight: 0 } };
  assert.throws(
    () => facesFromCatalog(bad),
    (err) => err instanceof FontStackError && err.code === FONT_STACK_ERROR.INVALID_CATALOG,
  );
  bad.Broken.weight = 400;
  const faces = facesFromCatalog(bad);
  assert.equal(faces.length, 1);
  assert.equal(faces[0].weight, 400);
});

test('M28 matchFontFace memoized normalization still validates every face', () => {
  const good = { weight: 400, style: 'normal' };
  assert.equal(matchFontFace([good], { weight: 400 }), good);
  // A bad face after a good one must still throw on every call.
  for (let i = 0; i < 2; i += 1) {
    assert.throws(
      () => matchFontFace([good, { weight: 0 }], { weight: 400 }),
      (err) => err instanceof FontStackError && err.code === FONT_STACK_ERROR.INVALID_FACE,
    );
    assert.throws(
      () => matchFontFace([good, { style: 'slanted' }], { weight: 400 }),
      (err) => err instanceof FontStackError && err.code === FONT_STACK_ERROR.INVALID_FACE,
    );
    assert.throws(
      () => matchFontFace([good, null], { weight: 400 }),
      (err) => err instanceof FontStackError && err.code === FONT_STACK_ERROR.INVALID_FACE,
    );
  }
  // Fixing the bad face makes it selectable (failures were not cached).
  const fixed = { weight: 700, style: 'normal' };
  assert.equal(matchFontFace([good, fixed], { weight: 700 }), fixed);
});

test('M28 matchFontFace repeated calls keep first-in-order tie-breaking', () => {
  const a = { id: 'a', weight: 400, style: 'normal' };
  const b = { id: 'b', weight: 400, style: 'normal' };
  const faces = [a, b];
  for (let i = 0; i < 3; i += 1) {
    assert.equal(matchFontFace(faces, { weight: 400, style: 'normal' }), a);
    assert.equal(matchFontFace(faces, { weight: 500, style: 'normal' }), a);
    assert.equal(matchFontFace(faces, { weight: 300, style: 'normal' }), a);
  }
  assert.equal(matchFontFace([b, a], { weight: 400 }), b);
});

test('M28 resolveChain repeated and overflowed strings stay stable', () => {
  const stack = createFontStack();
  const value = '"Segoe UI", Arial, sans-serif';
  const first = stack.resolveChain(value, { weight: 700 });
  first.push({ family: 'Injected' });
  const second = stack.resolveChain(value, { weight: 700 });
  // Arial and sans-serif (-> Arial) deduplicate to the same face object.
  assert.equal(second.length, 2);
  assert.deepEqual(second.map((face) => face.family), ['Segoe UI', 'Arial']);

  for (let i = 0; i < 2200; i += 1) {
    assert.deepEqual(
      stack.resolveChain(`"Family ${i}", Arial`).map((face) => face.family),
      ['Arial'],
    );
  }
  assert.deepEqual(
    stack.resolveChain(value, { weight: 700 }).map((face) => face.family),
    ['Segoe UI', 'Arial'],
  );
});

test('M28 resolveChain caches do not leak quoted-generic literal semantics', () => {
  const stack = createFontStack();
  // Quoted "sans-serif" stays a literal family (unknown -> skipped);
  // unquoted sans-serif resolves to Arial. Order of calls must not matter.
  assert.deepEqual(stack.resolveChain('"sans-serif", Arial').map((f) => f.family), ['Arial']);
  assert.deepEqual(stack.resolveChain('sans-serif, Arial').map((f) => f.family), ['Arial']);
  assert.deepEqual(stack.resolveChain('Arial, "sans-serif"').map((f) => f.family), ['Arial']);
  assert.equal(stack.resolveChain('SANS-SERIF')[0].family, 'Arial');
  assert.equal(stack.resolveChain('Arial')[0].family, 'Arial');
});

test('M28 coverageChain with null options still fails closed as before', () => {
  const stack = createFontStack();
  assert.throws(
    () => stack.resolveChain('Arial', null),
    (err) => err instanceof FontStackError && err.code === FONT_STACK_ERROR.INVALID_OPTIONS,
  );
  const face = {
    family: 'Arial', weight: 400, style: 'normal', file: 'arial.ttf', bytes: new Uint8Array([0]),
  };
  const covered = createFontStack({
    faces: [face],
    cjkAutoFallback: false,
    cmapDetector: () => true,
  });
  assert.equal(covered.hasCodePoint(face, 0x41), true);
});
