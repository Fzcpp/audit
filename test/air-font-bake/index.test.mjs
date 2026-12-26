import test from 'node:test';
import assert from 'node:assert/strict';
import * as api from '../../tools/air-font-bake/index.mjs';

test('air-font-bake index re-exports charset, subset and atlas-plan APIs', () => {
  const expectedFunctions = [
    'extractCharsetFromSite',
    'charsetFromText',
    'normalizeCharset',
    'unionCharsets',
    'charsetToTextFileContent',
    'writeCharsetTextFile',
    'codePointsToString',
    'charsetFromCodePoints',
    'isValidScalarCodePoint',
    'isControlCodePoint',
    'buildSubsetCommand',
    'buildInstancerCommand',
    'buildSelftestCommand',
    'resolveFontToolsPython',
    'runCommand',
    'checkFontRedistribution',
    'normalizeFontMode',
    'fsTypeFlags',
    'isOflRedistributableFsType',
    'planGlyphAtlas',
    'stringifyAtlasPlan',
    'selectPhase',
    'resolveGlyphQuad',
    'indexAtlasManifest',
    'buildRasterRequests',
    'createAtlasFromManifest',
  ];
  for (const name of expectedFunctions) {
    assert.equal(typeof api[name], 'function', `expected function export ${name}`);
  }

  assert.equal(typeof api.CharsetError, 'function');
  assert.equal(typeof api.FontPolicyError, 'function');
  assert.equal(typeof api.AtlasPlanError, 'function');
  assert.equal(api.PHASE_COUNT, 4);
  assert.equal(api.ATLAS_PLAN_SCHEMA, 'air-font-bake/atlas-plan/1');
  assert.equal(api.CHARSET_SCHEMA, 'air-font-bake/charset/1');
  assert.equal(api.DEFAULT_MAX_FILE_BYTES, 2 * 1024 * 1024);
  assert.equal(api.DEFAULT_PYTHON, 'python');
  assert.equal(api.SUBSET_NAME_IDS, '0,1,2,4,6,13,14');
  assert.equal(api.FONT_MODES.DISTRIBUTION, 'distribution');
  assert.equal(api.FONT_MODES.LOCAL_PIXEL_PARITY, 'local-pixel-parity');
  assert.deepEqual([...api.SITE_TEXT_EXTENSIONS], ['.html', '.js', '.mjs', '.css', '.json']);
  assert.equal(api.PRINTABLE_ASCII_CODE_POINTS.length, 95);
  assert.deepEqual([...api.DEFAULT_SUBSET_DROP_TABLES], ['DSIG', 'vhea', 'vmtx']);
});
