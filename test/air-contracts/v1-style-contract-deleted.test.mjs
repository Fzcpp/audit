// M513 (S6-5d): v1 80-word StyleRecord contract is deleted.
//
// Pins the post-deletion shape of `src/air-contracts/style-contract.mjs`:
//   - no v1 slot-map / accessor / factory tokens survive in the source;
//   - the module namespace drops every deleted export while keeping AUX_NONE
//     and all pure CSS enum objects;
//   - the air-contracts barrel and validate.mjs still load and validate clean;
//   - render-plan-base `isStyleRecord` keeps its exact behavior with a local
//     byte floor and its named export surface unchanged;
//   - no src/ or tools/ module statically imports a deleted name, and every
//     src/ module still imports cleanly (catches missed re-export breaks).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STYLE_CONTRACT_PATH = path.join(ROOT, 'src', 'air-contracts', 'style-contract.mjs');

const DELETED_EXPORTS = [
  'STYLE_STRIDE_U32',
  'STYLE_RECORD_BYTES',
  'STYLE_U32',
  'STYLE_U32_KIND',
  'STYLE_FIELD_ENUM',
  'TRANSFORM_MATRIX_LEN',
  'readStyleF32',
  'writeStyleF32',
  'readStyleU32',
  'writeStyleU32',
  'readStyleI32',
  'writeStyleI32',
  'createStyleRecord',
  'writeStyleDefaults',
];

const RETAINED_ENUMS = [
  'DISPLAY',
  'POSITION',
  'UNIT',
  'OVERFLOW',
  'FLEX_DIRECTION',
  'FLEX_WRAP',
  'ALIGN',
  'JUSTIFY',
  'TEXT_ALIGN',
  'WHITE_SPACE',
  'TEXT_TRANSFORM',
  'VISIBILITY',
  'POINTER_EVENTS',
  'BOX_SIZING',
  'BORDER_STYLE',
  'TRANSFORM_ORIGIN',
  'GRID_AUTO_FLOW',
  'GRID_TRACK_KIND',
];

const KEYWORD_ARRAY_EXPORTS = [
  'WHITE_SPACE_KEYWORDS',
  'WORD_BREAK_KEYWORDS',
  'OVERFLOW_WRAP_KEYWORDS',
];

const RENDER_PLAN_BASE_EXPORTS = [
  'BORDER_STYLE_BY_NAME',
  'DEFAULT_COLOR',
  'DEFAULT_UV',
  'DISPLAY_BY_NAME',
  'IDENTITY_MATRIX',
  'MAX_DEPTH',
  'NO_CLIP',
  'OVERFLOW_BY_NAME',
  'RENDER_PLAN_DEFAULT_ROOT_FONT_SIZE',
  'TRANSPARENT',
  'VISIBILITY_BY_NAME',
  'ZERO4',
  'childrenOf',
  'clamp01',
  'cloneExtraValue',
  'enumFrom',
  'enumKeyName',
  'exactInt',
  'finiteOr',
  'intersectScreenClip',
  'isStyleRecord',
  'matrixRecordCoeffs',
  'normalizeColor4',
  'normalizeMatrix',
  'normalizeRadius',
  'normalizeRect',
  'normalizeSides4',
  'numericHandle',
  'resolveSideRef',
  'resolveStyleGradientRaw',
  'resolveStyleShadowGrouped',
  'resolveStyleShadowSide',
  'resolveStyleTransformSide',
];

const VALIDATE_EXPORTS = ['validateAllContracts', 'validateSideRecordContracts'];

function walkMjs(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMjs(full, out);
    else if (entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

function parseImportNames(clause) {
  return clause
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((part) => part.split(/\s+as\s+/)[0].trim())
    .filter((name) => name !== '' && !name.startsWith('*'));
}

test('M513 style-contract.mjs source has no v1 slot-map or accessor tokens', () => {
  const source = readFileSync(STYLE_CONTRACT_PATH, 'utf8');
  for (const token of ['STYLE_U32', 'STYLE_STRIDE_U32', 'readStyle', 'writeStyle', 'createStyleRecord']) {
    assert.equal(source.includes(token), false, `style-contract.mjs still mentions ${token}`);
  }
});

test('M513 style-contract.mjs exports AUX_NONE, pure CSS enums, and shared text keyword arrays (no v1 slots)', async () => {
  const ns = await import(pathToFileURL(STYLE_CONTRACT_PATH).href);
  for (const name of DELETED_EXPORTS) {
    assert.equal(Object.prototype.hasOwnProperty.call(ns, name), false, `${name} must be gone`);
    assert.equal(ns[name], undefined, `${name} must not resolve`);
  }
  assert.equal(ns.AUX_NONE, 0xffffffff);
  for (const name of RETAINED_ENUMS) {
    const en = ns[name];
    assert.ok(en && typeof en === 'object', `${name} must stay exported`);
    assert.equal(Object.isFrozen(en), true, `${name} must stay frozen`);
    for (const value of Object.values(en)) assert.equal(Number.isInteger(value), true, `${name} values must be integers`);
  }
  for (const name of KEYWORD_ARRAY_EXPORTS) {
    assert.ok(Array.isArray(ns[name]), `${name} must be exported as an array`);
    assert.equal(Object.isFrozen(ns[name]), true, `${name} must stay frozen`);
  }
  // Spot-check values that downstream layout/render tables depend on.
  assert.equal(ns.DISPLAY.NONE, 0);
  assert.equal(ns.DISPLAY.BLOCK, 1);
  assert.equal(ns.DISPLAY.TABLE, 9);
  assert.equal(ns.DISPLAY.TABLE_CAPTION, 18);
  assert.equal(ns.POSITION.STICKY, 4);
  assert.equal(ns.UNIT.NONE, 7);
  assert.equal(ns.OVERFLOW.CLIP, 4);
  assert.equal(ns.FLEX_DIRECTION.COLUMN_REVERSE, 3);
  assert.equal(ns.FLEX_WRAP.WRAP_REVERSE, 2);
  assert.equal(ns.ALIGN.NORMAL, 7);
  assert.equal(ns.JUSTIFY.NORMAL, 6);
  assert.equal(ns.TEXT_ALIGN.END, 5);
  assert.equal(ns.WHITE_SPACE.PRE_LINE, 4);
  assert.equal(ns.TEXT_TRANSFORM.CAPITALIZE, 3);
  assert.equal(ns.VISIBILITY.COLLAPSE, 2);
  assert.equal(ns.POINTER_EVENTS.NONE, 1);
  assert.equal(ns.BOX_SIZING.BORDER_BOX, 1);
  assert.equal(ns.BORDER_STYLE.DOTTED, 3);
  assert.equal(ns.TRANSFORM_ORIGIN.LENGTH_PAIR, 10);
  assert.equal(ns.GRID_AUTO_FLOW.COLUMN_DENSE, 3);
  assert.equal(ns.GRID_TRACK_KIND.LINE_NAMES, 8);
  assert.deepEqual(Object.keys(ns).sort(), ['AUX_NONE', ...RETAINED_ENUMS, ...KEYWORD_ARRAY_EXPORTS].sort());
});

test('M513 air-contracts barrel and validate.mjs load and validate cleanly', async () => {
  const barrel = await import(pathToFileURL(path.join(ROOT, 'src', 'air-contracts', 'index.mjs')).href);
  for (const name of DELETED_EXPORTS) {
    assert.equal(Object.prototype.hasOwnProperty.call(barrel, name), false, `barrel re-exports deleted ${name}`);
  }
  assert.equal(barrel.AUX_NONE, 0xffffffff);
  assert.ok(barrel.DISPLAY && barrel.GRID_TRACK_KIND, 'barrel still re-exports the enums');

  const validate = await import(pathToFileURL(path.join(ROOT, 'src', 'air-contracts', 'validate.mjs')).href);
  assert.deepEqual(Object.keys(validate).sort(), [...VALIDATE_EXPORTS].sort());
  const result = validate.validateAllContracts();
  assert.equal(result.ok, true, `validateAllContracts errors: ${JSON.stringify(result.errors)}`);
  assert.deepEqual(result.errors, []);
  const side = validate.validateSideRecordContracts();
  assert.equal(side.ok, true, `validateSideRecordContracts errors: ${JSON.stringify(side.errors)}`);
});

test('M513 render-plan-base isStyleRecord behavior and export surface are unchanged', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'src', 'air-runtime', 'render-plan-base.mjs')).href);
  assert.deepEqual(Object.keys(mod).sort(), [...RENDER_PLAN_BASE_EXPORTS].sort());
  assert.equal(mod.isStyleRecord(new Uint32Array(80)), true);
  assert.equal(mod.isStyleRecord(new Uint32Array(128)), true);
  assert.equal(mod.isStyleRecord(new ArrayBuffer(512)), true);
  assert.equal(mod.isStyleRecord(new Uint32Array(79)), false);
  assert.equal(mod.isStyleRecord(new ArrayBuffer(319)), false);
  assert.equal(mod.isStyleRecord({}), false);
  assert.equal(mod.isStyleRecord(null), false);
  assert.equal(mod.isStyleRecord({ f32: new Float32Array(80), u32: new Uint32Array(80) }), true);
});

test('M513 no src/ or tools/ module imports a deleted symbol; all src/ modules load', async () => {
  const deleted = new Set(DELETED_EXPORTS);
  const styleContractImport = /(?:import|export)\s*\{([^}]*)\}\s*from\s*['"]([^'"]*style-contract\.mjs)['"]/gs;
  const barrelImport = /(?:import|export)\s*\{([^}]*)\}\s*from\s*['"]([^'"]*air-contracts(?:\/index\.mjs)?)['"]/gs;
  const offenders = [];

  for (const dir of ['src', 'tools']) {
    for (const file of walkMjs(path.join(ROOT, dir))) {
      const source = readFileSync(file, 'utf8');
      const rel = path.relative(ROOT, file).replace(/\\/g, '/');
      for (const re of [styleContractImport, barrelImport]) {
        re.lastIndex = 0;
        let match;
        while ((match = re.exec(source)) !== null) {
          const names = parseImportNames(match[1]);
          for (const name of names) {
            if (deleted.has(name)) offenders.push(`${rel} imports ${name}`);
          }
        }
      }
    }
  }
  assert.deepEqual(offenders, []);

  const srcFiles = walkMjs(path.join(ROOT, 'src'));
  assert.ok(srcFiles.length > 150, `expected the full src/ module set, got ${srcFiles.length}`);
  const failures = [];
  for (const file of srcFiles) {
    try {
      await import(pathToFileURL(file).href);
    } catch (error) {
      failures.push(`${path.relative(ROOT, file).replace(/\\/g, '/')}: ${error && error.message}`);
    }
  }
  assert.deepEqual(failures, []);
});
