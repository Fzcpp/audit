import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTemplatePackage,
  createValidatedContext,
  isValidPackage,
  openTemplatePackage,
  validatePackage,
} from '../../src/ir-loader/index.mjs';

// options.expected: null/undefined mean "no expectation" on every path
// (fresh open, createValidatedContext, token reuse). Any other non-object
// value — including the falsy 0/false/'' — is rejected with the same
// TypeError by checkExpectedHashes, the single checker used by both the
// fresh and token paths, so neither path silently skips the expectation.

function fixture() {
  return buildTemplatePackage({
    schemaHash: 0x11223344,
    engineHash: 0x05060708,
    templates: [{ templateKeyU32: 1, templateId: 1, defaultBytes: { f32: [1] } }],
  });
}

test('expected: null behaves as no expectation on the fresh-open path', () => {
  const bytes = fixture();
  assert.equal(validatePackage(bytes, { expected: null }).valid, true);
  assert.equal(isValidPackage(bytes, { expected: null }), true);
  assert.equal(openTemplatePackage(bytes, { expected: null }).templateIndex, 0);
});

test('expected: null behaves as no expectation on the token paths', () => {
  const bytes = fixture();
  const token = createValidatedContext(bytes, { expected: null });
  assert.equal(validatePackage(bytes, { validatedContext: token, expected: null }).valid, true);
  assert.equal(openTemplatePackage(bytes, { validatedContext: token, expected: null }).templateIndex, 0);
});

test('non-object expected is rejected identically on fresh and token paths', () => {
  const bytes = fixture();
  const token = createValidatedContext(bytes);
  for (const bad of [42, 'x', 0, false, '']) {
    assert.throws(
      () => validatePackage(bytes, { expected: bad }),
      /options\.expected must be an object/i,
      `fresh path must reject expected=${String(bad)}`,
    );
    assert.throws(
      () => validatePackage(bytes, { validatedContext: token, expected: bad }),
      /options\.expected must be an object/i,
      `token path must reject expected=${String(bad)}`,
    );
    assert.throws(
      () => openTemplatePackage(bytes, { validatedContext: token, expected: bad }),
      /options\.expected must be an object/i,
      `token openTemplatePackage must reject expected=${String(bad)}`,
    );
    assert.equal(isValidPackage(bytes, { expected: bad }), false);
  }
});

test('expected: undefined behaves as no expectation on fresh and token paths', () => {
  const bytes = fixture();
  const token = createValidatedContext(bytes, { expected: undefined });
  assert.equal(validatePackage(bytes, { expected: undefined }).valid, true);
  assert.equal(validatePackage(bytes, { validatedContext: token, expected: undefined }).valid, true);
});

test('object expected still binds hashes; wrong value still rejected', () => {
  const bytes = fixture();
  assert.equal(validatePackage(bytes, { expected: { schemaHash: 0x11223344 } }).valid, true);
  assert.throws(
    () => validatePackage(bytes, { expected: { schemaHash: 0x11223345 } }),
    /schemaHash mismatch/i,
  );
});
