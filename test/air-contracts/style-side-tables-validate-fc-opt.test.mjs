import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  SIDE_TABLE_KIND,
  SIDE_V2_GRADIENT_KIND,
  SIDE_V2_GRADIENT_SHAPE,
  SIDE_V2_UNIT,
  createSideTables,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  addSideRow,
  collectSideRowErrors,
  collectSideTablesErrors,
  validateSideRow,
} from '../../src/air-contracts/style-side-tables-validate.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const SRC_PATH = new URL('../../src/air-contracts/style-side-tables-validate.mjs', import.meta.url);
const SRC_TEXT = readFileSync(SRC_PATH, 'utf8');

const len = (value, unit) => ({ value, unit });

function validGradient(overrides = {}) {
  return {
    kind: SIDE_V2_GRADIENT_KIND.linear,
    angle: len(90, 1),
    center: { x: len(50, 2), y: len(50, 2) },
    end: { x: len(0, 0), y: len(0, 0) },
    shape: SIDE_V2_GRADIENT_SHAPE.unset,
    sizeKind: 0,
    sizeX: len(0, 0),
    sizeY: len(0, 0),
    stops: [
      { offset: len(0, 2), color: [1, 0, 0, 1] },
      { offset: len(1, 2), color: [0, 0, 1, 1] },
    ],
    ...overrides,
  };
}

test('M1253 ADR-037 source hygiene: no swallow catches, no fallback strings, BASE_SHA pinned, LF, no node: imports', () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(SRC_TEXT.includes('\r'), false, 'source must be LF only');
  assert.equal(SRC_TEXT.includes('node:'), false, 'source must not mention node:');
  assert.equal(/\bcatch\s*\{/.test(SRC_TEXT), false, 'bare catch {} swallow is forbidden');
  assert.equal(/catch\s*\([^)]*\)\s*\{\s*(?:return\b|errors\.push)/.test(SRC_TEXT), false, 'catch must never return a fallback or push into errors');
  assert.equal(SRC_TEXT.includes('hostile input could not be validated'), false, 'generic fallback error strings must be removed');
  assert.equal(/export\s+function\s+collectSideRowErrors\s*\(\s*tableKind\s*,\s*row\s*\)/.test(SRC_TEXT), true);
  assert.equal(/export\s+function\s+collectSideTablesErrors\s*\(\s*tables\s*\)/.test(SRC_TEXT), true);
  assert.equal(/export\s+function\s+validateSideRow\s*\(\s*tableKind\s*,\s*row\s*\)/.test(SRC_TEXT), true);
  assert.equal(/export\s+function\s+addSideRow\s*\(\s*tables\s*,\s*tableKind\s*,\s*row\s*\)/.test(SRC_TEXT), true);
  assert.equal(collectSideRowErrors.length, 2);
  assert.equal(collectSideTablesErrors.length, 1);
  assert.equal(validateSideRow.length, 2);
  assert.equal(addSideRow.length, 3);
});

test('M1253 valid rows and containers pass on the single path and keep the string[] contract', () => {
  assert.deepEqual(collectSideRowErrors('gradients', validGradient()), []);
  assert.equal(validateSideRow('gradients', validGradient()), true);
  const tables = createSideTables();
  assert.equal(addSideRow(tables, 'gradients', validGradient()), 1);
  assert.deepEqual(collectSideTablesErrors(tables), []);
  for (const kind of SIDE_TABLE_KIND) {
    assert.deepEqual(collectSideRowErrors(kind, null), [`${kind} row must be a plain object, got null`]);
  }
});

test('M1253 non-exceptional invalid data still returns structured error strings without throwing', () => {
  const badUnit = validGradient({ angle: len(90, 9999) });
  const unitErrors = collectSideRowErrors('gradients', badUnit);
  assert.ok(Array.isArray(unitErrors) && unitErrors.length > 0);
  assert.throws(() => validateSideRow('gradients', badUnit), RangeError);

  const badShape = validGradient({ extra: 1 });
  const shapeErrors = collectSideRowErrors('gradients', badShape);
  assert.ok(shapeErrors.some((e) => e.includes('extra is not a declared field')));
  assert.throws(() => validateSideRow('gradients', badShape), TypeError);

  const revokedInData = Proxy.revocable({}, {});
  revokedInData.revoke();
  const tablesWithInvalidRow = createSideTables();
  tablesWithInvalidRow.gradients = [validGradient({ sizeKind: 'bad' })];
  const tableErrors = collectSideTablesErrors(tablesWithInvalidRow);
  assert.ok(tableErrors.length > 0 && tableErrors[0].startsWith('side tables.gradients[0]:'));
  assert.throws(() => collectSideTablesErrors(revokedInData.proxy), (err) => err instanceof TypeError && err.cause !== undefined);
});

test('M1253 negative mutation: throwing getter inside linear pxTerm is never swallowed into a valid/skip fallback', () => {
  let getterCalls = 0;
  const originalBoom = new Error('pxTerm getter exploded');
  const linearLength = { value: 12, unit: SIDE_V2_UNIT.linear };
  Object.defineProperty(linearLength, 'pxTerm', {
    enumerable: true,
    get() {
      getterCalls += 1;
      throw originalBoom;
    },
  });
  const mutated = validGradient({ angle: linearLength });

  assert.throws(
    () => collectSideRowErrors('gradients', mutated),
    (err) => {
      assert.ok(err instanceof TypeError, `expected TypeError, got ${err && err.constructor && err.constructor.name}`);
      assert.equal(err.cause, originalBoom, 'original failure must be preserved as cause');
      assert.equal(err.message.includes('must be a finite number'), false, 'fallback validation error must never be synthesized');
      return true;
    },
  );
  assert.ok(getterCalls > 0, 'mutation must actually exercise the throwing getter');
  assert.throws(
    () => validateSideRow('gradients', mutated),
    (err) => err instanceof TypeError && err.cause === originalBoom,
  );
  assert.throws(
    () => addSideRow(createSideTables(), 'gradients', mutated),
    (err) => err instanceof TypeError && err.cause === originalBoom,
  );
});

test('M1253 negative mutation: Proxy ownKeys trap and nested throwing getter fail closed with cause', () => {
  const trapBoom = new Error('ownKeys trap denied');
  const rowWithTrap = new Proxy(validGradient(), {
    ownKeys() {
      throw trapBoom;
    },
  });
  assert.throws(
    () => collectSideRowErrors('gradients', rowWithTrap),
    (err) => err instanceof TypeError && err.cause === trapBoom,
  );
  assert.throws(
    () => validateSideRow('gradients', rowWithTrap),
    (err) => err instanceof TypeError && err.cause === trapBoom,
  );

  const nestedBoom = new Error('stop color length getter failed');
  const stop = { offset: len(0, 2), color: [1, 0, 0, 1] };
  Object.defineProperty(stop, 'color', {
    enumerable: true,
    get() {
      throw nestedBoom;
    },
  });
  const nestedRow = validGradient({ stops: [stop] });
  assert.throws(
    () => collectSideRowErrors('gradients', nestedRow),
    (err) => err instanceof TypeError && err.cause === nestedBoom,
  );

  const tables = createSideTables();
  tables.images = [1];
  const revokedNested = Proxy.revocable({}, {});
  revokedNested.revoke();
  tables.shadows = [revokedNested.proxy];
  assert.throws(
    () => collectSideTablesErrors(tables),
    (err) => err instanceof TypeError && err.cause instanceof TypeError,
  );
});
