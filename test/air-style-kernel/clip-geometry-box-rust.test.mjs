/**
 * M514: Rust style-kernel CSS `clip-path` <geometry-box> parsing slice tests.
 *
 * Reads the committed `clip-geometry-box` feature profile wasm
 * (`crates/audit-style-kernel/dist-clip-geometry-box/audit_style_kernel.wasm`,
 * built with `--features clip-geometry-box`) and verifies:
 *   1. export surface: 0 imports, 18 `air_style_*` functions / 21 module
 *      exports (15 default + 3 `air_style_clip_*` probe/map exports), ABI
 *      version 1; the committed default dist stays 15 / 18 with no clip
 *      exports;
 *   2. the `air_style_clip_parse_box_kind` parser probe over all 7 CSS
 *      geometry-box keywords (prefix / suffix / bare), plain shapes (0),
 *      invalid declarations (-1) and bad spans (3 / 11);
 *   3. cascade resolution: geometry-box clip-path declarations are accepted,
 *      emit canonical UST1 clipShapes rows and set StyleRecord v2 word 111;
 *      unknown geometry boxes are dropped (word 111 = 0);
 *   4. the thread-local `[rowId, code, ...]` clip reference-box map exported
 *      through `air_style_clip_refbox_map_ptr/len`: row ids match word 111
 *      refs, codes are 1..5, ambiguous interned rows are omitted and plain
 *      shapes carry no entry.
 *
 * Pure Node, self-contained: no cargo needed and nothing is skipped on a
 * clean clone.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { decodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { encodeTree } from './tree-encode.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-style-kernel/dist-clip-geometry-box/audit_style_kernel.wasm', import.meta.url),
);
const DEFAULT_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-style-kernel/dist/audit_style_kernel.wasm', import.meta.url),
);

const CLIP_EXPORTS = [
  'air_style_clip_parse_box_kind',
  'air_style_clip_refbox_map_ptr',
  'air_style_clip_refbox_map_len',
];

const WORD_CLIP_SHAPE_REF = 111;
const REFBOX_CODE = Object.freeze({
  BORDER_BOX: 1,
  PADDING_BOX: 2,
  CONTENT_BOX: 3,
  FILL_BOX: 4,
  STROKE_BOX: 5,
});
const GEOMETRY_BOXES = [
  ['border-box', REFBOX_CODE.BORDER_BOX],
  ['padding-box', REFBOX_CODE.PADDING_BOX],
  ['content-box', REFBOX_CODE.CONTENT_BOX],
  ['margin-box', REFBOX_CODE.BORDER_BOX],
  ['fill-box', REFBOX_CODE.FILL_BOX],
  ['stroke-box', REFBOX_CODE.STROKE_BOX],
  ['view-box', REFBOX_CODE.BORDER_BOX],
];

const encoder = new TextEncoder();

function loadModule(path) {
  const bytes = new Uint8Array(readFileSync(path));
  assert.ok(bytes.length > 0, `${path} must exist and be non-empty`);
  return { bytes, module: new WebAssembly.Module(bytes) };
}

const featureProfile = loadModule(WASM_PATH);
const featureInstance = new WebAssembly.Instance(featureProfile.module, {});
const ex = featureInstance.exports;

function stageBytes(bytes) {
  const ptr = ex.air_style_input_ensure(bytes.length) >>> 0;
  if (bytes.length > 0) {
    assert.notEqual(ptr, 0, `air_style_input_ensure(${bytes.length}) returned 0`);
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  }
  return { ptr, len: bytes.length };
}

function probe(text) {
  const { ptr, len } = stageBytes(encoder.encode(text));
  return ex.air_style_clip_parse_box_kind(ptr, len) | 0;
}

function rulesToApr1(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop,
          value: String(value),
          important: false,
        })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function resolveSession(declarations) {
  const rules = rulesToApr1(
    declarations.map((decl, i) => ({
      selector: `.c${i}`,
      declarations: { width: '100px', height: '60px', 'clip-path': decl },
    })),
  );
  const tree = encodeTree(
    doc(declarations.map((_, i) => el('div', { className: `c${i}` }))),
    { viewport: { width: 400, height: 300 } },
  );
  const session = ex.air_style_session_new();
  assert.notEqual(session, 0, 'session handle');
  try {
    const rulesStage = stageBytes(rules);
    assert.equal(ex.air_style_register_rules(session, rulesStage.ptr, rulesStage.len), 0, 'register_rules');
    const treeStage = stageBytes(tree);
    assert.equal(ex.air_style_set_tree(session, treeStage.ptr, treeStage.len), 0, 'set_tree');
    assert.equal(ex.air_style_resolve(session), 0, 'resolve');
    const nodeCount = ex.air_style_node_count(session) >>> 0;
    assert.equal(nodeCount, declarations.length + 1, 'document + one element per declaration');
    const stylesPtr = ex.air_style_styles_ptr(session) >>> 0;
    const flat = new Uint32Array(ex.memory.buffer, stylesPtr, nodeCount * 128);
    const records = [];
    for (let i = 0; i < nodeCount; i += 1) records.push(flat.slice(i * 128, (i + 1) * 128));
    const errorsPtr = ex.air_style_errors_ptr(session) >>> 0;
    const errors = Array.from(new Uint32Array(ex.memory.buffer, errorsPtr, nodeCount));
    const sidePtr = ex.air_style_side_bytes_ptr(session) >>> 0;
    const sideLen = ex.air_style_side_bytes_len(session) >>> 0;
    const sideBytes = sideLen > 0 ? new Uint8Array(ex.memory.buffer, sidePtr, sideLen).slice() : new Uint8Array(0);
    const decoded = sideBytes.length > 0 ? decodeUst1(sideBytes) : null;
    const mapPtr = ex.air_style_clip_refbox_map_ptr() >>> 0;
    const mapLen = ex.air_style_clip_refbox_map_len() >>> 0;
    const map = mapPtr !== 0 && mapLen > 0
      ? Array.from(new Uint32Array(ex.memory.buffer, mapPtr, mapLen))
      : [];
    return { records, errors, sideBytes, decoded, map, mapLen };
  } finally {
    ex.air_style_session_free(session);
  }
}

function mapToPairs(map) {
  assert.equal(map.length % 2, 0, 'refbox map must be an even number of u32 words');
  const pairs = new Map();
  for (let i = 0; i < map.length; i += 2) pairs.set(map[i], map[i + 1]);
  return pairs;
}

// ---------------------------------------------------------------------------
// 1. Artifact surface
// ---------------------------------------------------------------------------

test('M514 clip-geometry-box dist: 0 imports, 18 air_style_* / 21 exports, ABI version 1, default dist unchanged', () => {
  assert.deepEqual(
    WebAssembly.Module.imports(featureProfile.module),
    [],
    'clip-geometry-box dist must have 0 imports',
  );
  const names = WebAssembly.Module.exports(featureProfile.module).map((entry) => entry.name);
  assert.equal(names.filter((n) => n.startsWith('air_style_')).length, 18, '15 default + 3 clip exports');
  assert.equal(names.length, 21, 'memory + __data_end + __heap_base + 18 functions');
  for (const name of CLIP_EXPORTS) {
    assert.ok(names.includes(name), `clip-geometry-box dist must export ${name}`);
  }
  for (const name of names) {
    assert.ok(
      name === 'memory' || name === '__data_end' || name === '__heap_base' || name.startsWith('air_style_'),
      `unexpected wasm export ${name}`,
    );
  }
  assert.equal(ex.air_style_abi_version(), 1, 'style kernel ABI version stays 1');

  // Default committed dist stays frozen: 15 air_style_* / 18 exports, no clip exports.
  const defaultModule = loadModule(DEFAULT_WASM_PATH).module;
  assert.deepEqual(WebAssembly.Module.imports(defaultModule), [], 'default dist has 0 imports');
  const defaultNames = WebAssembly.Module.exports(defaultModule).map((entry) => entry.name);
  assert.equal(defaultNames.filter((n) => n.startsWith('air_style_')).length, 15, 'default 15 air_style functions');
  assert.equal(defaultNames.length, 18, 'default 18 module exports');
  for (const name of CLIP_EXPORTS) {
    assert.equal(defaultNames.includes(name), false, `default dist must not export ${name}`);
  }
});

// ---------------------------------------------------------------------------
// 2. Parser probe (air_style_clip_parse_box_kind)
// ---------------------------------------------------------------------------

test('M514 parse probe: all 7 geometry boxes prefix/suffix/bare, plain shapes 0, invalid -1, bad spans typed', () => {
  for (const [keyword, code] of GEOMETRY_BOXES) {
    assert.equal(probe(`${keyword} inset(0)`), code, `${keyword} prefix`);
    assert.equal(probe(`inset(0) ${keyword}`), code, `${keyword} suffix`);
    assert.equal(probe(keyword), code, `${keyword} bare`);
  }
  // Shape forms beyond inset.
  assert.equal(probe('content-box circle(40%)'), REFBOX_CODE.CONTENT_BOX);
  assert.equal(probe('fill-box ellipse(50% 25% at 75% center)'), REFBOX_CODE.FILL_BOX);
  assert.equal(probe('padding-box polygon(0 0, 100% 0, 0 100%)'), REFBOX_CODE.PADDING_BOX);
  // Case-insensitive keyword.
  assert.equal(probe('PADDING-BOX INSET(0)'), REFBOX_CODE.PADDING_BOX);
  assert.equal(probe('Inset(0) Content-Box'), REFBOX_CODE.CONTENT_BOX);

  // Plain shapes keep code 0.
  for (const text of [
    'inset(2px)',
    'inset(10px 5% 20px 0 round 8px 12px / 4px)',
    'polygon(0 0, 100% 0, 100% 50%, 0 100%)',
    'circle(40% at 25% 75%)',
    'ellipse(50% 25% at 75% center)',
  ]) {
    assert.equal(probe(text), 0, `${text} is a valid plain shape`);
  }

  // Invalid declarations fail closed with -1.
  for (const text of [
    '',
    '   ',
    'none',
    'url(#c)',
    'foo-box inset(0)',
    'inset(0) foo-box',
    'padding-box inset(0) content-box',
    'inset(0) bogus',
    'bogus inset(0)',
    'polygon(0 0)',
    'inset()',
    'padding-box(0)',
  ]) {
    assert.equal(probe(text), -1, `${JSON.stringify(text)} must fail closed`);
  }

  // Bad staged spans: invalid UTF-8 -> 3, null non-zero span -> 11, empty -> -1.
  const badUtf8 = new Uint8Array([0xff, 0xfe]);
  const badStage = stageBytes(badUtf8);
  assert.equal(ex.air_style_clip_parse_box_kind(badStage.ptr, badStage.len) | 0, 3, 'invalid UTF-8 status');
  assert.equal(ex.air_style_clip_parse_box_kind(0, 4) | 0, 11, 'out-of-bounds span status');
  assert.equal(ex.air_style_clip_parse_box_kind(0, 0) | 0, -1, 'empty span invalid');
});

// ---------------------------------------------------------------------------
// 3. Cascade resolve: clipShapes rows + refbox map
// ---------------------------------------------------------------------------

test('M514 cascade: geometry-box clip-path emits canonical clipShapes rows, unknown box dropped, refbox map paired', () => {
  const cases = [
    ['padding-box inset(0)', REFBOX_CODE.PADDING_BOX, 2],
    ['inset(0) padding-box', REFBOX_CODE.PADDING_BOX, 2],
    ['padding-box', REFBOX_CODE.PADDING_BOX, 2],
    ['content-box circle(40%)', REFBOX_CODE.CONTENT_BOX, 3],
    ['border-box inset(0)', REFBOX_CODE.BORDER_BOX, 2],
    ['margin-box inset(0)', REFBOX_CODE.BORDER_BOX, 2],
    ['fill-box inset(0)', REFBOX_CODE.FILL_BOX, 2],
    ['stroke-box inset(0)', REFBOX_CODE.STROKE_BOX, 2],
    ['view-box inset(0)', REFBOX_CODE.BORDER_BOX, 2],
  ];
  for (const [decl, code, kind] of cases) {
    const run = resolveSession([decl]);
    assert.deepEqual(run.errors, [0, 0], `${decl}: no row errors`);
    const ref = run.records[1][WORD_CLIP_SHAPE_REF] >>> 0;
    assert.ok(ref > 0, `${decl}: word 111 clip ref must be set`);
    assert.ok(run.decoded, `${decl}: UST1 side tables present`);
    const rows = run.decoded.tables.clipShapes;
    assert.equal(rows.length, 1, `${decl}: one interned clipShapes row`);
    const row = rows[ref - 1];
    assert.equal(row.kind, kind, `${decl}: clipShapes kind`);
    assert.ok(row.refBoxW > 0 && row.refBoxH > 0, `${decl}: stored refBox fallback positive`);
    assert.equal(row.refBoxW, 400, `${decl}: stored refBoxW is the viewport fallback`);
    assert.equal(row.refBoxH, 300, `${decl}: stored refBoxH is the viewport fallback`);
    // decodeUst1 validated the row canonically (kind / fillRule / lengths /
    // refBox finite + positive) — re-verify no invented fields leaked in.
    assert.deepEqual(
      Object.keys(row).sort(),
      [
        'fillRule', 'insetBottom', 'insetLeft', 'insetRight', 'insetTop', 'kind', 'points',
        'positionX', 'positionY', 'radius', 'radiusX', 'radiusY', 'refBoxH', 'refBoxW',
        'refBoxX', 'refBoxY', 'roundHorizontal', 'roundVertical',
      ],
      `${decl}: canonical UST1 clipShapes row fields`,
    );
    assert.deepEqual(run.map, [ref, code], `${decl}: refbox map carries (rowId, code)`);
    assert.equal(run.mapLen, 2, `${decl}: two map words`);
  }

  // Plain shape: clip row emitted, no refbox map entry.
  const plain = resolveSession(['inset(2px)']);
  assert.deepEqual(plain.errors, [0, 0]);
  const plainRef = plain.records[1][WORD_CLIP_SHAPE_REF] >>> 0;
  assert.ok(plainRef > 0, 'plain inset emits clip row');
  assert.equal(plain.decoded.tables.clipShapes[plainRef - 1].kind, 2, 'plain inset kind');
  assert.deepEqual(plain.map, [], 'plain shape carries no refbox entry');
  assert.equal(plain.mapLen, 0, 'empty refbox map length');

  // Unknown geometry box: declaration dropped, no clip row, no map entry, no error.
  const bad = resolveSession(['foo-box inset(0)']);
  assert.deepEqual(bad.errors, [0, 0], 'unknown box drops like JS without row error');
  assert.equal(bad.records[1][WORD_CLIP_SHAPE_REF] >>> 0, 0, 'word 111 stays 0 for unknown box');
  assert.equal(bad.decoded ? bad.decoded.tables.clipShapes.length : 0, 0, 'no clipShapes rows');
  assert.deepEqual(bad.map, [], 'no refbox map entry for dropped declaration');

  // `none` keeps word 111 = 0 and no map entry.
  const none = resolveSession(['none']);
  assert.equal(none.records[1][WORD_CLIP_SHAPE_REF] >>> 0, 0, 'none keeps word 111 = 0');
  assert.deepEqual(none.map, []);
});

test('M514 refbox map: same-code interned rows collapse, conflicting codes omitted, stale entries cleared per resolve', () => {
  // padding-box inset(0), suffix and bare all intern to one clip row with the
  // same code 2 -> a single (rowId, 2) pair.
  const same = resolveSession(['padding-box inset(0)', 'inset(0) padding-box', 'padding-box']);
  assert.deepEqual(same.errors, [0, 0, 0, 0]);
  const refs = same.records.slice(1).map((row) => row[WORD_CLIP_SHAPE_REF] >>> 0);
  assert.ok(refs.every((r) => r > 0 && r === refs[0]), 'all three intern to one row');
  assert.deepEqual(same.map, [refs[0], REFBOX_CODE.PADDING_BOX], 'one pair for the shared row');
  const pairs = mapToPairs(same.map);
  assert.equal(pairs.size, 1);
  assert.equal(pairs.get(refs[0]), REFBOX_CODE.PADDING_BOX);

  // padding-box inset(0) and border-box inset(0) share the same canonical
  // UST1 row (identical shape fields) but carry different codes (2 vs 1):
  // the row is ambiguous, so the map omits it.
  const conflict = resolveSession(['padding-box inset(0)', 'border-box inset(0)']);
  assert.deepEqual(conflict.errors, [0, 0, 0]);
  const conflictRefs = conflict.records.slice(1).map((row) => row[WORD_CLIP_SHAPE_REF] >>> 0);
  assert.equal(conflictRefs[0], conflictRefs[1], 'both intern to the same clipShapes row');
  assert.deepEqual(conflict.map, [], 'ambiguous row omitted from the refbox map');

  // Distinct shapes with distinct boxes produce distinct rows and pairs.
  const distinct = resolveSession(['content-box inset(0)', 'fill-box circle(10px)', 'stroke-box polygon(0 0, 100% 0, 0 100%)']);
  assert.deepEqual(distinct.errors, [0, 0, 0, 0]);
  const pairsDistinct = mapToPairs(distinct.map);
  assert.equal(pairsDistinct.size, 3, 'three distinct rows mapped');
  const rowContent = distinct.records[1][WORD_CLIP_SHAPE_REF] >>> 0;
  const rowFill = distinct.records[2][WORD_CLIP_SHAPE_REF] >>> 0;
  const rowStroke = distinct.records[3][WORD_CLIP_SHAPE_REF] >>> 0;
  assert.equal(pairsDistinct.get(rowContent), REFBOX_CODE.CONTENT_BOX);
  assert.equal(pairsDistinct.get(rowFill), REFBOX_CODE.FILL_BOX);
  assert.equal(pairsDistinct.get(rowStroke), REFBOX_CODE.STROKE_BOX);

  // A later resolve without any geometry-box declaration clears stale entries.
  const afterPlain = resolveSession(['inset(2px)']);
  assert.deepEqual(afterPlain.map, [], 'stale refbox entries cleared by the next resolve');
  assert.equal(afterPlain.mapLen, 0);
});
