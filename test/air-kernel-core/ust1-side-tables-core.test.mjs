/**
 * KT15/M68 kernel-only verification: UST1 side-table binary round-trip and
 * style-side-tables-core accessors on the committed ABI 5 unified core
 * (`crates/audit-core/dist/audit_core.wasm`, 322 exports / 321 functions,
 * caps 0x7ffffffe).
 *
 * Every expectation below is computed from CSS / wire-spec semantics and
 * pinned as literal values with tight f32 tolerance (1e-4):
 *   - the linked style kernel emits a non-canonical UST1 v1 stream from the
 *     ABI 5 core through `createStyleCoreAdapter`; header words, checksum
 *     (FNV-1a), table directory, string pool, 128-word record ref words
 *     (108..119) and `air_style_side_row_count` row counts are all pinned;
 *   - decoded rows (gradients, shadows, transforms, clipShapes, filters,
 *     backdropFilters, backgroundLayers, gridTracks, animations easing /
 *     iteration / direction / fill / play-state, textExtras, images) carry
 *     concrete CSS semantics: 90deg linear gradient stops, 2/3/4px shadow,
 *     translate(10px,20px) scale(1.5) matrix, inset(10px 20px), blur(2px)
 *     brightness(120%), 100px 1fr / 40px grid tracks, ease-in / cubic-bezier /
 *     steps(4, jump-end) easing, tabular-nums / italic / break-all / anywhere,
 *     cover 25% 75% object-fit;
 *   - the exact stream round-trips byte-identically (non-canonical) and
 *     canonicalizes to a UTF-8-byte-sorted string pool + sorted rows with
 *     remapped StringIds (fixed point);
 *   - raw `air_style_*` wasm exports (fresh memory views after every call)
 *     reproduce the adapter stream byte-for-byte, and the value kernel parses
 *     concrete CSS colors / lengths / transforms / filters / gradients /
 *     shadows / clip paths / shorthands on the same core;
 *   - the style-kernel-emitted UST1 gridTracks stream drives real layout
 *     geometry in the core layout namespace (100px + 10px gap + 1fr over a
 *     300px container -> [0,0,100,40] and [110,0,190,40]);
 *   - negative / fail-closed cases: corrupt, truncated, canonical, bad-magic
 *     and fault-injected wasm export wrappers always raise typed errors or
 *     non-zero statuses, never silent success;
 *   - hygiene: provider binding restores in try/finally, deterministic output
 *     across runs and fresh instances, kernel modules stay Node/browser-pure
 *     with LF endings, and this file imports no JS cascade/value fallback
 *     module.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  UST1_FLAG_CANONICAL_SORTED_ROWS,
  UST1_FLAG_HAS_STRING_POOL,
  UST1_MAGIC_WORD,
  UST1_TABLE_COUNT,
  UST1_TABLE_DIR_OFFSET_WORDS,
  UST1_TABLE_DIR_WORDS,
  UST1_VERSION,
  decodeUst1,
  decodeUst1Clearable,
  encodeUst1,
  getUst1String,
  validateUst1,
} from '../../src/air-contracts/ust1-codec.mjs';
import {
  SIDE_TABLE_INDEX,
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
  SIDE_V2_ANGLE_UNIT,
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_BG_ATTACHMENT,
  SIDE_V2_BG_CLIP,
  SIDE_V2_BG_LAYER_KIND,
  SIDE_V2_BG_ORIGIN,
  SIDE_V2_BG_REPEAT,
  SIDE_V2_BG_SIZE_KIND,
  SIDE_V2_CLIP_KIND,
  SIDE_V2_EASING_KEYWORD,
  SIDE_V2_EASING_KIND,
  SIDE_V2_FILL_MODE,
  SIDE_V2_FILTER_KIND,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_FONT_VARIANT_NUMERIC_BITS,
  SIDE_V2_GRADIENT_KIND,
  SIDE_V2_GRID_AXIS,
  SIDE_V2_GRID_TRACK_KIND,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_OBJECT_FIT,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_PLAY_STATE,
  SIDE_V2_SHADOW_TARGET,
  SIDE_V2_STEPS_POSITION,
  SIDE_V2_UNIT,
  SIDE_V2_WORD_BREAK,
  addSideRowRuntime,
  buildStyleRecordV2WithSideRefs,
  cloneSideRow,
  createSideTables,
  getClipShapeRefBoxMeta,
  getStyleRecordV2Interner,
  setClipShapeRefBoxMeta,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  STYLE_KERNEL_ERROR,
  StyleKernelError,
  decodeSideTables,
  decodeUst1SideTables,
} from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';
import { encodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import {
  STYLE_CORE_ADAPTER_ERROR,
  StyleCoreAdapterError,
  createStyleCoreAdapter,
} from '../../src/air-style/style-core-adapter.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';

const CORE_V5_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const CORE_BYTES = readFileSync(CORE_V5_WASM_URL);

const CORE_ABI_VERSION = 5;
const CORE_CAPABILITIES = 0x7ffffffe;
const CORE_EXPORT_COUNT = 322;
const CORE_FUNCTION_COUNT = 321;
const STYLE_KERNEL_ABI_VERSION = 1;
const STYLE_NAMESPACE_BIT = 0x4;
const RECORD_WORDS = 128;

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

const W_DISPLAY = 1;
const W_WIDTH_UNIT = 7;
const W_WIDTH_VALUE = 8;
const W_HEIGHT_UNIT = 9;
const W_HEIGHT_VALUE = 10;
const W_ROW_GAP_UNIT = 51;
const W_ROW_GAP_VALUE = 52;
const W_COLUMN_GAP_UNIT = 53;
const W_COLUMN_GAP_VALUE = 54;
const W_GRID_TRACKS_REF = 115;
const UNIT_PX = 1;
const DISPLAY_BLOCK = 2;
const DISPLAY_GRID = 7;

const LAYOUT_V2_ABI_VERSION = 2;
const LAYOUT_HEADER_FULL = 1;
const LAYOUT_FONT_ASSET_NONE = 0xffffffff;
const LAYOUT_NONE_TEXT_RUN = 0xffffffff;
const LAYOUT_OUTPUT_STRIDE = 136;
const LAYOUT_ERR_OK = 0;
const LAYOUT_ERR_INVALID_RECORD = 36;

const F32_TOL = 1e-4;

const RULES = [
  {
    selector: '.a',
    declarations: {
      display: 'block',
      width: '100px',
      height: '50px',
      'background-image': 'linear-gradient(90deg, #ff0000 0%, #0000ff 100%)',
      'background-position': '10% 20%',
      'background-size': '100px 50px',
      'background-repeat': 'no-repeat',
      'box-shadow': '2px 3px 4px rgba(0, 0, 0, 0.5)',
      transform: 'translate(10px, 20px) scale(1.5)',
      'transform-origin': '25% 75%',
      'clip-path': 'inset(10px 20px)',
      filter: 'blur(2px) brightness(120%)',
      'backdrop-filter': 'blur(4px)',
      animation: 'fade 1s ease-in 0.5s 2 alternate both',
      transition: 'opacity 0.3s ease',
      'font-family': '"Test Font", monospace',
      'object-fit': 'cover',
      'object-position': '25% 75%',
      '-webkit-text-stroke': '1px #ff0000',
      'font-variant-numeric': 'tabular-nums',
      'font-style': 'italic',
      'white-space': 'nowrap',
      'word-break': 'break-all',
      'overflow-wrap': 'anywhere',
    },
  },
  {
    selector: '.g',
    declarations: {
      display: 'grid',
      'grid-template-columns': '100px 1fr',
      'grid-template-rows': '40px',
      'column-gap': '10px',
      'row-gap': '4px',
    },
  },
  { selector: '.cell', declarations: { display: 'block' } },
  {
    selector: '.b',
    declarations: {
      display: 'block',
      width: '10px',
      height: '10px',
      animation: 'spin 1s cubic-bezier(0.1, 0.7, 1, 0.1) 2s 3 reverse forwards',
    },
  },
  {
    selector: '.c',
    declarations: {
      display: 'block',
      width: '10px',
      height: '10px',
      animation: 'blink 1s steps(4, jump-end) infinite',
    },
  },
];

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
        media: rule.media === undefined ? null : rule.media,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function elNode(nodeId, className, parentNode, children = []) {
  const node = {
    nodeType: 1,
    nodeId,
    tagName: 'DIV',
    parentNode,
    className,
    attributes: {},
    style: {},
    childNodes: [],
  };
  for (const child of children) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}

function corpusTree() {
  const root = elNode(1, 'a', null);
  root.childNodes.push(elNode(2, 'g', root, [elNode(3, 'cell', null), elNode(4, 'cell', null)]));
  root.childNodes.push(elNode(5, 'b', root));
  root.childNodes.push(elNode(6, 'c', root));
  return root;
}

function gridTree() {
  const root = elNode(1, 'g', null);
  root.childNodes.push(elNode(2, 'cell', root), elNode(3, 'cell', root));
  return root;
}

const RULES_BYTES = rulesToApr1(RULES);
const TREE_BYTES = encodeTreeV2(corpusTree(), { viewport: VIEWPORT });
const GRID_TREE_BYTES = encodeTreeV2(gridTree(), { viewport: VIEWPORT });

function instantiateCore() {
  const module = new WebAssembly.Module(CORE_BYTES);
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'dist must have zero imports');
  const instance = new WebAssembly.Instance(module, {});
  assert.equal(instance.exports.air_core_abi_version(), CORE_ABI_VERSION);
  return instance.exports;
}

function closeTo(actual, expected, label) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${typeof actual}`);
  assert.ok(
    Math.abs(actual - expected) <= F32_TOL,
    `${label}: ${actual} is not within ${F32_TOL} of ${expected}`,
  );
}

function assertF32Array(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    closeTo(actual[i], expected[i], `${label}[${i}]`);
  }
}

function expectAdapterError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(
      err instanceof StyleCoreAdapterError,
      `expected StyleCoreAdapterError, got ${err && err.name}: ${err && err.message}`,
    );
    assert.equal(err.code, code, `adapter error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

function expectValueError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(
      err instanceof ValueCoreAdapterError,
      `expected ValueCoreAdapterError, got ${err && err.name}: ${err && err.message}`,
    );
    assert.equal(err.code, code, `value error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

function expectKernelError(fn, code, pattern) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof StyleKernelError, `expected StyleKernelError, got ${err && err.name}`);
    assert.equal(err.code, code);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

function fnv1a32(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = (i >= 56 && i < 60) ? 0 : bytes[i];
    hash = Math.imul(hash ^ b, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function resolveCorpus(exports) {
  const adapter = createStyleCoreAdapter({ core: exports });
  const out = adapter.resolve({ rules: RULES_BYTES, tree: TREE_BYTES });
  return { adapter, out };
}

// ---------------------------------------------------------------------------
// T1: substantive positive cases (UST1 binary round-trip + core accessors)
// ---------------------------------------------------------------------------

test('KT15/M68 T1.1 dist core surface and unified-core style adapter binding', () => {
  const moduleExports = WebAssembly.Module.exports(new WebAssembly.Module(CORE_BYTES));
  const allNames = moduleExports.map((entry) => entry.name);
  const fnNames = moduleExports.filter((entry) => entry.kind === 'function').map((entry) => entry.name);
  assert.equal(allNames.length, CORE_EXPORT_COUNT);
  assert.equal(fnNames.length, CORE_FUNCTION_COUNT);
  assert.ok(fnNames.some((name) => name.startsWith('air_style_extras_')),
    'M591 air_style_extras_* exports exist on this committed unified wasm');

  const ex = instantiateCore();
  assert.equal(ex.air_core_abi_version(), CORE_ABI_VERSION);
  assert.equal(ex.air_core_capabilities() >>> 0, CORE_CAPABILITIES);
  assert.equal(ex.air_style_abi_version(), STYLE_KERNEL_ABI_VERSION);
  assert.ok((CORE_CAPABILITIES & STYLE_NAMESPACE_BIT) === STYLE_NAMESPACE_BIT, 'style capability bit set');
  for (const name of [
    'air_style_session_new',
    'air_style_session_free',
    'air_style_register_rules',
    'air_style_set_tree',
    'air_style_resolve',
    'air_style_styles_ptr',
    'air_style_errors_ptr',
    'air_style_node_count',
    'air_style_side_bytes_ptr',
    'air_style_side_bytes_len',
    'air_style_side_row_count',
  ]) {
    assert.equal(typeof ex[name], 'function', `dist must export ${name}`);
  }

  const { adapter, out } = resolveCorpus(ex);
  assert.equal(adapter.mode, 'unified-core');
  assert.equal(adapter.coreAbiVersion, CORE_ABI_VERSION);
  assert.equal(adapter.capabilities, CORE_CAPABILITIES);
  const report = adapter.report();
  assert.equal(report.mode, 'unified-core');
  assert.equal(report.hasStyleCapability, true);
  assert.equal(report.sideTableCount, SIDE_TABLE_KIND.length);
  assert.equal(report.recordWords, RECORD_WORDS);

  assert.equal(out.status, 0, 'resolve status');
  assert.equal(out.abiVersion, STYLE_KERNEL_ABI_VERSION);
  assert.equal(out.nodeCount, 6);
  assert.equal(out.recomputedCount, 6);
  assert.equal(out.ok, true);
  assert.deepEqual(Array.from(out.errors), [0, 0, 0, 0, 0, 0]);
  assert.equal(out.errorCount, 0);
  assert.equal(out.records.length, 6);
  for (const row of out.records) assert.equal(row.length, RECORD_WORDS);
  // Row counts in SIDE_TABLE_KIND order (12 tables): every table except
  // tableStyles is populated by the corpus; animations holds 3 rows.
  assert.deepEqual(out.sideRowCounts, [1, 1, 1, 1, 1, 1, 1, 1, 3, 1, 0, 1]);
  assert.equal(out.sideBytes.length, 1908);
});

test('KT15/M68 T1.2 UST1 v1 header, checksum, table directory and string pool pins', () => {
  const ex = instantiateCore();
  const { out } = resolveCorpus(ex);
  const decoded = decodeUst1(out.sideBytes);

  assert.deepEqual(Array.from(out.sideBytes.slice(0, 4)), [0x55, 0x53, 0x54, 0x31], 'UST1 magic bytes');
  assert.equal(UST1_MAGIC_WORD, 0x31545355);
  assert.equal(decoded.header.magic, UST1_MAGIC_WORD);
  assert.equal(decoded.header.version, UST1_VERSION);
  assert.equal(decoded.header.schemaRev, 1);
  assert.equal(decoded.header.styleSchemaRev, 1);
  assert.equal(decoded.header.flags, UST1_FLAG_HAS_STRING_POOL, 'non-canonical + string pool flag');
  assert.equal(decoded.header.flags & UST1_FLAG_CANONICAL_SORTED_ROWS, 0);
  assert.equal(decoded.header.totalWords, 477);
  assert.equal(decoded.header.totalWords * 4, out.sideBytes.length);
  assert.equal(decoded.header.styleCount, 0);
  assert.equal(decoded.header.tableCount, UST1_TABLE_COUNT);
  assert.equal(decoded.header.stringCount, 5);
  assert.equal(decoded.header.stringPoolOffsetWords, 460);
  assert.equal(decoded.header.stringPoolWordCount, 17);
  assert.equal(decoded.header.tableDirOffsetWords, UST1_TABLE_DIR_OFFSET_WORDS);
  assert.equal(decoded.header.tableDirWordCount, UST1_TABLE_DIR_WORDS);
  assert.equal(decoded.header.reserved0, 0);
  assert.equal(decoded.header.reserved1, 0);
  // Independent FNV-1a 32 recomputation over the raw stream (header word 14
  // zeroed): checksum32 is a literal wire pin, not a copy of the header.
  assert.equal(fnv1a32(out.sideBytes), 2880041722);
  assert.equal(decoded.header.checksum32, 2880041722);

  assert.deepEqual(
    decoded.directory.map((entry) => [
      entry.kind,
      entry.tableVersion,
      entry.fieldMaskLo,
      entry.fieldMaskHi,
      entry.rowCount,
      entry.rowsOffsetWords,
    ]),
    [
      [0, 1, 0, 0, 1, 88],
      [1, 1, 0, 0, 1, 127],
      [2, 1, 0, 0, 1, 140],
      [3, 1, 0, 0, 1, 162],
      [4, 1, 0, 0, 1, 208],
      [5, 1, 0, 0, 1, 231],
      [6, 1, 0, 0, 1, 243],
      [7, 1, 7, 0, 1, 273],
      [8, 1, 0, 0, 3, 346],
      [9, 1, 1, 0, 1, 425],
      [10, 1, 0, 0, 0, 446],
      [11, 1, 0, 0, 1, 446],
    ],
    'table directory words (gridTracks mask 7 = base|autoColumns|autoRows, textExtras mask 1)',
  );

  assert.deepEqual(decoded.strings, ['"Test Font", monospace', 'fade', 'spin', 'blink', 'opacity']);
  assert.equal(getUst1String(decoded, 0), null);
  assert.equal(getUst1String(decoded, 1), '"Test Font", monospace');
  assert.equal(getUst1String(decoded, 2), 'fade');
  assert.equal(getUst1String(decoded, 5), 'opacity');
  const report = validateUst1(out.sideBytes);
  assert.equal(report.valid, true);
  assert.deepEqual(report.errors, []);
  assert.equal(report.header.totalWords, 477);
});

test('KT15/M68 T1.3 UST1 non-canonical byte round-trip and canonical remap fixed point', () => {
  const ex = instantiateCore();
  const { out } = resolveCorpus(ex);
  const decoded = decodeUst1(out.sideBytes);

  const reencoded = encodeUst1(decoded, { canonical: false });
  assert.equal(reencoded.length, out.sideBytes.length);
  assert.deepEqual(Array.from(reencoded), Array.from(out.sideBytes),
    'non-canonical re-encode is byte-identical to the kernel stream');
  const redecoded = decodeUst1(reencoded);
  assert.deepEqual(redecoded, decoded, 'decode(encode(decode(stream))) fixed point');

  const canonical = encodeUst1(decoded, { canonical: true });
  assert.equal(canonical.length, out.sideBytes.length);
  const canonDecoded = decodeUst1(canonical);
  assert.equal(canonDecoded.header.flags, UST1_FLAG_CANONICAL_SORTED_ROWS | UST1_FLAG_HAS_STRING_POOL);
  assert.equal(canonDecoded.header.totalWords, 477);
  // Canonical string pool sorts by UTF-8 bytes: '"' (0x22) < 'b' < 'f' <
  // 'o' < 's'.
  assert.deepEqual(canonDecoded.strings, ['"Test Font", monospace', 'blink', 'fade', 'opacity', 'spin']);
  // Canonical rows sort ascending by encoded words; string refs are remapped
  // to the canonical pool ids (blink=2, fade=3, opacity=4, spin=5).
  assert.equal(canonDecoded.tables.animations.length, 3);
  const [first, second, third] = canonDecoded.tables.animations;
  assert.equal(first.entries.length, 1);
  assert.equal(first.entries[0].entryKind, SIDE_V2_ANIMATION_ENTRY_KIND.animation);
  assert.equal(first.entries[0].keyframesRef, 2, 'blink remapped to canonical id 2');
  assert.equal(first.entries[0].easingKind, SIDE_V2_EASING_KIND.steps);
  assert.equal(first.entries[0].stepsCount, 4);
  assert.equal(second.entries.length, 1);
  assert.equal(second.entries[0].keyframesRef, 5, 'spin remapped to canonical id 5');
  assert.equal(second.entries[0].easingKind, SIDE_V2_EASING_KIND.cubicBezier);
  assert.equal(third.entries.length, 2);
  assert.equal(third.entries[0].keyframesRef, 3, 'fade remapped to canonical id 3');
  assert.equal(third.entries[1].entryKind, SIDE_V2_ANIMATION_ENTRY_KIND.transition);
  assert.equal(third.entries[1].propertyId, 4, 'opacity remapped to canonical id 4');
  assert.equal(canonDecoded.tables.textExtras[0].fontFamilyId, 1);
  assert.equal(canonDecoded.tables.gridTracks[0].axis, SIDE_V2_GRID_AXIS.both);

  const canonAgain = encodeUst1(canonDecoded, { canonical: true });
  assert.deepEqual(Array.from(canonAgain), Array.from(canonical), 'canonical encode is a fixed point');
  // Non-canonical re-encode of the canonical document is stable too (byte
  // order preserved), proving no hidden ordering drift.
  const nonCanonAgain = decodeUst1(encodeUst1(canonDecoded, { canonical: false }));
  assert.deepEqual(nonCanonAgain.tables, canonDecoded.tables);
  assert.deepEqual(nonCanonAgain.strings, canonDecoded.strings);
});

test('KT15/M68 T1.4 decoded side-table rows carry concrete CSS semantics', () => {
  const ex = instantiateCore();
  const { out } = resolveCorpus(ex);
  const rows = decodeSideTables(out.sideBytes);

  // gradients: linear-gradient(90deg, #ff0000 0%, #0000ff 100%)
  const gradient = rows.gradients[0];
  assert.equal(rows.gradients.length, 1);
  assert.equal(gradient.kind, SIDE_V2_GRADIENT_KIND.linear);
  assert.deepEqual(gradient.angle, { value: 90, unit: SIDE_V2_ANGLE_UNIT.deg });
  assert.equal(gradient.stops.length, 2);
  assert.deepEqual(gradient.stops[0].offset, { value: 0, unit: SIDE_V2_UNIT.percent });
  assert.deepEqual(gradient.stops[0].color, [1, 0, 0, 1]);
  assert.deepEqual(gradient.stops[1].offset, { value: 100, unit: SIDE_V2_UNIT.percent });
  assert.deepEqual(gradient.stops[1].color, [0, 0, 1, 1]);

  // shadows: box-shadow: 2px 3px 4px rgba(0, 0, 0, 0.5)
  const shadow = rows.shadows[0];
  assert.equal(rows.shadows.length, 1);
  assert.equal(shadow.target, SIDE_V2_SHADOW_TARGET.box);
  assert.equal(shadow.layers.length, 1);
  assert.equal(shadow.layers[0].offsetX, 2);
  assert.equal(shadow.layers[0].offsetY, 3);
  assert.equal(shadow.layers[0].blur, 4);
  assert.equal(shadow.layers[0].spread, 0);
  assert.equal(shadow.layers[0].inset, false);
  assert.deepEqual(shadow.layers[0].color, [0, 0, 0, 0.5]);

  // transforms: translate(10px, 20px) scale(1.5) at 25% 75%
  const transform = rows.transforms[0];
  assert.equal(rows.transforms.length, 1);
  assertF32Array(transform.matrix, [1.5, 0, 0, 1.5, 10, 20], 'transform matrix');
  assert.deepEqual(transform.originX, { value: 25, unit: SIDE_V2_UNIT.percent });
  assert.deepEqual(transform.originY, { value: 75, unit: SIDE_V2_UNIT.percent });

  // clipShapes: inset(10px 20px) against the 1000x800 viewport ref box
  const clip = rows.clipShapes[0];
  assert.equal(rows.clipShapes.length, 1);
  assert.equal(clip.kind, SIDE_V2_CLIP_KIND.inset);
  assert.deepEqual(clip.insetTop, { value: 10, unit: SIDE_V2_UNIT.px });
  assert.deepEqual(clip.insetRight, { value: 20, unit: SIDE_V2_UNIT.px });
  assert.deepEqual(clip.insetBottom, { value: 10, unit: SIDE_V2_UNIT.px });
  assert.deepEqual(clip.insetLeft, { value: 20, unit: SIDE_V2_UNIT.px });
  assert.equal(clip.refBoxX, 0);
  assert.equal(clip.refBoxY, 0);
  assert.equal(clip.refBoxW, VIEWPORT.width);
  assert.equal(clip.refBoxH, VIEWPORT.height);

  // filters: blur(2px) brightness(120%); backdropFilters: blur(4px)
  const filter = rows.filters[0];
  assert.equal(rows.filters.length, 1);
  assert.equal(filter.steps.length, 2);
  assert.equal(filter.steps[0].kind, SIDE_V2_FILTER_KIND.blur);
  closeTo(filter.steps[0].value, 2, 'blur(2px)');
  assert.equal(filter.steps[1].kind, SIDE_V2_FILTER_KIND.brightness);
  closeTo(filter.steps[1].value, 1.2, 'brightness(120%)');
  assert.equal(rows.backdropFilters.length, 1);
  assert.equal(rows.backdropFilters[0].steps.length, 1);
  assert.equal(rows.backdropFilters[0].steps[0].kind, SIDE_V2_FILTER_KIND.blur);
  closeTo(rows.backdropFilters[0].steps[0].value, 4, 'backdrop blur(4px)');

  // backgroundLayers: one gradient layer sized 100px 50px at 10% 20%
  const layer = rows.backgroundLayers[0].layers[0];
  assert.equal(rows.backgroundLayers.length, 1);
  assert.equal(rows.backgroundLayers[0].layers.length, 1);
  assert.equal(layer.kind, SIDE_V2_BG_LAYER_KIND.gradient);
  assert.equal(layer.gradientRef, 1);
  assert.equal(layer.imageRef, 0);
  assert.equal(layer.sizeKind, SIDE_V2_BG_SIZE_KIND.explicit);
  assert.deepEqual(layer.sizeX, { value: 100, unit: SIDE_V2_UNIT.px });
  assert.deepEqual(layer.sizeY, { value: 50, unit: SIDE_V2_UNIT.px });
  assert.deepEqual(layer.positionX, { kind: 2, keyword: 0, unit: SIDE_V2_UNIT.percent, value: 10 });
  assert.deepEqual(layer.positionY, { kind: 2, keyword: 0, unit: SIDE_V2_UNIT.percent, value: 20 });
  assert.equal(layer.repeatX, SIDE_V2_BG_REPEAT.noRepeat);
  assert.equal(layer.repeatY, SIDE_V2_BG_REPEAT.noRepeat);
  assert.equal(layer.clip, SIDE_V2_BG_CLIP.borderBox);
  assert.equal(layer.origin, SIDE_V2_BG_ORIGIN.paddingBox);
  assert.equal(layer.attachment, SIDE_V2_BG_ATTACHMENT.scroll);

  // gridTracks: grid-template-columns: 100px 1fr; grid-template-rows: 40px
  const grid = rows.gridTracks[0];
  assert.equal(rows.gridTracks.length, 1);
  assert.equal(grid.axis, SIDE_V2_GRID_AXIS.both);
  assert.equal(grid.columnTracks.length, 2);
  assert.equal(grid.columnTracks[0].kind, SIDE_V2_GRID_TRACK_KIND.length);
  assert.equal(grid.columnTracks[0].unit, SIDE_V2_UNIT.px);
  assert.equal(grid.columnTracks[0].value, 100);
  assert.equal(grid.columnTracks[1].kind, SIDE_V2_GRID_TRACK_KIND.fr);
  assert.equal(grid.columnTracks[1].value, 1);
  assert.equal(grid.rowTracks.length, 1);
  assert.equal(grid.rowTracks[0].kind, SIDE_V2_GRID_TRACK_KIND.length);
  assert.equal(grid.rowTracks[0].value, 40);

  // animations: fade ease-in, opacity transition, spin cubic-bezier, blink steps
  assert.equal(rows.animations.length, 3);
  const fadeRow = rows.animations[0].entries;
  assert.equal(fadeRow.length, 2);
  assert.equal(fadeRow[0].entryKind, SIDE_V2_ANIMATION_ENTRY_KIND.animation);
  assert.equal(fadeRow[0].keyframesRef, 1, 'fade local keyframes pool id');
  assert.equal(fadeRow[0].propertyId, 0);
  closeTo(fadeRow[0].duration, 1, 'fade duration 1s');
  closeTo(fadeRow[0].delay, 0.5, 'fade delay 0.5s');
  assert.equal(fadeRow[0].easingKind, SIDE_V2_EASING_KIND.keyword);
  assert.equal(fadeRow[0].easingKeyword, SIDE_V2_EASING_KEYWORD.easeIn);
  assert.equal(fadeRow[0].iterationKind, SIDE_V2_ITERATION_KIND.finite);
  assert.equal(fadeRow[0].iterationCount, 2);
  assert.equal(fadeRow[0].direction, SIDE_V2_ANIMATION_DIRECTION.alternate);
  assert.equal(fadeRow[0].fillMode, SIDE_V2_FILL_MODE.both);
  assert.equal(fadeRow[0].playState, SIDE_V2_PLAY_STATE.running);
  assert.equal(fadeRow[1].entryKind, SIDE_V2_ANIMATION_ENTRY_KIND.transition);
  assert.equal(fadeRow[1].keyframesRef, 0);
  assert.equal(fadeRow[1].propertyId, 1, 'opacity local properties pool id');
  closeTo(fadeRow[1].duration, 0.3, 'opacity transition 0.3s');
  assert.equal(fadeRow[1].easingKind, SIDE_V2_EASING_KIND.keyword);
  assert.equal(fadeRow[1].easingKeyword, SIDE_V2_EASING_KEYWORD.ease);
  const spinEntry = rows.animations[1].entries[0];
  assert.equal(spinEntry.keyframesRef, 2, 'spin local keyframes pool id');
  closeTo(spinEntry.delay, 2, 'spin delay 2s');
  assert.equal(spinEntry.easingKind, SIDE_V2_EASING_KIND.cubicBezier);
  closeTo(spinEntry.bezierX1, 0.1, 'cubic-bezier x1');
  closeTo(spinEntry.bezierY1, 0.7, 'cubic-bezier y1');
  closeTo(spinEntry.bezierX2, 1, 'cubic-bezier x2');
  closeTo(spinEntry.bezierY2, 0.1, 'cubic-bezier y2');
  assert.equal(spinEntry.iterationKind, SIDE_V2_ITERATION_KIND.finite);
  assert.equal(spinEntry.iterationCount, 3);
  assert.equal(spinEntry.direction, SIDE_V2_ANIMATION_DIRECTION.reverse);
  assert.equal(spinEntry.fillMode, SIDE_V2_FILL_MODE.forwards);
  assert.equal(spinEntry.playState, SIDE_V2_PLAY_STATE.running);
  const blinkEntry = rows.animations[2].entries[0];
  assert.equal(blinkEntry.keyframesRef, 3, 'blink local keyframes pool id');
  assert.equal(blinkEntry.easingKind, SIDE_V2_EASING_KIND.steps);
  assert.equal(blinkEntry.stepsCount, 4);
  assert.equal(blinkEntry.stepsPosition, SIDE_V2_STEPS_POSITION.jumpEnd);
  assert.equal(blinkEntry.iterationKind, SIDE_V2_ITERATION_KIND.infinite);
  assert.equal(blinkEntry.iterationCount, 0);
  assert.equal(blinkEntry.direction, SIDE_V2_ANIMATION_DIRECTION.normal);
  assert.equal(blinkEntry.fillMode, SIDE_V2_FILL_MODE.none);
  assert.equal(blinkEntry.playState, SIDE_V2_PLAY_STATE.running);

  // textExtras: stroke 1px red, tabular-nums, italic, nowrap, break-all, anywhere
  const extras = rows.textExtras[0];
  assert.equal(rows.textExtras.length, 1);
  assert.equal(extras.hasTextStroke, true);
  assert.equal(extras.textStrokeWidth, 1);
  assert.deepEqual(extras.textStrokeColor, [1, 0, 0, 1]);
  assert.equal(extras.hasTextFillColor, false);
  assert.equal(extras.fontVariantNumericMask, SIDE_V2_FONT_VARIANT_NUMERIC_BITS.tabularNums);
  assert.equal(extras.fontFamilyId, 1, 'fontFamilies local pool id');
  assert.equal(extras.fontStyle, SIDE_V2_FONT_STYLE.italic);
  assert.equal(extras.whiteSpace, 2, 'STYLE_V2_ENUM.whiteSpace.nowrap');
  assert.equal(extras.wordBreak, SIDE_V2_WORD_BREAK.breakAll);
  assert.equal(extras.overflowWrap, SIDE_V2_OVERFLOW_WRAP.anywhere);

  // images: object-fit cover / object-position 25% 75%
  const image = rows.images[0];
  assert.equal(rows.images.length, 1);
  assert.equal(image.resourceId, 0);
  assert.equal(image.objectFit, SIDE_V2_OBJECT_FIT.cover);
  assert.deepEqual(image.objectPositionX, { kind: 2, keyword: 0, unit: SIDE_V2_UNIT.percent, value: 25 });
  assert.deepEqual(image.objectPositionY, { kind: 2, keyword: 0, unit: SIDE_V2_UNIT.percent, value: 75 });

  assert.deepEqual(rows.resources, []);
  assert.deepEqual(rows.fontFamilies, ['"Test Font", monospace']);
  assert.deepEqual(rows.keyframes, ['fade', 'spin', 'blink']);
  assert.deepEqual(rows.properties, ['opacity']);
  assert.deepEqual(rows.tableStyles, []);
});

test('KT15/M68 T1.5 record side-ref words (108..119) match the UST1 table rows', () => {
  const ex = instantiateCore();
  const { out } = resolveCorpus(ex);

  const refsByNode = out.records.map((row) => Array.from(row.slice(108, 120)));
  assert.deepEqual(refsByNode, [
    [1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 0, 1],
    [0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0],
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0],
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0],
    [0, 0, 0, 0, 0, 0, 0, 0, 2, 1, 0, 0],
    [0, 0, 0, 0, 0, 0, 0, 0, 3, 1, 0, 0],
  ]);

  // SIDE_TABLE_REF_WORD maps the 12 kinds to words 108..119 in order; the
  // highest id referenced per kind equals the row count of that table.
  for (const kind of SIDE_TABLE_KIND) {
    const word = SIDE_TABLE_REF_WORD[kind];
    assert.equal(word, 108 + SIDE_TABLE_INDEX[kind]);
    const ids = out.records.map((row) => row[word]);
    for (const id of ids) assert.ok(id >= 0 && id <= out.sideRowCounts[SIDE_TABLE_INDEX[kind]],
      `${kind}: ref word ${word} id ${id} within row count ${out.sideRowCounts[SIDE_TABLE_INDEX[kind]]}`);
  }
  assert.equal(SIDE_TABLE_REF_WORD.gradients, 108);
  assert.equal(SIDE_TABLE_REF_WORD.shadows, 109);
  assert.equal(SIDE_TABLE_REF_WORD.transforms, 110);
  assert.equal(SIDE_TABLE_REF_WORD.clipShapes, 111);
  assert.equal(SIDE_TABLE_REF_WORD.filters, 112);
  assert.equal(SIDE_TABLE_REF_WORD.backdropFilters, 113);
  assert.equal(SIDE_TABLE_REF_WORD.backgroundLayers, 114);
  assert.equal(SIDE_TABLE_REF_WORD.gridTracks, 115);
  assert.equal(SIDE_TABLE_REF_WORD.animations, 116);
  assert.equal(SIDE_TABLE_REF_WORD.textExtras, 117);
  assert.equal(SIDE_TABLE_REF_WORD.tableStyles, 118);
  assert.equal(SIDE_TABLE_REF_WORD.images, 119);
});

test('KT15/M68 T1.6 raw wasm style exports reproduce the adapter stream byte-for-byte', () => {
  const ex = instantiateCore();
  const { out } = resolveCorpus(ex);

  const session = ex.air_style_session_new();
  assert.notEqual(session, 0, 'session handle allocated');
  try {
    const rules = { ptr: 0, len: 0 };
    {
      const ptr = ex.air_style_input_ensure(RULES_BYTES.length);
      assert.notEqual(ptr, 0);
      new Uint8Array(ex.memory.buffer, ptr, RULES_BYTES.length).set(RULES_BYTES);
      rules.ptr = ptr;
      rules.len = RULES_BYTES.length;
    }
    assert.equal(ex.air_style_register_rules(session, rules.ptr, rules.len) >>> 0, 0, 'register_rules status');
    let tree;
    {
      const ptr = ex.air_style_input_ensure(TREE_BYTES.length);
      assert.notEqual(ptr, 0);
      new Uint8Array(ex.memory.buffer, ptr, TREE_BYTES.length).set(TREE_BYTES);
      tree = { ptr, len: TREE_BYTES.length };
    }
    assert.equal(ex.air_style_set_tree(session, tree.ptr, tree.len) >>> 0, 0, 'set_tree status');
    assert.equal(ex.air_style_resolve(session) >>> 0, 0, 'resolve status');

    assert.equal(ex.air_style_node_count(session) >>> 0, 6);
    assert.equal(ex.air_style_recomputed_count(session) >>> 0, 6);
    const sidePtr = ex.air_style_side_bytes_ptr(session) >>> 0;
    const sideLen = ex.air_style_side_bytes_len(session) >>> 0;
    assert.notEqual(sidePtr, 0, 'side bytes pointer non-zero after resolve');
    assert.equal(sidePtr % 4, 0, 'side bytes pointer 4-byte aligned');
    assert.equal(sideLen, 1908);
    // Refresh the view after the calls above (memory may have grown).
    const sideBytes = new Uint8Array(ex.memory.buffer, sidePtr, sideLen).slice();
    assert.deepEqual(Array.from(sideBytes), Array.from(out.sideBytes),
      'raw wasm stream equals the adapter stream');

    const counts = [];
    for (let kind = 0; kind < SIDE_TABLE_KIND.length; kind += 1) {
      counts.push(ex.air_style_side_row_count(session, kind) >>> 0);
    }
    assert.deepEqual(counts, out.sideRowCounts);
    assert.equal(ex.air_style_side_row_count(session, 12) >>> 0, 0, 'unknown kind 12 returns 0');

    const recordsPtr = ex.air_style_styles_ptr(session) >>> 0;
    assert.notEqual(recordsPtr, 0);
    const flat = new Uint32Array(ex.memory.buffer, recordsPtr, 6 * RECORD_WORDS).slice();
    for (let node = 0; node < 6; node += 1) {
      const base = node * RECORD_WORDS;
      assert.deepEqual(
        Array.from(flat.slice(base, base + RECORD_WORDS)),
        Array.from(out.records[node]),
        `raw record ${node} equals adapter record`,
      );
    }

    // Raw value-kernel length parse on the same core: '12px' -> status 0,
    // one 16-byte record, unit code 0 (PX), f32 value 12.
    {
      const bytes = new TextEncoder().encode('12px');
      const ptr = ex.air_style_input_ensure(bytes.length);
      new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
      assert.equal(ex.air_style_value_parse_length(ptr, bytes.length, 0, 0, 0, 0, 800, 600) >>> 0, 0);
      assert.equal(ex.air_style_value_result_count() >>> 0, 1);
      assert.equal(ex.air_style_value_result_stride() >>> 0, 16);
      const resultPtr = ex.air_style_value_result_ptr() >>> 0;
      assert.notEqual(resultPtr, 0);
      const view = new DataView(ex.memory.buffer);
      assert.equal(view.getUint32(resultPtr, true), 0, 'length unit code PX');
      closeTo(view.getFloat32(resultPtr + 4, true), 12, 'raw parse_length value');
    }
  } finally {
    ex.air_style_session_free(session);
  }
  // Freed / unknown handles fail closed with zero outputs.
  assert.equal(ex.air_style_side_bytes_ptr(session) >>> 0, 0);
  assert.equal(ex.air_style_side_bytes_len(session) >>> 0, 0);
  assert.equal(ex.air_style_side_bytes_ptr(0xffff) >>> 0, 0);
  assert.equal(ex.air_style_side_bytes_len(0xffff) >>> 0, 0);
  assert.equal(ex.air_style_side_row_count(0xffff, 0) >>> 0, 0);
});

test('KT15/M68 T1.7 value kernel on the ABI 5 core parses concrete CSS values', () => {
  const ex = instantiateCore();
  const value = createValueCoreAdapter({ exports: ex, memory: ex.memory });

  const hsl = value.parseColor('hsl(120 100% 50%)');
  closeTo(hsl.r, 0, 'hsl red');
  closeTo(hsl.g, 1, 'hsl green');
  closeTo(hsl.b, 0, 'hsl blue');
  closeTo(hsl.a, 1, 'hsl alpha');

  const rgba = value.parseColor('rgba(1, 2, 3, 0.25)');
  closeTo(rgba.r, 1 / 255, 'rgba r');
  closeTo(rgba.g, 2 / 255, 'rgba g');
  closeTo(rgba.b, 3 / 255, 'rgba b');
  closeTo(rgba.a, 0.25, 'rgba a');

  const rebecca = value.parseColor('rebeccapurple');
  closeTo(rebecca.r, 0x66 / 255, 'rebeccapurple r');
  closeTo(rebecca.g, 0x33 / 255, 'rebeccapurple g');
  closeTo(rebecca.b, 0x99 / 255, 'rebeccapurple b');
  closeTo(rebecca.a, 1, 'rebeccapurple a');

  const current = value.parseColor('currentcolor', { currentColor: { r: 1, g: 0, b: 0, a: 0.5 } });
  assert.deepEqual(current, { r: 1, g: 0, b: 0, a: 0.5 });

  assert.deepEqual(value.parseLength('12px'), { value: 12, unit: 'px' });
  assert.deepEqual(value.parseLength('1.5em'), { value: 1.5, unit: 'em' });
  assert.deepEqual(value.parseLength('2rem'), { value: 2, unit: 'rem' });
  assert.deepEqual(value.parseLength('50%'), { value: 50, unit: '%' });
  assert.deepEqual(value.parseLength('auto'), { value: 0, unit: 'auto' });
  assert.deepEqual(value.parseLength('calc(10px + 5px)'), {
    value: 0,
    unit: 'calc',
    expression: 'calc(10px + 5px)',
  });

  // CSS transform matrices: translate(10px,20px) scale(1.5) post-multiplies
  // to [1.5, 0, 0, 1.5, 10, 20]; rotate(30deg) is [cos30, sin30, -sin30, cos30, 0, 0].
  assertF32Array(value.parseTransform('translate(10px, 20px) scale(1.5)'), [1.5, 0, 0, 1.5, 10, 20], 'transform matrix');
  assertF32Array(
    value.parseTransform('rotate(30deg)'),
    [Math.cos(Math.PI / 6), 0.5, -0.5, Math.cos(Math.PI / 6), 0, 0],
    'rotate(30deg) matrix',
  );
  assertF32Array(value.parseTransform('rotate(90deg)'), [0, 1, -1, 0, 0, 0], 'rotate(90deg) matrix');

  // Filters: blur(2px) brightness(120%); 2vw at an 800px viewport is 16px.
  const filters = value.parseFilterList('blur(2px) brightness(120%)');
  assert.equal(filters.length, 2);
  assert.equal(filters[0].type, 'blur');
  closeTo(filters[0].value, 2, 'blur(2px)');
  assert.equal(filters[1].type, 'brightness');
  closeTo(filters[1].value, 1.2, 'brightness(120%)');
  const vwFilter = value.parseFilterList('blur(2vw)', { lengthCtx: { viewport: { width: 800, height: 600 } } });
  assert.equal(vwFilter.length, 1);
  assert.equal(vwFilter[0].type, 'blur');
  closeTo(vwFilter[0].value, 16, 'blur(2vw) at 800px viewport');
  const saturated = value.parseFilterList('saturate(50%)');
  assert.equal(saturated[0].type, 'saturate');
  closeTo(saturated[0].value, 0.5, 'saturate(50%)');

  const shadows = value.parseShadowList('2px 3px 4px rgba(0, 0, 0, 0.5)');
  assert.equal(shadows.length, 1);
  assert.equal(shadows[0].offsetX, 2);
  assert.equal(shadows[0].offsetY, 3);
  assert.equal(shadows[0].blur, 4);
  assert.equal(shadows[0].spread, 0);
  assert.equal(shadows[0].inset, false);
  closeTo(shadows[0].color.a, 0.5, 'shadow alpha');

  const clip = value.parseClipPath('inset(10px 20px)');
  assert.equal(clip.type, 'inset');
  assert.deepEqual(clip.top, { type: 'length', value: 10, unit: 'px' });
  assert.deepEqual(clip.right, { type: 'length', value: 20, unit: 'px' });
  assert.deepEqual(clip.bottom, { type: 'length', value: 10, unit: 'px' });
  assert.deepEqual(clip.left, { type: 'length', value: 20, unit: 'px' });
  assert.equal(clip.round, null);
  const circle = value.parseClipPath('circle(40% at 25% 75%)');
  assert.equal(circle.type, 'circle');
  assert.deepEqual(circle.radius, { type: 'length', value: 40, unit: '%' });
  assert.deepEqual(circle.position.x, { type: 'length', value: 25, unit: '%' });
  assert.deepEqual(circle.position.y, { type: 'length', value: 75, unit: '%' });

  const gradient = value.parseGradient('linear-gradient(90deg, #ff0000 0%, #0000ff 100%)');
  assert.equal(gradient.type, 'linear');
  assert.equal(gradient.angle, 90);
  assert.equal(gradient.stops.length, 2);
  closeTo(gradient.stops[0].color.r, 1, 'gradient stop 0 red');
  closeTo(gradient.stops[0].position, 0, 'gradient stop 0 position');
  closeTo(gradient.stops[1].color.b, 1, 'gradient stop 1 blue');
  closeTo(gradient.stops[1].position, 1, 'gradient stop 1 position');

  const anim = value.parseAnimationShorthand('fade 1s ease-in 0.5s 2 alternate both');
  assert.equal(anim.name, 'fade');
  closeTo(anim.duration, 1, 'animation duration');
  closeTo(anim.delay, 0.5, 'animation delay');
  assert.equal(anim.timingFunction, 'ease-in');
  assert.equal(anim.iterationCount, 2);
  assert.equal(anim.direction, 'alternate');
  assert.equal(anim.fillMode, 'both');
  assert.equal(anim.playState, 'running');
  const trans = value.parseTransitionShorthand('opacity 0.3s ease');
  assert.equal(trans.property, 'opacity');
  closeTo(trans.duration, 0.3, 'transition duration');
  assert.equal(trans.delay, 0);
  assert.equal(trans.timingFunction, 'ease');

  assert.equal(value.parseFontStyle('italic'), 'italic');
  assert.equal(value.parseObjectPosition('25% 75%'), '25% 75%');
  assert.equal(value.parseBackgroundPosition('10% 20%'), '10% 20%');
  assert.equal(value.parseBackgroundPosition('left 10px top 20%, center'), 'left 10px top 20%, center center');
  assert.equal(value.parseBackgroundSize('100px 50px'), '100px 50px');
  assert.equal(value.parseBackgroundSize('cover, 10px 20%'), 'cover, 10px 20%');
});

test('KT15/M68 T1.8 style-kernel UST1 gridTracks stream drives core layout geometry', () => {
  const ex = instantiateCore();
  const styleAdapter = createStyleCoreAdapter({ core: ex });
  const styleOut = styleAdapter.resolve({ rules: RULES_BYTES, tree: GRID_TREE_BYTES });
  assert.equal(styleOut.status, 0);
  assert.deepEqual(Array.from(styleOut.errors), [0, 0, 0]);
  assert.deepEqual(styleOut.sideRowCounts, [0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0]);
  assert.equal(styleOut.sideBytes.length, 644);
  const decoded = decodeUst1(styleOut.sideBytes);
  assert.equal(decoded.header.totalWords, 161);
  assert.equal(decoded.header.flags, 0, 'no string pool: stream carries no string refs');
  assert.equal(decoded.directory[7].kind, 7);
  assert.equal(decoded.directory[7].fieldMaskLo, 7);
  assert.equal(decoded.directory[7].rowCount, 1);
  assert.equal(decoded.directory[7].rowsOffsetWords, 88);
  const gridRow = decodeSideTables(styleOut.sideBytes).gridTracks[0];
  assert.equal(gridRow.axis, SIDE_V2_GRID_AXIS.both);
  assert.equal(gridRow.columnTracks[0].value, 100);
  assert.equal(gridRow.columnTracks[1].kind, SIDE_V2_GRID_TRACK_KIND.fr);
  assert.equal(gridRow.rowTracks[0].value, 40);

  // Feed the exact style-kernel-emitted UST1 words to the layout namespace
  // on the same core instance (header: 300x600 viewport, 3 nodes, 2 styles).
  let pos = 0;
  const alloc = (bytes) => {
    pos = (pos + 3) & ~3;
    const ptr = pos;
    pos += bytes;
    return ptr;
  };
  const u32 = (ptr, value) => new DataView(ex.memory.buffer).setUint32(ptr, value >>> 0, true);
  const i32 = (ptr, value) => new DataView(ex.memory.buffer).setInt32(ptr, value | 0, true);
  const f32 = (ptr, value) => new DataView(ex.memory.buffer).setFloat32(ptr, value, true);
  const u16 = (ptr, value) => new DataView(ex.memory.buffer).setUint16(ptr, value, true);
  pos = ex.air_layout_input_ensure_capacity(32768 + 64);
  assert.notEqual(pos, 0);
  assert.equal(pos % 4, 0);

  const header = alloc(48);
  u32(header, LAYOUT_V2_ABI_VERSION);
  u32(header + 4, LAYOUT_HEADER_FULL);
  f32(header + 8, 300);
  f32(header + 12, 600);
  f32(header + 16, 16);
  u32(header + 20, 3);
  u32(header + 24, 2);
  u32(header + 28, 0);
  u32(header + 32, LAYOUT_FONT_ASSET_NONE);
  f32(header + 36, 0);
  f32(header + 40, 0);
  f32(header + 44, 1);

  const parent = alloc(12);
  const styleId = alloc(12);
  const flags = alloc(12);
  const textRunId = alloc(12);
  const intrinsicW = alloc(12);
  const intrinsicH = alloc(12);
  const colSpan = alloc(6);
  const rowSpan = alloc(6);
  const external = alloc(12);
  for (let i = 0; i < 3; i += 1) {
    i32(parent + i * 4, i === 0 ? -1 : 0);
    u32(styleId + i * 4, i === 0 ? 0 : 1);
    u32(flags + i * 4, 0);
    u32(textRunId + i * 4, LAYOUT_NONE_TEXT_RUN);
    f32(intrinsicW + i * 4, 0);
    f32(intrinsicH + i * 4, 0);
    u16(colSpan + i * 2, 1);
    u16(rowSpan + i * 2, 1);
    u32(external + i * 4, 10 + i);
  }
  const styleTable = alloc(2 * 512);
  new Uint8Array(ex.memory.buffer, styleTable, 1024).fill(0);
  // node 0: display:grid, width 300px, column-gap 10px, row-gap 4px, gridTracks ref 1
  u32(styleTable + W_DISPLAY * 4, DISPLAY_GRID);
  u32(styleTable + W_WIDTH_UNIT * 4, UNIT_PX);
  f32(styleTable + W_WIDTH_VALUE * 4, 300);
  u32(styleTable + W_COLUMN_GAP_UNIT * 4, UNIT_PX);
  f32(styleTable + W_COLUMN_GAP_VALUE * 4, 10);
  u32(styleTable + W_ROW_GAP_UNIT * 4, UNIT_PX);
  f32(styleTable + W_ROW_GAP_VALUE * 4, 4);
  u32(styleTable + W_GRID_TRACKS_REF * 4, 1);
  // node 1 (.cell): display:block
  u32(styleTable + 512 + W_DISPLAY * 4, DISPLAY_BLOCK);

  const handle = ex.air_layout_session_new();
  assert.notEqual(handle, 0);
  try {
    assert.equal(
      ex.air_layout_set_tree(handle, header, parent, styleId, flags, textRunId, intrinsicW, intrinsicH, colSpan, rowSpan, external, styleTable) >>> 0,
      LAYOUT_ERR_OK,
      'layout set_tree status',
    );
    const sidePtr = alloc(styleOut.sideBytes.length);
    new Uint8Array(ex.memory.buffer, sidePtr, styleOut.sideBytes.length).set(styleOut.sideBytes);
    const setRc = ex.air_layout_set_side_tables(handle, sidePtr, styleOut.sideBytes.length / 4) >>> 0;
    assert.equal(setRc, LAYOUT_ERR_OK, 'layout accepts the style-kernel UST1 stream');
    assert.equal(ex.air_layout_relayout(handle, header, 0, 0) >>> 0, LAYOUT_ERR_OK, 'relayout status');
    assert.equal(ex.air_layout_output_count(handle) >>> 0, 3, 'three layout boxes');

    const outPtr = ex.air_layout_output_ptr(handle) >>> 0;
    const dv = new DataView(ex.memory.buffer);
    const boxes = new Map();
    for (let i = 0; i < 3; i += 1) {
      const base = outPtr + i * LAYOUT_OUTPUT_STRIDE;
      const id = dv.getUint32(base + 132, true);
      boxes.set(id, [0, 1, 2, 3].map((k) => dv.getFloat32(base + 8 + k * 4, true)));
    }
    // 300px container, 40px row; columns are 100px + 10px gap + (300-100-10)=190px 1fr.
    assertF32Array(boxes.get(10), [0, 0, 300, 40], 'grid container box');
    assertF32Array(boxes.get(11), [0, 0, 100, 40], 'first cell box');
    assertF32Array(boxes.get(12), [110, 0, 190, 40], 'second cell box (100px column + 10px gap)');
  } finally {
    ex.air_layout_session_free(handle);
  }
});

// ---------------------------------------------------------------------------
// T2: negative / fail-closed & hygiene cases
// ---------------------------------------------------------------------------

test('KT15/M68 T2.1 corrupt, truncated, canonical and bad-magic UST1 streams fail closed', () => {
  const ex = instantiateCore();
  const { out } = resolveCorpus(ex);
  const good = out.sideBytes;

  const flipped = good.slice();
  flipped[flipped.length - 1] ^= 0xff;
  assert.throws(() => decodeUst1(flipped), (err) => err instanceof RangeError && /checksum mismatch/.test(err.message));
  expectKernelError(() => decodeSideTables(flipped), STYLE_KERNEL_ERROR.UST1_INVALID, /checksum mismatch/);
  expectKernelError(() => decodeUst1SideTables(flipped), STYLE_KERNEL_ERROR.UST1_INVALID, /checksum mismatch/);

  const truncated = good.slice(0, good.length - 20);
  expectKernelError(() => decodeSideTables(truncated), STYLE_KERNEL_ERROR.UST1_INVALID, /totalWords/);
  const truncatedHeader = good.slice(0, 20);
  expectKernelError(() => decodeSideTables(truncatedHeader), STYLE_KERNEL_ERROR.UST1_INVALID, /truncated UST1 header/);

  const badMagic = good.slice();
  badMagic[0] = 0x58; // 'X' -> "XST1"
  expectKernelError(() => decodeSideTables(badMagic), STYLE_KERNEL_ERROR.SST1_INVALID, /bad magic/);

  // Canonical streams carry no insertion-order row ids and are rejected by
  // the insertion-order bridge decoder.
  const canonical = encodeUst1(decodeUst1(good), { canonical: true });
  expectKernelError(() => decodeUst1SideTables(canonical), STYLE_KERNEL_ERROR.UST1_INVALID, /canonical UST1 streams/);
  expectKernelError(() => decodeSideTables(canonical), STYLE_KERNEL_ERROR.UST1_INVALID, /canonical UST1 streams/);

  const report = validateUst1(truncatedHeader);
  assert.equal(report.valid, false);
  assert.equal(report.header, null);
  assert.equal(report.decoded, null);
  assert.equal(report.errors.length, 1);
  assert.match(report.errors[0], /truncated UST1 header/);

  assert.equal(decodeUst1Clearable(new Uint8Array(0)), null, 'empty stream clear semantics');
  assert.throws(() => decodeUst1Clearable(new Uint8Array([1, 2, 3, 4])), RangeError);
  assert.throws(() => decodeUst1(new Uint8Array(0)), RangeError);
});

test('KT15/M68 T2.2 layout kernel rejects corrupt kernel-emitted UST1 fail-closed and stays atomic', () => {
  const ex = instantiateCore();
  const styleAdapter = createStyleCoreAdapter({ core: ex });
  const styleOut = styleAdapter.resolve({ rules: RULES_BYTES, tree: GRID_TREE_BYTES });
  assert.equal(styleOut.status, 0);
  const good = styleOut.sideBytes;

  let pos = 0;
  const alloc = (bytes) => {
    pos = (pos + 3) & ~3;
    const ptr = pos;
    pos += bytes;
    return ptr;
  };
  const u32 = (ptr, value) => new DataView(ex.memory.buffer).setUint32(ptr, value >>> 0, true);
  const i32 = (ptr, value) => new DataView(ex.memory.buffer).setInt32(ptr, value | 0, true);
  const f32 = (ptr, value) => new DataView(ex.memory.buffer).setFloat32(ptr, value, true);
  const u16 = (ptr, value) => new DataView(ex.memory.buffer).setUint16(ptr, value, true);
  pos = ex.air_layout_input_ensure_capacity(32768 + 64);
  assert.notEqual(pos, 0);

  const header = alloc(48);
  u32(header, LAYOUT_V2_ABI_VERSION);
  u32(header + 4, LAYOUT_HEADER_FULL);
  f32(header + 8, 300);
  f32(header + 12, 600);
  f32(header + 16, 16);
  u32(header + 20, 3);
  u32(header + 24, 2);
  u32(header + 28, 0);
  u32(header + 32, LAYOUT_FONT_ASSET_NONE);
  f32(header + 36, 0);
  f32(header + 40, 0);
  f32(header + 44, 1);
  const parent = alloc(12);
  const styleId = alloc(12);
  const flags = alloc(12);
  const textRunId = alloc(12);
  const intrinsicW = alloc(12);
  const intrinsicH = alloc(12);
  const colSpan = alloc(6);
  const rowSpan = alloc(6);
  const external = alloc(12);
  for (let i = 0; i < 3; i += 1) {
    i32(parent + i * 4, i === 0 ? -1 : 0);
    u32(styleId + i * 4, i === 0 ? 0 : 1);
    u32(flags + i * 4, 0);
    u32(textRunId + i * 4, LAYOUT_NONE_TEXT_RUN);
    f32(intrinsicW + i * 4, 0);
    f32(intrinsicH + i * 4, 0);
    u16(colSpan + i * 2, 1);
    u16(rowSpan + i * 2, 1);
    u32(external + i * 4, 10 + i);
  }
  const styleTable = alloc(2 * 512);
  new Uint8Array(ex.memory.buffer, styleTable, 1024).fill(0);
  u32(styleTable + W_DISPLAY * 4, DISPLAY_GRID);
  u32(styleTable + W_WIDTH_UNIT * 4, UNIT_PX);
  f32(styleTable + W_WIDTH_VALUE * 4, 300);
  u32(styleTable + W_COLUMN_GAP_UNIT * 4, UNIT_PX);
  f32(styleTable + W_COLUMN_GAP_VALUE * 4, 10);
  u32(styleTable + W_ROW_GAP_UNIT * 4, UNIT_PX);
  f32(styleTable + W_ROW_GAP_VALUE * 4, 4);
  u32(styleTable + W_GRID_TRACKS_REF * 4, 1);
  u32(styleTable + 512 + W_DISPLAY * 4, DISPLAY_BLOCK);

  const handle = ex.air_layout_session_new();
  assert.notEqual(handle, 0);
  try {
    assert.equal(
      ex.air_layout_set_tree(handle, header, parent, styleId, flags, textRunId, intrinsicW, intrinsicH, colSpan, rowSpan, external, styleTable) >>> 0,
      LAYOUT_ERR_OK,
    );

    // Fresh session: a corrupt stream is rejected and produces no output.
    const corrupt = good.slice();
    corrupt[corrupt.length - 1] ^= 0xff;
    const corruptPtr = alloc(corrupt.length);
    new Uint8Array(ex.memory.buffer, corruptPtr, corrupt.length).set(corrupt);
    assert.equal(ex.air_layout_set_side_tables(handle, corruptPtr, corrupt.length / 4) >>> 0, LAYOUT_ERR_INVALID_RECORD,
      'corrupt UST1 stream returns status 36');
    assert.equal(ex.air_layout_output_count(handle) >>> 0, 0, 'failed set_side_tables leaves no partial output');

    const truncated = good.slice(0, good.length - 20);
    const truncPtr = alloc(truncated.length);
    new Uint8Array(ex.memory.buffer, truncPtr, truncated.length).set(truncated);
    assert.equal(ex.air_layout_set_side_tables(handle, truncPtr, truncated.length / 4) >>> 0, LAYOUT_ERR_INVALID_RECORD,
      'truncated UST1 stream returns status 36');

    // Establish the good baseline, then prove a corrupt update is atomic:
    // the prior side table stays active and geometry is unchanged.
    const goodPtr = alloc(good.length);
    new Uint8Array(ex.memory.buffer, goodPtr, good.length).set(good);
    assert.equal(ex.air_layout_set_side_tables(handle, goodPtr, good.length / 4) >>> 0, LAYOUT_ERR_OK);
    assert.equal(ex.air_layout_relayout(handle, header, 0, 0) >>> 0, LAYOUT_ERR_OK);
    const readBoxes = () => {
      const outPtr = ex.air_layout_output_ptr(handle) >>> 0;
      const dv = new DataView(ex.memory.buffer);
      const boxes = new Map();
      for (let i = 0; i < 3; i += 1) {
        const base = outPtr + i * LAYOUT_OUTPUT_STRIDE;
        const id = dv.getUint32(base + 132, true);
        boxes.set(id, [0, 1, 2, 3].map((k) => dv.getFloat32(base + 8 + k * 4, true)));
      }
      return boxes;
    };
    const before = readBoxes();
    assert.equal(ex.air_layout_set_side_tables(handle, corruptPtr, corrupt.length / 4) >>> 0, LAYOUT_ERR_INVALID_RECORD);
    assert.equal(ex.air_layout_relayout(handle, header, 0, 0) >>> 0, LAYOUT_ERR_OK);
    const after = readBoxes();
    assertF32Array(after.get(10), before.get(10), 'container box preserved');
    assertF32Array(after.get(11), [0, 0, 100, 40], 'first cell box preserved');
    assertF32Array(after.get(12), [110, 0, 190, 40], 'second cell box preserved');
  } finally {
    ex.air_layout_session_free(handle);
  }
});

test('KT15/M68 T2.3 fault-injected style export wrappers fail closed with typed errors', () => {
  const ex = instantiateCore();
  // WebAssembly exports are non-writable: direct override throws, so wrappers
  // must be plain objects that spread the real exports and override entries.
  assert.throws(() => {
    ex.air_style_side_bytes_len = () => 0;
  }, TypeError, 'wasm export table is read-only');
  const wrapped = { ...ex, memory: ex.memory, air_style_side_bytes_len: () => 0x7fffffff };
  assert.equal(wrapped.air_style_side_bytes_len(), 0x7fffffff);
  assert.equal(wrapped.memory, ex.memory);
  assert.equal(typeof wrapped.air_style_session_new, 'function');

  const makeWrapper = (overrides) => ({ ...ex, memory: ex.memory, ...overrides });
  const runResolve = (overrides) => () => {
    const adapter = createStyleCoreAdapter({ core: makeWrapper(overrides) });
    return adapter.resolve({ rules: RULES_BYTES, tree: TREE_BYTES });
  };

  expectAdapterError(
    runResolve({ air_style_side_bytes_len: () => 0x7fffffff }),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
    (err) => /side-table dump exceeds wasm memory/.test(err.message),
  );
  expectAdapterError(
    runResolve({ air_style_side_bytes_ptr: () => 0 }),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
    (err) => /returned 0 with non-empty side bytes/.test(err.message),
  );
  expectAdapterError(
    runResolve({ air_style_side_bytes_len: () => 1, air_style_side_bytes_ptr: () => 0x7ffffff0 }),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
  );
  expectAdapterError(
    runResolve({ air_style_side_row_count: () => 1.5 }),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
    (err) => /non-integer value/.test(err.message),
  );
  expectAdapterError(
    runResolve({ air_style_side_row_count: () => { throw new Error('row-count boom'); } }),
    STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED,
    (err) => /row-count boom/.test(err.message),
  );
  expectAdapterError(
    runResolve({ air_style_styles_ptr: () => 0 }),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
  );
  expectAdapterError(
    runResolve({ air_style_errors_ptr: () => 0 }),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
  );
  expectAdapterError(
    runResolve({ air_style_input_ensure: () => 0 }),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
  );
  expectAdapterError(
    runResolve({ air_style_input_ptr: () => 1234 }),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
    (err) => /air_style_input_ptr\(\) returned 1234/.test(err.message),
  );
  expectAdapterError(
    runResolve({ air_style_register_rules: () => 11 }),
    STYLE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS,
  );
  expectAdapterError(
    runResolve({ air_style_resolve: () => 10 }),
    STYLE_CORE_ADAPTER_ERROR.BAD_HANDLE,
  );
  expectAdapterError(
    runResolve({ air_style_resolve: () => 20 }),
    STYLE_CORE_ADAPTER_ERROR.RULES_NOT_SET,
  );
  expectAdapterError(
    runResolve({ air_style_resolve: () => 21 }),
    STYLE_CORE_ADAPTER_ERROR.TREE_NOT_SET,
  );
  expectAdapterError(
    runResolve({ air_style_resolve: () => { throw new Error('resolve boom'); } }),
    STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED,
    (err) => /resolve boom/.test(err.message),
  );
  expectAdapterError(
    runResolve({ air_style_session_new: () => 0 }),
    STYLE_CORE_ADAPTER_ERROR.SESSION_ALLOC_FAILED,
  );
  expectAdapterError(
    () => createStyleCoreAdapter({ core: makeWrapper({ air_style_abi_version: () => 2 }) }),
    STYLE_CORE_ADAPTER_ERROR.ABI_VERSION_MISMATCH,
    (err) => err.details.abiVersion === 2,
  );
  expectAdapterError(
    () => createStyleCoreAdapter({ core: makeWrapper({ air_core_abi_version: () => 4 }) }),
    STYLE_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
    (err) => err.details.abiVersion === 4,
  );
  expectAdapterError(
    () => createStyleCoreAdapter({ core: makeWrapper({ air_core_capabilities: () => CORE_CAPABILITIES & ~STYLE_NAMESPACE_BIT }) }),
    STYLE_CORE_ADAPTER_ERROR.CAPABILITY_UNSUPPORTED,
  );
  const missing = { ...ex, memory: ex.memory };
  delete missing.air_style_side_bytes_ptr;
  expectAdapterError(
    () => createStyleCoreAdapter({ core: missing }),
    STYLE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    (err) => /air_style_side_bytes_ptr/.test(err.message),
  );
});

test('KT15/M68 T2.4 style adapter session lifecycle and node errors fail closed', () => {
  const ex = instantiateCore();
  const adapter = createStyleCoreAdapter({ core: ex });

  expectAdapterError(() => adapter.resolve({}), STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    (err) => Array.isArray(err.details.missing) && err.details.missing.includes('rules'));
  expectAdapterError(() => adapter.resolve({ rules: RULES_BYTES }), STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    (err) => err.details.missing.length === 1 && err.details.missing[0] === 'tree');

  const session = adapter.createSession();
  assert.equal(adapter.stats().live, 1);
  expectAdapterError(() => session.resolve(), STYLE_CORE_ADAPTER_ERROR.RULES_NOT_SET, (err) => err.details.status === 20);
  expectAdapterError(
    () => session.registerRules(Uint8Array.from([0x41, 0x50, 0x52, 0x31, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
    STYLE_CORE_ADAPTER_ERROR.APR1_REJECTED,
    (err) => err.details.status === 3 && err.details.apr1Name === 'BAD_VERSION',
  );
  expectAdapterError(
    () => session.setTree(Uint8Array.from([0x41, 0x53, 0x54, 0x31, 9, 0, 0, 0, 0, 0, 0, 0])),
    STYLE_CORE_ADAPTER_ERROR.TREE_REJECTED,
    (err) => err.details.status === 102 && err.details.treeName === 'VERSION',
  );
  expectAdapterError(() => session.readOutputs(), STYLE_CORE_ADAPTER_ERROR.NOT_RESOLVED);
  expectAdapterError(() => adapter.dispose(), STYLE_CORE_ADAPTER_ERROR.LIVE_SESSIONS,
    (err) => err.details.live === 1);
  assert.equal(session.dispose(), true);
  assert.equal(session.dispose(), false, 'double dispose returns false');
  assert.equal(adapter.dispose(), true);
  expectAdapterError(() => adapter.createSession(), STYLE_CORE_ADAPTER_ERROR.DISPOSED);

  // Unknown env() without a fallback fails closed as a node error (code 2),
  // surfaced as a typed error unless allowNodeErrors is requested.
  const badRules = rulesToApr1([
    { selector: '.bad', declarations: { width: 'env(no-such-var)' } },
    { selector: '.ok', declarations: { width: '10px' } },
  ]);
  const badRoot = elNode(1, 'bad', null);
  badRoot.childNodes.push(elNode(2, 'ok', badRoot));
  const badTree = encodeTreeV2(badRoot, { viewport: VIEWPORT });
  const fresh = createStyleCoreAdapter({ core: ex });
  expectAdapterError(
    () => fresh.resolve({ rules: badRules, tree: badTree }),
    STYLE_CORE_ADAPTER_ERROR.NODE_UNSUPPORTED,
    (err) => err.details.nodeIndex === 0 && err.details.rowErrorCode === 2,
  );
  const allowed = fresh.resolve({ rules: badRules, tree: badTree, allowNodeErrors: true });
  assert.equal(allowed.status, 0);
  assert.deepEqual(Array.from(allowed.errors), [2, 0]);
  assert.equal(allowed.errorCount, 1);
  assert.equal(allowed.ok, false);
  assert.equal(allowed.nodeErrors[0].nodeIndex, 0);
  assert.equal(allowed.nodeErrors[0].code, 2);
  assert.equal(allowed.nodeErrors[0].name, 'UNSUPPORTED');
});

test('KT15/M68 T2.5 value adapter and raw value exports fail closed on invalid input', () => {
  const ex = instantiateCore();
  const value = createValueCoreAdapter({ exports: ex, memory: ex.memory });

  // Non-strict returns null (oracle null-on-invalid convention) while raw wasm
  // statuses stay non-zero and error_code reports 2.
  assert.equal(value.parseColor('bogus-color'), null);
  assert.equal(value.parseLength('12bogus'), null);
  assert.equal(value.parseLength(''), null);
  assert.equal(value.parseTransform('bogus('), null);

  expectValueError(() => value.parseColor('bogus', { strict: true }), VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
    (err) => err.details.status === 2);
  expectValueError(() => value.parseColor('', { strict: true }), VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY,
    (err) => err.details.status === 1);
  expectValueError(() => value.parseLength('12bogus', { strict: true }), VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
    (err) => err.details.status === 2);
  expectValueError(() => value.parseLength('', { strict: true }), VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY);
  expectValueError(() => value.parseTransform('rotate(', { strict: true }), VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE);
  expectValueError(() => value.parseColor(42), VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID);
  expectValueError(() => value.parseColor(null), VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID);

  // Raw wasm parse statuses: invalid -> 2 with zero result records and
  // error_code 2; empty -> 1; never a silent success.
  {
    const bytes = new TextEncoder().encode('bogus-color');
    const ptr = ex.air_style_input_ensure(bytes.length);
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    assert.equal(ex.air_style_value_parse_color(ptr, bytes.length, 0, 0, 0, 0, 1) >>> 0, 2);
    assert.equal(ex.air_style_value_result_count() >>> 0, 0);
    assert.equal(ex.air_style_value_error_code() >>> 0, 2);
  }
  {
    const ptr = ex.air_style_input_ensure(0);
    assert.equal(ex.air_style_value_parse_color(ptr, 0, 0, 0, 0, 0, 1) >>> 0, 1);
    assert.equal(ex.air_style_value_result_count() >>> 0, 0);
  }
  {
    const bytes = new TextEncoder().encode('12bogus');
    const ptr = ex.air_style_input_ensure(bytes.length);
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    assert.equal(ex.air_style_value_parse_length(ptr, bytes.length, 0, 0, 0, 0, 800, 600) >>> 0, 2);
    assert.equal(ex.air_style_value_result_count() >>> 0, 0);
    assert.equal(ex.air_style_value_error_code() >>> 0, 2);
  }

  // Fault-injected value export wrappers (non-writable exports -> spread).
  assert.throws(() => {
    ex.air_style_value_parse_color = () => 0;
  }, TypeError, 'wasm export table is read-only');
  const wrap = (overrides) => ({ ...ex, memory: ex.memory, ...overrides });
  expectValueError(
    () => createValueCoreAdapter({ exports: wrap({ air_style_value_abi_version: () => 2 }), memory: ex.memory }),
    VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
  );
  expectValueError(
    () => createValueCoreAdapter({ exports: wrap({ air_style_value_abi_version: () => 'x' }), memory: ex.memory }),
    VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
  );
  {
    const faulty = createValueCoreAdapter({
      exports: wrap({ air_style_value_parse_color: () => { throw new Error('value boom'); } }),
      memory: ex.memory,
    });
    expectValueError(() => faulty.parseColor('red'), VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      (err) => /value boom/.test(err.message));
  }
  {
    const faulty = createValueCoreAdapter({
      exports: wrap({ air_style_value_parse_color: () => 'nope' }),
      memory: ex.memory,
    });
    expectValueError(() => faulty.parseColor('red'), VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      (err) => err.details.exportName === 'air_style_value_parse_color');
  }
  {
    const noExt = wrap({});
    delete noExt.air_style_value_parse_gradient;
    const faulty = createValueCoreAdapter({ exports: noExt, memory: ex.memory });
    expectValueError(() => faulty.parseGradient('linear-gradient(red, blue)'), VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      (err) => /air_style_value_parse_gradient/.test(err.message));
  }
  {
    const faulty = createValueCoreAdapter({
      exports: wrap({ air_style_value_parse_gradient: () => { throw new Error('gradient boom'); } }),
      memory: ex.memory,
    });
    expectValueError(() => faulty.parseGradient('linear-gradient(red, blue)'), VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE);
  }
  {
    const missingFn = wrap({});
    delete missingFn.air_style_value_parse_color;
    expectValueError(
      () => createValueCoreAdapter({ exports: missingFn, memory: ex.memory }),
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      (err) => /air_style_value_parse_color/.test(err.message),
    );
  }
  expectValueError(
    () => createValueCoreAdapter({ exports: ex, memory: new WebAssembly.Memory({ initial: 1 }) }),
    VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
  );
  expectValueError(
    () => createValueCoreAdapter({ exports: { air_style_value_abi_version: () => 1 } }),
    VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
  );
});

test('KT15/M68 T2.6 value core provider binding restores in try/finally and rejects bad providers', () => {
  const ex = instantiateCore();
  const previous = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider({ exports: ex, memory: ex.memory });
    const resolved = resolveValueCoreAdapter();
    assert.ok(resolved !== null, 'provider resolves an adapter');
    const red = resolved.parseColor('red');
    closeTo(red.r, 1, 'provider red r');
    closeTo(red.g, 0, 'provider red g');
    closeTo(red.b, 0, 'provider red b');
    closeTo(red.a, 1, 'provider red a');

    setValueCoreAdapterProvider(() => null);
    assert.equal(resolveValueCoreAdapter(), null, 'provider returning null resolves unbound');

    setValueCoreAdapterProvider(() => { throw new Error('provider boom'); });
    expectValueError(() => resolveValueCoreAdapter(), VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      (err) => /provider boom/.test(err.message));

    setValueCoreAdapterProvider({ exports: ex, memory: new WebAssembly.Memory({ initial: 1 }) });
    expectValueError(() => resolveValueCoreAdapter(), VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID);
  } finally {
    setValueCoreAdapterProvider(previous);
  }
  assert.equal(getValueCoreAdapterProvider(), previous, 'previous provider restored');
  if (previous === null) {
    assert.equal(resolveValueCoreAdapter(), null, 'no provider leaks after restore');
  }
});

test('KT15/M68 T2.7 style-side-tables-core accessors, determinism and module hygiene', () => {
  // Accessor surface: kinds in Rust ref-word order 108..119.
  assert.deepEqual(SIDE_TABLE_KIND, [
    'gradients', 'shadows', 'transforms', 'clipShapes', 'filters', 'backdropFilters',
    'backgroundLayers', 'gridTracks', 'animations', 'textExtras', 'tableStyles', 'images',
  ]);
  for (let i = 0; i < SIDE_TABLE_KIND.length; i += 1) {
    assert.equal(SIDE_TABLE_INDEX[SIDE_TABLE_KIND[i]], i);
    assert.equal(SIDE_TABLE_REF_WORD[SIDE_TABLE_KIND[i]], 108 + i);
  }

  // createSideTables: 12 independent empty arrays.
  const tables = createSideTables();
  assert.deepEqual(Object.keys(tables), SIDE_TABLE_KIND);
  for (const kind of SIDE_TABLE_KIND) assert.deepEqual(tables[kind], []);
  const other = createSideTables();
  assert.notEqual(tables.gradients, other.gradients);

  // addSideRowRuntime: 1-based ids, dedup of equal rows, deep copy isolation.
  const shadowRow = {
    target: SIDE_V2_SHADOW_TARGET.box,
    layers: [{ offsetX: 2, offsetY: 3, blur: 4, spread: 0, color: [0, 0, 0, 0.5], inset: false }],
  };
  const firstId = addSideRowRuntime(tables, 'shadows', shadowRow);
  const dupId = addSideRowRuntime(tables, 'shadows', shadowRow);
  assert.equal(firstId, 1);
  assert.equal(dupId, 1, 'equal row deduplicates to the same 1-based id');
  shadowRow.layers[0].offsetX = 99;
  assert.equal(tables.shadows[0].layers[0].offsetX, 2, 'stored row is a deep copy');
  assert.equal(addSideRowRuntime(other, 'shadows', shadowRow), 1, 'independent container starts at id 1');
  assert.equal(other.shadows[0].layers[0].offsetX, 99, 'mutated input row stored in the fresh container');
  assert.throws(() => addSideRowRuntime(tables, 'bogus', shadowRow), TypeError);
  assert.throws(() => addSideRowRuntime(null, 'shadows', shadowRow), TypeError);

  // buildStyleRecordV2WithSideRefs packs ids at the Rust ref words.
  const record = buildStyleRecordV2WithSideRefs({}, { shadows: 1, gradients: 2 });
  assert.equal(record.length, RECORD_WORDS);
  assert.equal(record[SIDE_TABLE_REF_WORD.shadows], 1);
  assert.equal(record[SIDE_TABLE_REF_WORD.gradients], 2);
  assert.equal(record[SIDE_TABLE_REF_WORD.transforms], 0);
  assert.throws(() => buildStyleRecordV2WithSideRefs({}, { bogus: 1 }), TypeError);
  assert.throws(() => buildStyleRecordV2WithSideRefs({}, { shadows: 1.5 }), RangeError);
  assert.throws(() => buildStyleRecordV2WithSideRefs({}, { fontFamilyTableId: 1 }), RangeError);
  assert.equal(buildStyleRecordV2WithSideRefs({}, { fontFamilyTableId: 0 })[SIDE_TABLE_REF_WORD.gradients], 0);

  // clip refbox meta accessor: WeakMap-keyed per row instance.
  const words = new Uint32Array(RECORD_WORDS);
  assert.equal(getClipShapeRefBoxMeta(words), undefined);
  assert.equal(setClipShapeRefBoxMeta(words, 'Padding-Box'), true);
  assert.equal(getClipShapeRefBoxMeta(words), 'padding-box');
  assert.equal(setClipShapeRefBoxMeta(words, 'bogus-box'), false);
  assert.equal(getClipShapeRefBoxMeta(words), 'padding-box', 'invalid keyword leaves prior meta intact');
  assert.equal(getClipShapeRefBoxMeta(new Uint32Array(RECORD_WORDS)), undefined);
  assert.equal(setClipShapeRefBoxMeta(null, 'border-box'), false);
  assert.equal(getClipShapeRefBoxMeta(null), undefined);

  // Interner identity and cloneSideRow -0 normalization.
  const interner = getStyleRecordV2Interner(tables);
  assert.equal(getStyleRecordV2Interner(tables), interner);
  assert.deepEqual(Object.keys(interner), ['resources', 'fontFamilies', 'keyframes', 'properties', 'gridLineNames']);
  assert.equal(interner.resources.size, 0);
  const cloned = cloneSideRow({ a: -0, b: [1, -0], c: 'x' });
  assert.equal(Object.is(cloned.a, 0), true, '-0 normalized to +0');
  assert.equal(Object.is(cloned.b[1], 0), true, 'nested -0 normalized to +0');

  // Determinism: repeated resolves on one instance and a fresh instance
  // produce byte-identical UST1 streams and row counts.
  const exA = instantiateCore();
  const first = resolveCorpus(exA).out;
  const second = resolveCorpus(exA).out;
  const exB = instantiateCore();
  const third = resolveCorpus(exB).out;
  assert.deepEqual(Array.from(first.sideBytes), Array.from(second.sideBytes), 'same-instance determinism');
  assert.deepEqual(Array.from(first.sideBytes), Array.from(third.sideBytes), 'cross-instance determinism');
  assert.deepEqual(first.sideRowCounts, second.sideRowCounts);
  assert.deepEqual(first.sideRowCounts, third.sideRowCounts);

  // Module hygiene: kernel/contract modules stay pure (no Node built-ins,
  // no host globals, LF endings) and this test imports no JS fallback module.
  const pureModules = [
    '../../src/air-style/style-core-adapter.mjs',
    '../../src/air-style/value-core-adapter.mjs',
    '../../src/air-contracts/style-side-tables-kernel-codec.mjs',
    '../../src/air-contracts/ust1-codec.mjs',
    '../../src/air-contracts/style-side-tables-core.mjs',
    '../../src/air-style/kernel-tree-encode.mjs',
  ];
  for (const relative of pureModules) {
    const source = readFileSync(new URL(relative, import.meta.url), 'utf8');
    assert.equal(/\bfrom\s+['"]node:/.test(source), false, `${relative}: no node: imports`);
    assert.equal(/\brequire\s*\(/.test(source), false, `${relative}: no require()`);
    assert.equal(/\bprocess\b/.test(source), false, `${relative}: no process`);
    assert.equal(/\bBuffer\b/.test(source), false, `${relative}: no Buffer`);
    assert.equal(/\bdocument\b/.test(source), false, `${relative}: no DOM document`);
    assert.equal(/\bwindow\b/.test(source), false, `${relative}: no window`);
    assert.equal(source.includes('\r'), false, `${relative}: LF endings`);
  }

  const selfSource = readFileSync(new URL(import.meta.url), 'utf8');
  assert.equal(selfSource.includes('\r'), false, 'test file uses LF endings');
  const forbiddenSpecifiers = [
    ['values', 'mjs'].join('.'),
    ['resolver', 'mjs'].join('.'),
    ['kernel-resolver', 'mjs'].join('.'),
  ];
  const forbiddenIdentifier = ['Style', 'Resolver'].join('');
  const importSpecifiers = Array.from(selfSource.matchAll(/from\s+['"]([^'"]+)['"]/g), (m) => m[1]);
  assert.ok(importSpecifiers.length > 0, 'imports detected');
  for (const specifier of importSpecifiers) {
    for (const forbidden of forbiddenSpecifiers) {
      assert.equal(specifier.endsWith(forbidden), false, `forbidden import ${specifier}`);
    }
  }
  assert.equal(selfSource.includes(forbiddenIdentifier), false, 'no JS cascade resolver symbol');
});
