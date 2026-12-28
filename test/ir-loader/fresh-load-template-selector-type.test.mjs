import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTemplatePackage,
  openTemplatePackage,
  validatePackage,
} from '../../src/ir-loader/index.mjs';

// Selector strictness for resolveTemplateIndex (load-template.mjs): templateId
// and templateKeyU32 must match with ===, so booleans / strings / objects must
// never be coerced into a numeric hit. templateIndex already guards with
// Number.isInteger; templateId '10' was previously rejected only because no
// row stored the string — a hand-crafted binary with id 10 must still reject
// templateId: true (which 10 == true-stack comparisons could otherwise hit
// when ids are 0/1) and templateKeyU32: true/false lookups entirely.

function fixture() {
  return buildTemplatePackage({
    templates: [
      { templateKeyU32: 0, templateId: 0, defaultBytes: { f32: [1] } },
      { templateKeyU32: 1, templateId: 1, defaultBytes: { f32: [2] } },
      { templateKeyU32: 202, templateId: 10, defaultBytes: { f32: [3] } },
    ],
  });
}

test('boolean selectors never coerce onto numeric ids/keys', () => {
  const bytes = fixture();
  assert.equal(validatePackage(bytes).valid, true, 'control: fixture itself is valid');
  assert.throws(() => openTemplatePackage(bytes, { templateId: true }), /not found/i);
  assert.throws(() => openTemplatePackage(bytes, { templateId: false }), /not found/i);
  assert.throws(() => openTemplatePackage(bytes, { templateKeyU32: true }), /not found/i);
  assert.throws(() => openTemplatePackage(bytes, { templateKeyU32: false }), /not found/i);
  assert.throws(() => openTemplatePackage(bytes, { templateIndex: true }), /out of range/i);
  assert.throws(() => openTemplatePackage(bytes, { templateIndex: false }), /out of range/i);
});

test('object / string / array selectors never coerce onto numeric ids/keys', () => {
  const bytes = fixture();
  for (const bad of ['0', '1', [0], [1], { valueOf: () => 0 }, { valueOf: () => 1 }]) {
    assert.throws(() => openTemplatePackage(bytes, { templateId: bad }), /not found/i, `templateId ${String(bad)}`);
    assert.throws(() => openTemplatePackage(bytes, { templateKeyU32: bad }), /not found/i, `templateKeyU32 ${String(bad)}`);
  }
});

test('exact numeric selectors still resolve (control, incl. id/key 0 and 1)', () => {
  const bytes = fixture();
  assert.equal(openTemplatePackage(bytes, { templateId: 0 }).templateIndex, 0);
  assert.equal(openTemplatePackage(bytes, { templateId: 1 }).templateIndex, 1);
  assert.equal(openTemplatePackage(bytes, { templateKeyU32: 0 }).templateIndex, 0);
  assert.equal(openTemplatePackage(bytes, { templateKeyU32: 1 }).templateIndex, 1);
  assert.equal(openTemplatePackage(bytes, { templateId: 10 }).templateIndex, 2);
  assert.equal(openTemplatePackage(bytes, { templateKeyU32: 202 }).templateIndex, 2);
});
