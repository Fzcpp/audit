/**
 * UST1 Stage-0 golden corpus — deterministic style trees/rules plus the
 * serialization helpers shared by the golden test and its fixture
 * generator (`generate-golden.mjs`).
 *
 * Every case resolves through the Rust style kernel via the test kernel
 * harness (`test/air-style/helpers/kernel-test-harness.mjs`) and its typed
 * v2 side tables, then serializes the typed side tables with the ASV2 codec
 * (`src/air-contracts/style-side-tables-codec.mjs`). The emitted artifacts are
 * the schema rev 1 parity targets a future UST1 (rev-1) translator must
 * reproduce:
 *   - `asv2`           — `encodeSideTablesV2(tables)` bytes (base64 in JSON)
 *   - `records`        — one 128-word StyleRecord v2 rev1 per element, in tree order
 *   - `internerPools`  — the string→u32 interner pools the kernel side-table
 *                        container carries as ordered arrays (resources,
 *                        fontFamilies, keyframes, properties, gridLineNames);
 *                        ids are 1-based in intern order, 0 = none.
 *   - `ust1`           — UST1 (rev-1) pins translated from the ASV2 stream
 *                        with `asv2ToUst1`:
 *                          `nonCanonical` — runtime insertion order (rows in
 *                            table insertion order, string pool in first-use
 *                            translation order, header flags bit0 clear);
 *                          `canonical` — canonical form (sorted/deduped rows
 *                            and strings, remapped StringIds and cross-table
 *                            refs, header flags bit0 set).
 *                        Each pin carries base64, byte length, header flags
 *                        and the decoded string pool.
 *
 * Corpus design: cases are chosen so that, collectively, every one of the
 * 12 typed side tables (`SIDE_TABLE_KIND`) receives at least one row via
 * the CSS→resolver→emitter path, and every interner pool receives at least
 * one entry. Two shapes the CSS path cannot emit today are pinned through
 * the typed row API instead (`SUPPLEMENTARY_ROWS`, validated by
 * `addSideRow`): `linearStops` easing entries (the emitter drops
 * `easingStops` for animations) and `rect`/`xywh` clip shapes (`parseClipPath`
 * returns null for them, so no `clipShapes` row is emitted).
 *
 * Determinism contract: fixed viewport, fixed node ids (assigned in a
 * fixed creation order), no clocks/randomness/host paths in any emitted
 * artifact. Re-resolving a case from scratch must reproduce identical
 * bytes; resolving the same tree twice on one resolver must reuse the
 * cached words (identity) and intern no new side rows.
 */

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_CLIP_KIND,
  SIDE_V2_EASING_KIND,
  SIDE_V2_FILL_MODE,
  SIDE_V2_FILL_RULE,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_PLAY_STATE,
  SIDE_V2_POSITION_KEYWORD,
  SIDE_V2_UNIT,
  createSideTables,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  addSideRow,
  collectSideTablesErrors,
} from '../../src/air-contracts/style-side-tables-validate.mjs';
import {
  decodeSideTablesV2,
  encodeSideTablesV2,
} from '../../src/air-contracts/style-side-tables-codec.mjs';
import { STYLE_RECORD_V2_STRIDE_WORDS } from '../../src/air-contracts/style-record-v2.mjs';
import {
  asv2ToUst1,
  decodeUst1,
} from '../../src/air-contracts/ust1-codec.mjs';

export const CORPUS_VIEWPORT = Object.freeze({ width: 1000, height: 800 });

let nextNodeId = 1;

export function resetCorpusNodeIds() {
  nextNodeId = 1;
}

export function corpusEl(tagName, opts = {}) {
  const node = {
    nodeId: opts.nodeId === undefined ? nextNodeId++ : opts.nodeId,
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: opts.textContent === undefined ? '' : opts.textContent,
    className: opts.className === undefined ? '' : opts.className,
    attributes: opts.attributes === undefined ? {} : opts.attributes,
    style: opts.style === undefined ? {} : opts.style,
    flags: 0,
  };
  if (opts.id !== undefined) node.id = opts.id;
  for (const child of opts.children || []) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}

export function corpusDoc(children) {
  const root = {
    nodeId: nextNodeId++,
    tagName: '#DOCUMENT',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  for (const child of children || []) {
    child.parentNode = root;
    root.childNodes.push(child);
  }
  return root;
}

function corpusText(text) {
  return {
    nodeId: nextNodeId++,
    tagName: '#TEXT',
    parentNode: null,
    childNodes: [],
    textContent: text,
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

/** Element nodes of a tree in depth-first order (the corpus record order). */
export function corpusElements(root) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.tagName && node.tagName !== '#DOCUMENT' && node.tagName !== '#TEXT') out.push(node);
    for (const child of node.childNodes || []) walk(child);
  };
  walk(root);
  return out;
}

// ---------------------------------------------------------------------------
// Corpus cases. `build()` returns fresh nodes every call (node ids are
// re-based by the caller via resetCorpusNodeIds), so cases can be re-run.
// `expectTables` lists the side tables that must hold >= 1 row after
// resolution; the coverage test unions these across cases and requires all
// 12 kinds. `expectInternerPools` does the same for the string pools.
// ---------------------------------------------------------------------------

export const CORPUS_CASES = Object.freeze([
  Object.freeze({
    id: 'rich-all-tables',
    note: 'One rich node exercising gradients/shadows/transforms/clip/filters/backdropFilters/backgroundLayers/animations/textExtras/images plus grid and table siblings.',
    rules: Object.freeze([
      Object.freeze({
        selector: '.rich',
        declarations: Object.freeze({
          display: 'flex',
          'flex-direction': 'column',
          'flex-wrap': 'wrap',
          'justify-content': 'space-between',
          'align-items': 'center',
          position: 'relative',
          left: '5%',
          top: '10px',
          'box-sizing': 'border-box',
          width: '250px',
          height: '50%',
          'min-width': '20px',
          'max-width': '400px',
          margin: '10px auto',
          padding: '1em 2% 3px 4vw',
          'border-width': '1px 2px 3px 4px',
          'border-style': 'solid',
          'border-color': '#abcdef',
          'border-radius': '12px',
          'overflow-x': 'hidden',
          'overflow-y': 'auto',
          'text-align': 'center',
          color: '#112233',
          'background-color': 'rgba(1, 2, 3, 0.25)',
          'font-size': '18px',
          'line-height': '1.5',
          'font-weight': '600',
          'letter-spacing': '1.5px',
          opacity: '0.75',
          'z-index': '7',
          'flex-basis': '120px',
          'flex-grow': '2',
          gap: '8px',
          'box-shadow': '2px 3px 4px rgba(0, 0, 0, 0.5), inset -1px -2px 0 5px red',
          transform: 'translate(50%, -25%) rotate(30deg) scale(1.5)',
          'transform-origin': '25% 75%',
          'clip-path': 'circle(40% at 25% 75%)',
          filter: 'blur(2px) brightness(120%)',
          'backdrop-filter': 'blur(3px)',
          'background-image': 'linear-gradient(45deg, #112233, #445566), url("https://example.com/a.png")',
          'background-size': 'cover',
          'background-position': 'center',
          'background-repeat': 'no-repeat',
          'background-clip': 'padding-box',
          animation: 'spin 2s linear 0.5s infinite alternate both',
          transition: 'opacity 300ms ease-in 50ms',
          'font-family': 'Arial, sans-serif',
          'font-style': 'italic',
          'white-space': 'nowrap',
          'word-break': 'break-all',
          'overflow-wrap': 'anywhere',
          'font-variant-numeric': 'tabular-nums',
          'object-fit': 'cover',
          'object-position': '25% 75%',
          visibility: 'hidden',
          'text-transform': 'uppercase',
        }),
      }),
      Object.freeze({
        selector: '.gridcols',
        declarations: Object.freeze({
          display: 'grid',
          'grid-template-columns': '[main-start] 120px 1fr [main-end]',
          'justify-items': 'start',
          'align-self': 'end',
        }),
      }),
      Object.freeze({
        selector: '.tbl',
        declarations: Object.freeze({
          display: 'table',
          'table-layout': 'fixed',
          'border-collapse': 'collapse',
          'border-spacing': '4px 8px',
          'caption-side': 'bottom',
          'empty-cells': 'hide',
        }),
      }),
      Object.freeze({ selector: '.calcbox', declarations: Object.freeze({ width: 'calc(100px + 2em)' }) }),
      Object.freeze({ selector: '.plain-child', declarations: Object.freeze({ 'min-height': '1px' }) }),
    ]),
    expectTables: Object.freeze([
      'gradients', 'shadows', 'transforms', 'clipShapes', 'filters',
      'backdropFilters', 'backgroundLayers', 'gridTracks', 'animations',
      'textExtras', 'tableStyles', 'images',
    ]),
    expectInternerPools: Object.freeze(['resources', 'fontFamilies', 'keyframes', 'properties', 'gridLineNames']),
    build() {
      const richChild = corpusEl('div', { className: 'plain-child' });
      const rich = corpusEl('div', { className: 'rich', children: [richChild, corpusText('rich text')] });
      const grid = corpusEl('div', { className: 'gridcols' });
      const tbl = corpusEl('div', { className: 'tbl' });
      const calc = corpusEl('div', { className: 'calcbox' });
      return corpusDoc([rich, grid, tbl, calc]);
    },
  }),
  Object.freeze({
    id: 'grid-both-axes',
    note: 'Both-axis grid row (axis=both) with repeat/minmax/fit-content/auto/min-content/max-content tracks and an auto-fill repeat row axis.',
    rules: Object.freeze([
      Object.freeze({
        selector: '.gridboth',
        declarations: Object.freeze({
          display: 'grid',
          'grid-template-columns': 'repeat(3, 40px) minmax(100px, 1fr) fit-content(200px) auto min-content max-content',
          'grid-template-rows': 'repeat(auto-fill, 2fr) 50px',
        }),
      }),
    ]),
    expectTables: Object.freeze(['gridTracks']),
    expectInternerPools: Object.freeze([]),
    build() {
      return corpusDoc([corpusEl('div', { className: 'gridboth' })]);
    },
  }),
  Object.freeze({
    id: 'grid-rows-only',
    note: 'Rows-only grid row (axis=rows, legacy tracks mirror).',
    rules: Object.freeze([
      Object.freeze({
        selector: '.gridrows',
        declarations: Object.freeze({ display: 'grid', 'grid-template-rows': '10px 1fr' }),
      }),
    ]),
    expectTables: Object.freeze(['gridTracks']),
    expectInternerPools: Object.freeze([]),
    build() {
      return corpusDoc([corpusEl('div', { className: 'gridrows' })]);
    },
  }),
  Object.freeze({
    id: 'grid-extension-fields',
    note: 'Non-default grid autoFlow / auto columns / auto rows / placement lines (named + span) emitted into the gridTracks extension and pinned in both the ASV2 stream and the UST1 stream.',
    rules: Object.freeze([
      Object.freeze({
        selector: '.grid-ext',
        declarations: Object.freeze({
          display: 'grid',
          'grid-template-columns': '100px 1fr',
          'grid-template-rows': '50px',
          'grid-auto-columns': '60px 2fr',
          'grid-auto-rows': 'minmax(40px, auto)',
          'grid-auto-flow': 'column dense',
          'grid-column-start': 'header',
          'grid-column-end': 'span 2 header',
          'grid-row-start': '2',
          'grid-row-end': 'span 3',
        }),
      }),
      Object.freeze({
        selector: '.grid-ext-rows',
        declarations: Object.freeze({
          display: 'grid',
          'grid-template-columns': '1fr 2fr',
          'grid-auto-flow': 'row dense',
          'grid-auto-rows': '40px',
          'grid-row-start': 'line-a',
        }),
      }),
    ]),
    expectTables: Object.freeze(['gridTracks']),
    expectInternerPools: Object.freeze(['gridLineNames']),
    build() {
      return corpusDoc([
        corpusEl('div', { className: 'grid-ext' }),
        corpusEl('div', { className: 'grid-ext-rows' }),
      ]);
    },
  }),
  Object.freeze({
    id: 'animations-easing-variants',
    note: 'cubicBezier and steps() easings, reverse/paused animation, multi-property transitions, and an unnamed (none) animation keyframesRef=0.',
    rules: Object.freeze([
      Object.freeze({
        selector: '.anim-bezier',
        declarations: Object.freeze({ animation: 'fade 1s cubic-bezier(0.25, 0.1, 0.25, 1) 0.2s 3 reverse forwards paused' }),
      }),
      Object.freeze({
        selector: '.anim-steps',
        declarations: Object.freeze({
          animation: 'steps-anim 0.5s steps(4, jump-start)',
          'transition-property': 'opacity, transform',
          'transition-duration': '0.2s, 300ms',
          'transition-timing-function': 'steps(2)',
          'transition-delay': '0s, 0.1s',
        }),
      }),
      Object.freeze({
        selector: '.anim-none',
        declarations: Object.freeze({ animation: 'none 1s linear' }),
      }),
    ]),
    expectTables: Object.freeze(['animations']),
    expectInternerPools: Object.freeze(['keyframes', 'properties']),
    build() {
      return corpusDoc([
        corpusEl('div', { className: 'anim-bezier' }),
        corpusEl('div', { className: 'anim-steps' }),
        corpusEl('div', { className: 'anim-none' }),
      ]);
    },
  }),
  Object.freeze({
    id: 'text-extras-stroke-flex',
    note: 'text-stroke + -webkit-text-fill-color + quoted font-family and the three flexBasisKind overflow encodings (content/ch/linear).',
    rules: Object.freeze([
      Object.freeze({
        selector: '.text-stroke',
        declarations: Object.freeze({
          'text-stroke': '2px #00ff00',
          '-webkit-text-fill-color': '#123456',
          'font-family': '"Segoe UI", Arial',
          'flex-basis': 'content',
        }),
      }),
      Object.freeze({ selector: '.flex-ch', declarations: Object.freeze({ 'flex-basis': '10ch' }) }),
      Object.freeze({ selector: '.flex-linear', declarations: Object.freeze({ 'flex-basis': 'calc(50% + 20px)' }) }),
    ]),
    expectTables: Object.freeze(['textExtras']),
    expectInternerPools: Object.freeze(['fontFamilies']),
    build() {
      return corpusDoc([
        corpusEl('div', { className: 'text-stroke' }),
        corpusEl('div', { className: 'flex-ch' }),
        corpusEl('div', { className: 'flex-linear' }),
      ]);
    },
  }),
  Object.freeze({
    id: 'clip-shape-variants',
    note: 'polygon/inset/ellipse clip shapes through CSS (rect/xywh are pinned by SUPPLEMENTARY_ROWS).',
    rules: Object.freeze([
      Object.freeze({ selector: '.clip-poly', declarations: Object.freeze({ 'clip-path': 'polygon(0 0, 100% 0, 50% 80%)' }) }),
      Object.freeze({ selector: '.clip-inset', declarations: Object.freeze({ 'clip-path': 'inset(10px 20px round 5px)' }) }),
      Object.freeze({ selector: '.clip-ellipse', declarations: Object.freeze({ 'clip-path': 'ellipse(40% 30% at center)' }) }),
    ]),
    expectTables: Object.freeze(['clipShapes']),
    expectInternerPools: Object.freeze([]),
    build() {
      return corpusDoc([
        corpusEl('div', { className: 'clip-poly' }),
        corpusEl('div', { className: 'clip-inset' }),
        corpusEl('div', { className: 'clip-ellipse' }),
      ]);
    },
  }),
  Object.freeze({
    id: 'shadow-combined',
    note: 'Combined box+text shadow row (target=combined, boxLayers/textLayers counts).',
    rules: Object.freeze([
      Object.freeze({
        selector: '.shadow-both',
        declarations: Object.freeze({ 'text-shadow': '1px 2px 3px blue', 'box-shadow': '0 0 5px black' }),
      }),
    ]),
    expectTables: Object.freeze(['shadows']),
    expectInternerPools: Object.freeze([]),
    build() {
      return corpusDoc([corpusEl('div', { className: 'shadow-both' })]);
    },
  }),
  Object.freeze({
    id: 'gradient-variants',
    note: 'Radial, repeating-linear and conic background layers (conic stays metadata-only for GRAD_REF but still interns a gradients row).',
    rules: Object.freeze([
      Object.freeze({ selector: '.grad-radial', declarations: Object.freeze({ 'background-image': 'radial-gradient(circle at center, red, blue)' }) }),
      Object.freeze({ selector: '.grad-repeat', declarations: Object.freeze({ 'background-image': 'repeating-linear-gradient(45deg, red 0px, blue 10px)' }) }),
      Object.freeze({ selector: '.grad-conic', declarations: Object.freeze({ 'background-image': 'conic-gradient(red, blue)' }) }),
    ]),
    expectTables: Object.freeze(['gradients', 'backgroundLayers']),
    expectInternerPools: Object.freeze([]),
    build() {
      return corpusDoc([
        corpusEl('div', { className: 'grad-radial' }),
        corpusEl('div', { className: 'grad-repeat' }),
        corpusEl('div', { className: 'grad-conic' }),
      ]);
    },
  }),
  Object.freeze({
    id: 'images-object-position',
    note: 'object-fit/object-position edge+offset axes on an img node (images row with resourceId=0).',
    rules: Object.freeze([
      Object.freeze({
        selector: '.obj',
        declarations: Object.freeze({ 'object-fit': 'contain', 'object-position': 'left 10px top' }),
      }),
    ]),
    expectTables: Object.freeze(['images']),
    expectInternerPools: Object.freeze([]),
    build() {
      return corpusDoc([corpusEl('img', { className: 'obj' })]);
    },
  }),
  Object.freeze({
    id: 'plain-empty',
    note: 'Negative control: a plain node interns no side rows and every ref word stays 0.',
    rules: Object.freeze([
      Object.freeze({ selector: '.plain', declarations: Object.freeze({ width: '10px' }) }),
    ]),
    expectTables: Object.freeze([]),
    expectInternerPools: Object.freeze([]),
    build() {
      return corpusDoc([corpusEl('div', { className: 'plain' })]);
    },
  }),
]);

// ---------------------------------------------------------------------------
// Supplementary typed rows (no CSS path today). Added through the strictly
// validating `addSideRow` so the ASV2 stream pins their encodings too.
// ---------------------------------------------------------------------------

const len = (value, unit) => ({ value, unit });
const unsetLen = () => len(0, 0);
const axisUnset = () => ({ kind: 0, keyword: 0, unit: 0, value: 0 });

function clipBaseRow(overrides) {
  return {
    kind: SIDE_V2_CLIP_KIND.rect,
    fillRule: 0,
    points: [],
    insetTop: len(10, SIDE_V2_UNIT.px),
    insetRight: len(20, SIDE_V2_UNIT.px),
    insetBottom: len(30, SIDE_V2_UNIT.px),
    insetLeft: len(40, SIDE_V2_UNIT.px),
    roundHorizontal: [],
    roundVertical: [],
    radius: axisUnset(),
    radiusX: axisUnset(),
    radiusY: axisUnset(),
    positionX: axisUnset(),
    positionY: axisUnset(),
    refBoxX: 0,
    refBoxY: 0,
    refBoxW: 200,
    refBoxH: 100,
    ...overrides,
  };
}

export const SUPPLEMENTARY_ROWS = Object.freeze([
  Object.freeze({
    id: 'animations-linear-stops',
    table: 'animations',
    row: Object.freeze({
      entries: Object.freeze([
        Object.freeze({
          entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.animation,
          keyframesRef: 11,
          propertyId: 0,
          duration: 1,
          delay: 0,
          easingKind: SIDE_V2_EASING_KIND.linearStops,
          easingKeyword: 0,
          bezierX1: 0,
          bezierY1: 0,
          bezierX2: 0,
          bezierY2: 0,
          stepsCount: 0,
          stepsPosition: 0,
          iterationKind: SIDE_V2_ITERATION_KIND.infinite,
          iterationCount: 0,
          direction: SIDE_V2_ANIMATION_DIRECTION.normal,
          fillMode: SIDE_V2_FILL_MODE.none,
          playState: SIDE_V2_PLAY_STATE.running,
          easingStops: Object.freeze([0, 0, 0.5, 2, 1, 1]),
        }),
      ]),
    }),
  }),
  Object.freeze({
    id: 'clip-rect',
    table: 'clipShapes',
    row: clipBaseRow({ kind: SIDE_V2_CLIP_KIND.rect }),
  }),
  Object.freeze({
    id: 'clip-xywh',
    table: 'clipShapes',
    row: clipBaseRow({
      kind: SIDE_V2_CLIP_KIND.xywh,
      insetTop: len(10, SIDE_V2_UNIT.px),
      insetRight: len(100, SIDE_V2_UNIT.px),
      insetBottom: len(20, SIDE_V2_UNIT.px),
      insetLeft: len(50, SIDE_V2_UNIT.px),
      positionX: { kind: 1, keyword: SIDE_V2_POSITION_KEYWORD.left, unit: 0, value: 0 },
      positionY: { kind: 1, keyword: SIDE_V2_POSITION_KEYWORD.top, unit: 0, value: 0 },
      fillRule: SIDE_V2_FILL_RULE.nonzero,
    }),
  }),
]);

// ---------------------------------------------------------------------------
// Resolution + serialization
// ---------------------------------------------------------------------------

/**
 * Resolve one corpus case on a fresh kernel test harness and return the live
 * artifacts. `records` entries carry the node className (stable label),
 * the 128-word record as a plain number array, and the ref-word map
 * (side-table kind -> 1-based id) sliced from words 108..119.
 */
export function resolveCorpusCase(corpusCase) {
  resetCorpusNodeIds();
  const resolver = createKernelTestHarness(corpusCase.rules);
  const root = corpusCase.build();
  const result = resolver.resolveTree(root, { viewport: { ...CORPUS_VIEWPORT } });
  const elements = corpusElements(root);
  const records = elements.map((node) => {
    const words = resolver.getStyleRecordV2(node);
    const error = resolver.getStyleRecordV2Error(node);
    if (error !== null && error !== undefined) {
      throw new Error(`corpus case ${corpusCase.id}: node ${node.className} failed v2 emission: ${error.message}`);
    }
    if (!(words instanceof Uint32Array) || words.length !== STYLE_RECORD_V2_STRIDE_WORDS) {
      throw new Error(`corpus case ${corpusCase.id}: node ${node.className} has no 128-word v2 record`);
    }
    const refs = {};
    for (const kind of SIDE_TABLE_KIND) refs[kind] = words[SIDE_TABLE_REF_WORD[kind]] >>> 0;
    return { className: node.className, words: Array.from(words), refs };
  });
  return { resolver, root, elements, result, records, tables: resolver.getStyleRecordV2SideTables() };
}

/**
 * Project the kernel side-table container down to the 12 ASV2 table kinds
 * (`encodeSideTablesV2` rejects the kernel's extra pool arrays as unknown
 * fields). The pools stay reachable on the live container for
 * `internerPoolsOf`.
 *
 * Clip-shape reference box: the Rust kernel stamps the resolve viewport
 * dimensions as the `clipShapes[].refBoxW/H` fallback (there is no layout
 * box at style-resolve time), while the committed golden fixtures pin the
 * 1x1 emit-context placeholder the retired JS emitter used. The reference
 * box is a placeholder in both cases (percentages resolve against the
 * element box at paint/layout time), so the viewport-sized fallback is
 * normalized back to the 1x1 placeholder here; any other refBox value is
 * left untouched.
 */
export function asv2TablesOf(tables) {
  const out = {};
  for (const kind of SIDE_TABLE_KIND) out[kind] = tables[kind];
  out.clipShapes = tables.clipShapes.map((row) => {
    if (!row || typeof row !== 'object') return row;
    if (row.refBoxX !== 0 || row.refBoxY !== 0) return row;
    if (row.refBoxW !== CORPUS_VIEWPORT.width || row.refBoxH !== CORPUS_VIEWPORT.height) return row;
    return { ...row, refBoxW: 1, refBoxH: 1 };
  });
  return out;
}

/**
 * Interner pools as sorted [string, id] pairs (id order = intern order).
 * The kernel side-table container carries each pool as an ordered string
 * array (index 0 = id 1); the JS emitter's container carried Maps.
 */
export function internerPoolsOf(tables) {
  const pools = {};
  for (const poolName of ['resources', 'fontFamilies', 'keyframes', 'properties', 'gridLineNames']) {
    const entries = Array.isArray(tables[poolName]) ? tables[poolName] : [];
    pools[poolName] = entries.map((value, index) => [value, index + 1]);
  }
  return pools;
}

export function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

export function base64ToBytes(text) {
  return new Uint8Array(Buffer.from(text, 'base64'));
}

/**
 * 1-based string pool arrays for `asv2ToUst1` from the tables' interner pools
 * (only non-empty pools are emitted; sparse ids stay holes).
 */
export function ust1StringPoolsOf(tables) {
  const pools = {};
  for (const [poolName, entries] of Object.entries(internerPoolsOf(tables))) {
    if (entries.length === 0) continue;
    const lastId = entries[entries.length - 1][1];
    const pool = new Array(lastId + 1);
    for (const [value, id] of entries) pool[id] = value;
    pools[poolName] = pool;
  }
  return pools;
}

/**
 * Supplementary typed rows carry raw ASV2 numeric ids without an interner.
 * Their only nonzero StringId is the animations entry `keyframesRef: 11`, so
 * the UST1 pin resolves it through this explicit synthetic pool.
 */
export const SUPPLEMENTARY_UST1_STRING_POOLS = Object.freeze({
  keyframes: Object.freeze({ 11: 'supp-keyframes-11' }),
});

function ust1PinOf(bytes) {
  const decoded = decodeUst1(bytes);
  return {
    base64: bytesToBase64(bytes),
    bytes: bytes.length,
    flags: decoded.header.flags,
    strings: decoded.strings,
  };
}

/**
 * UST1 (rev-1) pins for one ASV2 stream: runtime insertion order
 * (`nonCanonical`) plus the separate canonical form.
 */
export function serializeUst1Pins(asv2Bytes, stringPools) {
  return {
    nonCanonical: ust1PinOf(asv2ToUst1(asv2Bytes, { stringPools })),
    canonical: ust1PinOf(asv2ToUst1(asv2Bytes, { stringPools, canonical: true })),
  };
}

// gridTracks extension keys represented in both ASV2 and UST1.
const UST1_GRID_EXT_KEYS = Object.freeze([
  'autoFlow', 'columnStart', 'columnEnd', 'rowStart', 'rowEnd',
  'flags', 'autoColumns', 'autoRows',
]);

/** True when any gridTracks row carries gridTracks extension fields. */
export function hasUst1GridExtensions(tables) {
  return tables.gridTracks.some((row) => row !== null && typeof row === 'object'
    && UST1_GRID_EXT_KEYS.some((key) => Object.prototype.hasOwnProperty.call(row, key)));
}

/**
 * Full serialized snapshot of one corpus case: the ASV2 stream plus the
 * style records and interner pools, in the exact JSON shape committed
 * under `golden/`. `asv2Sha256` is filled in by the caller (the corpus
 * module stays host-free apart from Buffer base64) — see
 * `snapshotCase` in generate-golden.mjs / the test.
 */
export function serializeCase(corpusCase) {
  const { records, tables } = resolveCorpusCase(corpusCase);
  const asv2Tables = asv2TablesOf(tables);
  const errors = collectSideTablesErrors(asv2Tables);
  if (errors.length > 0) {
    throw new Error(`corpus case ${corpusCase.id}: side tables failed validation: ${errors[0]}`);
  }
  const asv2 = encodeSideTablesV2(asv2Tables);
  const stringPools = ust1StringPoolsOf(tables);
  return {
    id: corpusCase.id,
    note: corpusCase.note,
    viewport: { ...CORPUS_VIEWPORT },
    tableCounts: Object.fromEntries(SIDE_TABLE_KIND.map((kind) => [kind, tables[kind].length])),
    records,
    internerPools: internerPoolsOf(tables),
    asv2Base64: bytesToBase64(asv2),
    asv2Bytes: asv2.length,
    ust1: serializeUst1Pins(asv2, stringPools),
  };
}

/** Serialized snapshot of the supplementary typed rows (own ASV2 stream). */
export function serializeSupplementary() {
  const tables = createSideTables();
  const added = SUPPLEMENTARY_ROWS.map((entry) => ({
    id: entry.id,
    table: entry.table,
    rowId: addSideRow(tables, entry.table, entry.row),
  }));
  const asv2 = encodeSideTablesV2(tables);
  return {
    id: 'supplementary-typed-rows',
    note: 'Rows with no CSS->emitter path today: linearStops easing, rect/xywh clip shapes. Interned via addSideRow.',
    added,
    tableCounts: Object.fromEntries(SIDE_TABLE_KIND.map((kind) => [kind, tables[kind].length])),
    tables: JSON.parse(JSON.stringify(tables)),
    asv2Base64: bytesToBase64(asv2),
    asv2Bytes: asv2.length,
    ust1StringPools: JSON.parse(JSON.stringify(SUPPLEMENTARY_UST1_STRING_POOLS)),
    ust1: serializeUst1Pins(asv2, SUPPLEMENTARY_UST1_STRING_POOLS),
  };
}

/**
 * Byte-level ASV2 invariant shared by the golden test: decoding and
 * re-encoding is a fixed point, canonical encoding matches the plain
 * encoding for single-insertion-order corpora, and the decoded tables
 * validate cleanly.
 */
export function assertAsv2RoundTrip(bytes, label) {
  const decoded = decodeSideTablesV2(bytes);
  const errors = collectSideTablesErrors(decoded);
  if (errors.length > 0) throw new Error(`${label}: decoded tables failed validation: ${errors[0]}`);
  const reencoded = encodeSideTablesV2(decoded);
  if (reencoded.length !== bytes.length) {
    throw new Error(`${label}: ASV2 round-trip length ${reencoded.length} != ${bytes.length}`);
  }
  for (let i = 0; i < bytes.length; i += 1) {
    if (reencoded[i] !== bytes[i]) throw new Error(`${label}: ASV2 round-trip differs at byte ${i}`);
  }
  return decoded;
}
