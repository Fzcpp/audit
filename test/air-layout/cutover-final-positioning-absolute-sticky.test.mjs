/**
 * KT09 (M62): kernel-only verification for CSS positioning — absolute, fixed,
 * and sticky — against the committed unified core
 * `crates/audit-core/dist-v5/audit_core.wasm` (ABI 5, 288 functions / 291
 * exports incl. memory, __data_end, __heap_base).
 *
 * Every geometry expectation below is computed from CSS spec semantics
 * (CSS 2.1 §10.3.7/§10.6.4 absolute positioning, CSS Position 3 §3.4 sticky
 * view rectangle) and asserted as literal numbers with tight f32 tolerance
 * (~1e-4). The kernel paths exercised are:
 *   - `createRustLayout` / `createLayoutEngine` over the committed core
 *     (`air_layout_*` namespace: set_tree, relayout, output rows, sticky table,
 *     sticky-v1 displacement table);
 *   - the real style kernel (`createStyleKernelResolver`, `air_style_*`) for
 *     an end-to-end resolver → layout scene;
 *   - direct raw ABI v2 calls (ptr/len memory staging, views refreshed after
 *     every call that may grow memory) for the sticky table and displacement
 *     rows;
 *   - fail-closed negative paths: fault-injected export wrappers (WebAssembly
 *     exports are non-writable, so the wrapper is a plain object
 *     `{ ...realExports, memory }` overriding specific functions), invalid
 *     roots, invalid sticky overrides, and missing sticky-v1 exports.
 *
 * Known kernel/facade bug (filed via tower.finding, NOT worked around here):
 * the M845 sticky side-band decode in `src/air-layout/rust-layout.mjs` reads
 * insets from `stickyPtr + off` instead of the per-row `sb + off`, so with two
 * or more sticky nodes every node reports row 0's insets. The raw ABI sticky
 * table bytes are correct and are asserted directly below; the side-band
 * assertions use single-sticky scenes where the decode is unambiguous.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  RustLayoutError,
  createRustLayout,
} from '../../src/air-layout/rust-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const VIEWPORT = Object.freeze({ width: 800, height: 600 });

const WASM_BYTES = new Uint8Array(readFileSync(fileURLToPath(WASM_URL)));
const CORE = loadCoreWasm({ wasmBytes: WASM_BYTES, abi: 5 });

// Output row column offsets (136-byte stride, ABI v2 rich output).
const OUTPUT_STRIDE = 136;
const OUT_OFF_RECT_BORDER = 8;
const OUT_OFF_RECT_CONTENT = 24;
const OUT_OFF_FLAGS = 116;
const OUT_OFF_STICKY_INDEX = 120;
const OUT_FLAG_FIXED = 1 << 1;
const OUT_FLAG_STICKY = 1 << 2;
const OUT_FLAG_CLIPPED = 1 << 0;

// 64-byte ABI sticky table row layout.
const STICKY_STRIDE = 64;
const STICKY_OFF_NODE_INDEX = 0;
const STICKY_OFF_MARGIN_BOX = 4;
const STICKY_OFF_CONSTRAINT_CB = 20;
const STICKY_OFF_INSET_TOP = 36;
const STICKY_OFF_INSET_RIGHT = 40;
const STICKY_OFF_INSET_BOTTOM = 44;
const STICKY_OFF_INSET_LEFT = 48;
const STICKY_OFF_FLAGS = 52;
const STICKY_OFF_SUBTREE_END = 56;
const STICKY_AUTO_SENTINEL = -3.4028234663852886e38;

// Sticky-v1 displacement row: 4 u32 words = 16 bytes.
const STICKY_DISP_STRIDE_U32 = 4;
const STICKY_FLAG_IS_STICKY = 1 << 0;
const STICKY_FLAG_SHIFTED_X = 1 << 1;
const STICKY_FLAG_SHIFTED_Y = 1 << 2;
const STICKY_FLAG_CLAMPED_TOP = 1 << 3;
const STICKY_FLAG_CLAMPED_BOTTOM = 1 << 4;
const STICKY_FLAG_CLAMPED_LEFT = 1 << 5;
const STICKY_FLAG_CLAMPED_RIGHT = 1 << 6;

const NODE_FLAG_STICKY = 1 << 4;
const HEADER_FULL = 1;
const HEADER_BYTES = 48;
const STYLE_WORDS = 128;

const EPS = 1e-4;

function approx(actual, expected, label = '') {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= EPS,
    `${label}: expected ${expected}, got ${actual} (tolerance ${EPS})`,
  );
}

function assertBox(box, expected, label = '') {
  assert.ok(box, `${label}: box present`);
  approx(box.x, expected[0], `${label}.x`);
  approx(box.y, expected[1], `${label}.y`);
  approx(box.w, expected[2], `${label}.w`);
  approx(box.h, expected[3], `${label}.h`);
}

function f32Bits(value) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, value, true);
  return new DataView(buf).getUint32(0, true);
}

function el(fields, children = []) {
  return {
    nodeType: 1,
    tagName: 'DIV',
    childNodes: children,
    styleRecordV2: encodeStyleRecordV2(fields),
  };
}

function layoutWith(engine, root, options = {}) {
  return engine.layoutTree(root, { viewport: VIEWPORT, ...options });
}

function makeEngine(options = {}) {
  return createRustLayout({ layoutCore: CORE, ...options });
}

// Plain-object export wrapper: WebAssembly exports are non-writable, so fault
// injection goes through `{ ...realExports, memory }` with overridden
// functions (never mutating the real exports object).
function wrapExports(overrides = {}) {
  const wrapped = { memory: CORE.exports.memory };
  for (const key of Object.keys(CORE.exports)) {
    if (key === 'memory') continue;
    wrapped[key] = (...args) => CORE.exports[key](...args);
  }
  return Object.assign(wrapped, overrides);
}

// ---------------------------------------------------------------------------
// T1: positive spec-semantics cases
// ---------------------------------------------------------------------------

test('KT09 T1a: absolute positioning resolves against the nearest positioned ancestor padding box', () => {
  const engine = makeEngine();
  try {
    // CSS 2.1 §10.3.7/§10.6.4: containing block = padding box of the nearest
    // positioned ancestor. Parent: 300x200 content + 10px padding + 2px border
    // on all sides => border box 324x224 at (0,0); padding box origin (2,2),
    // size 320x220. left:5 top:8 => abs border box at (2+5, 2+8) = (7,10).
    const abs = el({ position: 'absolute', left: 5, top: 8, width: 50, height: 30 });
    const parent = el({
      position: 'relative',
      width: 300,
      height: 200,
      paddingTop: 10,
      paddingRight: 10,
      paddingBottom: 10,
      paddingLeft: 10,
      borderTopWidth: 2,
      borderRightWidth: 2,
      borderBottomWidth: 2,
      borderLeftWidth: 2,
    }, [abs]);
    const root = el({ width: 800 }, [parent]);
    const res = layoutWith(engine, root);
    assertBox(res.nodes.get(parent), [0, 0, 324, 224], 'parent');
    assertBox(res.nodes.get(abs), [7, 10, 50, 30], 'abs');
  } finally {
    engine.dispose();
  }
});

test('KT09 T1b: absolute right/bottom anchor, stretch, over-constraint, and auto-margin equations', () => {
  const engine = makeEngine();
  try {
    // right:10 bottom:20 width:40 height:30 in 200x100 relative CB:
    // x = 200 - 10 - 40 = 150; y = 100 - 20 - 30 = 50.
    const rb = el({ position: 'absolute', right: 10, bottom: 20, width: 40, height: 30 });
    const rbParent = el({ position: 'relative', width: 200, height: 100 }, [rb]);

    // left+right and top+bottom with auto width/height stretch:
    // w = 200 - 10 - 30 = 160; h = 100 - 5 - 15 = 80.
    const stretch = el({ position: 'absolute', left: 10, right: 30, top: 5, bottom: 15 });
    const stretchParent = el({ position: 'relative', width: 200, height: 100 }, [stretch]);

    // Over-constrained left+right+width: CSS 2.1 §10.3.7 left wins, width kept.
    const over = el({ position: 'absolute', left: 10, right: 10, top: 0, width: 50, height: 20 });
    const overParent = el({ position: 'relative', width: 200, height: 100 }, [over]);

    // Auto margins absorb free space: left:10 right:10 width:100 in 200 CB
    // => free = 200 - 10 - 10 - 100 = 80, each auto margin 40 => x = 50.
    // top:5 bottom:15 height:40 in 100 CB => free = 100 - 5 - 15 - 40 = 40,
    // each 20 => y = 25.
    const autoM = el({
      position: 'absolute',
      left: 10,
      right: 10,
      top: 5,
      bottom: 15,
      width: 100,
      height: 40,
      marginLeft: 'auto',
      marginRight: 'auto',
      marginTop: 'auto',
      marginBottom: 'auto',
    });
    const autoParent = el({ position: 'relative', width: 200, height: 100 }, [autoM]);

    // Single auto margin (marginLeft auto only): free 80 goes to margin-left
    // => x = 10 + 80 = 90.
    const singleAuto = el({
      position: 'absolute',
      left: 10,
      right: 10,
      top: 0,
      width: 100,
      height: 20,
      marginLeft: 'auto',
    });
    const singleParent = el({ position: 'relative', width: 200, height: 100 }, [singleAuto]);

    const rootRb = el({ width: 200 }, [rbParent]);
    const rootStretch = el({ width: 200 }, [stretchParent]);
    const rootOver = el({ width: 200 }, [overParent]);
    const rootAuto = el({ width: 200 }, [autoParent]);
    const rootSingle = el({ width: 200 }, [singleParent]);
    assertBox(layoutWith(engine, rootRb).nodes.get(rb), [150, 50, 40, 30], 'right+bottom');
    assertBox(layoutWith(engine, rootStretch).nodes.get(stretch), [10, 5, 160, 80], 'stretch');
    assertBox(layoutWith(engine, rootOver).nodes.get(over), [10, 0, 50, 20], 'over-constrained');
    assertBox(layoutWith(engine, rootAuto).nodes.get(autoM), [50, 25, 100, 40], 'auto margins');
    assertBox(layoutWith(engine, rootSingle).nodes.get(singleAuto), [90, 0, 100, 20], 'single auto margin');
  } finally {
    engine.dispose();
  }
});

test('KT09 T1c: absolute percentage insets/sizes resolve against padding box and shrink-to-fit uses content width', () => {
  const engine = makeEngine();
  try {
    // Padding box 220x120 at (2,2) (200x100 content + 10px padding + 2px border).
    // left:50% => 110 + 2 = 112; top:25% => 30 + 2 = 32;
    // width:10% => 22; height:10% => 12.
    const pct = el({
      position: 'absolute',
      left: { value: 50, unit: '%' },
      top: { value: 25, unit: '%' },
      width: { value: 10, unit: '%' },
      height: { value: 10, unit: '%' },
    });
    const pctParent = el({
      position: 'relative',
      width: 200,
      height: 100,
      paddingTop: 10,
      paddingRight: 10,
      paddingBottom: 10,
      paddingLeft: 10,
      borderTopWidth: 2,
      borderRightWidth: 2,
      borderBottomWidth: 2,
      borderLeftWidth: 2,
    }, [pct]);

    // Shrink-to-fit: max-content preferred width capped by available space
    // (CSS 2.1 §10.3.7). Content child 120px => abs width 120.
    const inner = el({ width: 120, height: 10 });
    const shrink = el({ position: 'absolute', left: 0, top: 0 }, [inner]);
    const shrinkParent = el({ position: 'relative', width: 200, height: 100 }, [shrink]);

    // No positioned ancestor: containing block is the viewport (800x600);
    // left:100 top:50 is NOT offset by the non-positioned wrapper's padding.
    const vpAbs = el({ position: 'absolute', left: 100, top: 50, width: 20, height: 20 });
    const wrapper = el({ width: 300, height: 100, paddingTop: 20, paddingLeft: 20 }, [vpAbs]);

    const rootPct = el({ width: 800 }, [pctParent]);
    const rootShrink = el({ width: 800 }, [shrinkParent]);
    const rootWrap = el({ width: 800 }, [wrapper]);
    assertBox(layoutWith(engine, rootPct).nodes.get(pct), [112, 32, 22, 12], 'pct insets');
    assertBox(layoutWith(engine, rootShrink).nodes.get(shrink), [0, 0, 120, 10], 'shrink-to-fit');
    assertBox(layoutWith(engine, rootWrap).nodes.get(vpAbs), [100, 50, 20, 20], 'viewport CB');
  } finally {
    engine.dispose();
  }
});

test('KT09 T1d: fixed positioning anchors to the viewport, escapes overflow clipping, and follows a transform containing block', () => {
  const engine = makeEngine();
  try {
    // Viewport 800x600: right:10 bottom:5 width:40 height:20
    // => x = 800 - 10 - 40 = 750; y = 600 - 5 - 20 = 575.
    // Fixed boxes are not clipped by ancestor overflow (clipRect stays null).
    const fixed = el({ position: 'fixed', right: 10, bottom: 5, width: 40, height: 20 });
    const clip = el({ position: 'relative', left: 100, top: 50, overflow: 'hidden', width: 100, height: 100 }, [fixed]);
    const root = el({ position: 'relative', width: 300, height: 200 }, [clip]);
    const res = layoutWith(engine, root);
    const f = res.nodes.get(fixed);
    assertBox(f, [750, 575, 40, 20], 'fixed viewport');
    assert.equal(f.clipRect, null, 'fixed escapes ancestor overflow clip');

    // Fixed percentage insets resolve against the viewport 800x600:
    // left:50% => 400; top:25% => 150; width:10% => 80; height:10% => 60.
    const fixedPct = el({
      position: 'fixed',
      left: { value: 50, unit: '%' },
      top: { value: 25, unit: '%' },
      width: { value: 10, unit: '%' },
      height: { value: 10, unit: '%' },
    });
    const pctParent = el({ position: 'relative', width: 200, height: 100 }, [fixedPct]);
    const root2 = el({ width: 300 }, [pctParent]);
    const res2 = layoutWith(engine, root2);
    assertBox(res2.nodes.get(fixedPct), [400, 150, 80, 60], 'fixed pct viewport');

    // A transform ancestor (v2 transforms side table ref word 110) becomes the
    // containing block for fixed descendants. tf border box is 108x112 at
    // (0,0) (100x100 content + 5/3 left/right, 0/2 top/bottom padding/border),
    // so fixed left:7 top:9 lands at (7 + 3, 9 + 2) = (10, 11) — the padding
    // box origin of tf, NOT the viewport.
    const tfFixed = el({ position: 'fixed', left: 7, top: 9, width: 30, height: 20 });
    const tf = el({
      width: 100,
      height: 100,
      paddingTop: 10,
      paddingLeft: 5,
      borderTopWidth: 2,
      borderLeftWidth: 3,
    }, [tfFixed]);
    tf.styleRecordV2[110] = 1;
    const root3 = el({ width: 300, height: 200 }, [tf]);
    const transformRow = {
      matrix: [1, 0, 0, 1, 0, 0],
      originX: { unit: 0, value: 0 },
      originY: { unit: 0, value: 0 },
      originZ: { unit: 0, value: 0 },
      translatePercentX: 0,
      translatePercentY: 0,
      translatePercentCrossX: 0,
      translatePercentCrossY: 0,
      perspective: { unit: 0, value: 0 },
    };
    const res3 = layoutWith(engine, root3, { styleRecordV2SideTables: { transforms: [transformRow] } });
    assertBox(res3.nodes.get(tf), [0, 0, 108, 112], 'transform ancestor box');
    assertBox(res3.nodes.get(tfFixed), [10, 11, 30, 20], 'fixed in transform CB');

    // Absolute child inside a fixed box uses the fixed box's padding box.
    // fixed border box at (50,40) 100x80 (padding 0) => abs right:5 bottom:5
    // width:10 height:10 => x = 50 + 100 - 5 - 10 = 135; y = 40 + 80 - 5 - 10 = 105.
    const absInFixed = el({ position: 'absolute', right: 5, bottom: 5, width: 10, height: 10 });
    const fixedParent = el({ position: 'fixed', left: 50, top: 40, width: 100, height: 80 }, [absInFixed]);
    const root4 = el({ width: 800, height: 600 }, [fixedParent]);
    const res4 = layoutWith(engine, root4);
    assertBox(res4.nodes.get(fixedParent), [50, 40, 100, 80], 'fixed parent');
    assertBox(res4.nodes.get(absInFixed), [135, 105, 10, 10], 'abs inside fixed');
  } finally {
    engine.dispose();
  }
});

test('KT09 T1e: sticky boxes stay in flow at static position; side-band meta carries static box, margins, insets, CB, and subtree range', () => {
  const engine = makeEngine();
  try {
    // Sticky is an in-flow positioned box (M845 Phase A): insets never move the
    // LayoutBox; the sticky Map carries the static geometry for the scroll-time
    // solver. filler 100 + sticky 30 + after 20 => static y 100, after y 130.
    const st = el({ position: 'sticky', top: 10, left: 3, height: 30 });
    const after = el({ height: 20 });
    const scroller = el({ overflow: 'auto', width: 300, height: 200 }, [el({ height: 100 }), st, after]);
    const root = el({ width: 800 }, [scroller]);
    const res = layoutWith(engine, root);
    assertBox(res.nodes.get(st), [0, 100, 300, 30], 'sticky static box');
    assert.equal(res.nodes.get(after).y, 130, 'following flow content');
    assert.deepEqual(res.nodes.get(st).clipRect, [0, 0, 300, 200], 'scroller clip');

    const meta = res.sticky.get(st);
    assert.ok(meta, 'sticky meta present');
    assert.equal(meta.node, st);
    assert.equal(meta.parentNode, scroller);
    assert.deepEqual(meta.box, { x: 0, y: 100, w: 300, h: 30 });
    assert.deepEqual(meta.marginBox, { x: 0, y: 100, w: 300, h: 30 });
    assert.deepEqual(meta.margins, { top: 0, right: 0, bottom: 0, left: 0 });
    assert.deepEqual(meta.insets, { top: 10, right: null, bottom: null, left: 3 });
    assert.deepEqual(meta.cbContentBox, { x: 0, y: 0, w: 300, h: 200 });
    assert.deepEqual(meta.insetCbBox, { x: 0, y: 0, w: 300, h: 200 });
    assert.deepEqual(meta.recordRange, [3, 4]);
    // Static solve at header scroll 0: left:3 would shift the full-CB-width
    // box right by 3 but maxForward = CB width - box width = 0 clamps it,
    // so the kernel flags CLAMPED_RIGHT (64) alongside IS_STICKY (1) = 65.
    assert.equal(meta.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_CLAMPED_RIGHT);

    // Margins participate in the margin box; CB excludes parent padding and
    // border (parent content box). Parent: content 300x200 at (7,6)
    // (1px border + 5px top / 6px left padding). marginTop 15 => static border
    // y = 6 + 100(filler) + 15 = 121; marginLeft 7 => x = 7 + 7 = 14;
    // border w = 300 - 7 - 9 = 284. Margin box: x 7, y 106, w 300, h 30+15+4=49.
    const stM = el({ position: 'sticky', top: 10, height: 30, marginTop: 15, marginLeft: 7, marginBottom: 4, marginRight: 9 });
    const scrollerM = el({
      overflow: 'auto',
      width: 300,
      height: 200,
      paddingTop: 5,
      paddingLeft: 6,
      borderTopWidth: 1,
      borderLeftWidth: 1,
    }, [el({ height: 100 }), stM]);
    const rootM = el({ width: 800 }, [scrollerM]);
    const resM = layoutWith(engine, rootM);
    const metaM = resM.sticky.get(stM);
    assert.deepEqual(metaM.box, { x: 14, y: 121, w: 284, h: 30 });
    assert.deepEqual(metaM.marginBox, { x: 7, y: 106, w: 300, h: 49 });
    assert.deepEqual(metaM.margins, { top: 15, right: 9, bottom: 4, left: 7 });
    assert.deepEqual(metaM.insets, { top: 10, right: null, bottom: null, left: null });
    assert.deepEqual(metaM.cbContentBox, { x: 7, y: 6, w: 300, h: 200 });

    // Sticky root uses the viewport as its containing block; display:none
    // subtrees register no sticky meta and no box.
    const stRoot = el({ position: 'sticky', top: 5, width: 200, height: 50 });
    const resRoot = layoutWith(engine, stRoot);
    const metaRoot = resRoot.sticky.get(stRoot);
    assert.deepEqual(metaRoot.insets, { top: 5, right: null, bottom: null, left: null });
    assert.deepEqual(metaRoot.cbContentBox, { x: 0, y: 0, w: 800, h: 600 });
    assert.equal(metaRoot.parentNode, null);

    const hiddenSticky = el({ position: 'sticky', top: 0, height: 20 });
    const hidden = el({ display: 'none' }, [hiddenSticky]);
    const resHidden = layoutWith(engine, el({ width: 300, height: 200 }, [hidden, el({ height: 10 })]));
    assert.equal(resHidden.sticky.size, 0);
    assert.equal(resHidden.nodes.has(hiddenSticky), false);
  } finally {
    engine.dispose();
  }
});

test('KT09 T1f: sticky-v1 displacement solver produces exact per-row dx/dy/flags for top, bottom, horizontal, clamp, and nested sticky scenes', () => {
  const engine = makeEngine();
  try {
    // (1) Top sticky: static margin box y=100 h=30, scroller 300x200,
    // top:10, scroll y=100 => stickyStart = 100 + 10 = 110 > 100 => dy = +10.
    // flags = IS_STICKY | SHIFTED_Y. Rows: 4 (root, scroller, filler, sticky).
    const stTop = el({ position: 'sticky', top: 10, height: 30 });
    const scrollerTop = el({ overflow: 'auto', width: 300, height: 200 }, [el({ height: 100 }), stTop]);
    const rootTop = el({ width: 800 }, [scrollerTop]);
    layoutWith(engine, rootTop);
    const solver = engine.solveStickyDisplacements(new Map([
      [stTop, { scrollX: 0, scrollY: 100, viewW: 300, viewH: 200 }],
    ]));
    assert.ok(solver, 'solver result');
    assert.equal(solver.strideU32, STICKY_DISP_STRIDE_U32);
    assert.equal(solver.rows.length, 4);
    assert.deepEqual(solver.rows.map((r) => r.nodeRow), [0, 1, 2, 3]);
    approx(solver.rows[3].dx, 0, 'top dx');
    approx(solver.rows[3].dy, 10, 'top dy');
    assert.equal(solver.rows[3].flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
    assert.equal(solver.rows[0].flags, 0, 'non-sticky row flags');
    assert.deepEqual(solver.byNode.get(stTop), { dx: 0, dy: 10, flags: 5, nodeRow: 3 });

    // Clamp at containing block bottom: scroll y=1000, CB 0..200, static y=100
    // h=30 => maxForward = (0+200) - (100+30) = 70 => dy clamped to 70 with
    // CLAMPED_BOTTOM (flag 16) => flags = 1 | 4 | 16 = 21.
    const clamped = engine.solveStickyDisplacements(new Map([
      [stTop, { scrollX: 0, scrollY: 1000, viewW: 300, viewH: 200 }],
    ]));
    approx(clamped.rows[3].dy, 70, 'clamped dy');
    assert.equal(clamped.rows[3].flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y | STICKY_FLAG_CLAMPED_BOTTOM);

    // (2) Bottom sticky: filler 250 + sticky h=30 at static y=250, CB 0..200,
    // bottom:10, scroll y=0 => stickyEnd = 200 - 10 = 190; static end 280 >
    // 190 => shift = 190 - 280 = -90; maxBackward = cb.y - static.y = -250,
    // no clamp => dy = -90, flags = IS_STICKY | SHIFTED_Y (5).
    const stBottom = el({ position: 'sticky', bottom: 10, height: 30 });
    const scrollerBottom = el({ overflow: 'auto', width: 300, height: 200 }, [el({ height: 250 }), stBottom]);
    layoutWith(engine, el({ width: 800 }, [scrollerBottom]));
    const bottomOut = engine.solveStickyDisplacements(new Map([
      [stBottom, { scrollX: 0, scrollY: 0, viewW: 300, viewH: 200 }],
    ]));
    approx(bottomOut.rows[3].dy, -90, 'bottom dy');
    assert.equal(bottomOut.rows[3].flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);

    // (3) Horizontal sticky: box x=0 w=100, left:10, scroll x=120 =>
    // stickyStart = 120 + 10 = 130 > 0 => dx = +130; CB width 300 gives
    // maxForward = 300 - (0 + 100) = 200, no clamp. dy = 0.
    // flags = IS_STICKY | SHIFTED_X (3).
    const stX = el({ position: 'sticky', left: 10, width: 100, height: 30 });
    const scrollerX = el({ overflow: 'auto', width: 300, height: 200 }, [el({ width: 500, height: 50 }), stX]);
    layoutWith(engine, el({ width: 800 }, [scrollerX]));
    const xOut = engine.solveStickyDisplacements(new Map([
      [stX, { scrollX: 120, scrollY: 0, viewW: 300, viewH: 200 }],
    ]));
    approx(xOut.rows[3].dx, 130, 'horizontal dx');
    approx(xOut.rows[3].dy, 0, 'horizontal dy');
    assert.equal(xOut.rows[3].flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_X);

    // (4) Over-constrained top:10 + bottom:15, h=20, scroller 300x200.
    // scroll y=150: stickyStart = 160 > static 100 => forward shift 60;
    // maxForward = 200 - (100 + 20) = 80 => dy = 60, no clamp.
    // scroll y=50: stickyStart = 60 < 100, stickyEnd = 200-15=185 >= 120 =>
    // no shift (dy 0, flags IS_STICKY only).
    const stTB = el({ position: 'sticky', top: 10, bottom: 15, height: 20 });
    const scrollerTB = el({ overflow: 'auto', width: 300, height: 200 }, [el({ height: 100 }), stTB]);
    layoutWith(engine, el({ width: 800 }, [scrollerTB]));
    const tb150 = engine.solveStickyDisplacements(new Map([
      [stTB, { scrollX: 0, scrollY: 150, viewW: 300, viewH: 200 }],
    ]));
    approx(tb150.rows[3].dy, 60, 'top+bottom scroll150 dy');
    assert.equal(tb150.rows[3].flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
    const tb50 = engine.solveStickyDisplacements(new Map([
      [stTB, { scrollX: 0, scrollY: 50, viewW: 300, viewH: 200 }],
    ]));
    approx(tb50.rows[3].dy, 0, 'top+bottom scroll50 dy');
    assert.equal(tb50.rows[3].flags, STICKY_FLAG_IS_STICKY);

    // (5) Nested composition: outer sticky top:20 h=100 at y=150, inner sticky
    // top:7 h=10 at y=150 inside outer (CB 0..100 at y=150). scroll y=200,
    // view 300x200: outer stickyStart 220 > 150 => own shift 70, maxForward =
    // (0+200)-(150+100) = -50 => clamp to 0, CLAMPED_BOTTOM => flags 17
    // (1|16). Inner: stickyStart 207 > 150 => own shift 57; maxForward = (150+100)
    // - (150+10) = 90 => no clamp => own dy 57, flags 5; composed total
    // inner dy = 57 + outer total 0 = 57. Row 4 (inner) inherits ancestor
    // shift 0 => total 57; row 5 (following sibling) has no sticky ancestor.
    const inner = el({ position: 'sticky', top: 7, height: 10 });
    const outer = el({ position: 'sticky', top: 20, height: 100 }, [inner]);
    const scrollerN = el({ overflow: 'auto', width: 300, height: 200 }, [el({ height: 150 }), outer, el({ height: 100 })]);
    layoutWith(engine, el({ width: 800 }, [scrollerN]));
    const nested = engine.solveStickyDisplacements(new Map([
      [outer, { scrollX: 0, scrollY: 200, viewW: 300, viewH: 200 }],
      [inner, { scrollX: 0, scrollY: 200, viewW: 300, viewH: 200 }],
    ]));
    assert.equal(nested.rows.length, 6);
    approx(nested.rows[3].dy, 0, 'nested outer total dy');
    assert.equal(nested.rows[3].flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_CLAMPED_BOTTOM);
    approx(nested.rows[4].dy, 57, 'nested inner total dy');
    assert.equal(nested.rows[4].flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
    approx(nested.rows[5].dy, 0, 'following sibling dy');
    assert.equal(nested.rows[5].flags, 0);

    // (6) Sticky root: CB = viewport 800x600; static y=0 h=50, top:5,
    // scroll y=100 => stickyStart 105 > 0 => dy 105, maxForward 550 => no
    // clamp => flags 5.
    const stRoot = el({ position: 'sticky', top: 5, width: 200, height: 50 });
    layoutWith(engine, stRoot);
    const rootSolve = engine.solveStickyDisplacements(new Map([
      [stRoot, { scrollX: 0, scrollY: 100, viewW: 800, viewH: 600 }],
    ]));
    approx(rootSolve.rows[0].dy, 105, 'sticky root dy');
    assert.equal(rootSolve.rows[0].flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
  } finally {
    engine.dispose();
  }
});

test('KT09 T1g: raw ABI v2 sticky table rows decode per-node static margin box, CB, and insets from wasm memory', () => {
  const api = CORE.exports;
  const nodeCount = 7;
  const records = [
    encodeStyleRecordV2({ width: 800 }),
    encodeStyleRecordV2({ overflow: 'auto', width: 300, height: 200 }),
    encodeStyleRecordV2({ height: 50 }),
    encodeStyleRecordV2({ position: 'sticky', top: 11, height: 20 }),
    encodeStyleRecordV2({ height: 60 }),
    encodeStyleRecordV2({ position: 'sticky', top: 33, height: 25 }),
    encodeStyleRecordV2({ height: 10 }),
  ];
  const flat = new Uint32Array(nodeCount * STYLE_WORDS);
  records.forEach((row, index) => flat.set(row, index * STYLE_WORDS));
  const parent = [-1, 0, 1, 1, 1, 1, 1];
  const flags = [0, 0, 0, NODE_FLAG_STICKY, 0, NODE_FLAG_STICKY, 0];

  const handle = api.air_layout_session_new() >>> 0;
  assert.notEqual(handle, 0, 'session handle');
  try {
    const base = api.air_layout_input_ensure_capacity(65536) >>> 0;
    assert.notEqual(base, 0, 'arena base');
    let cursor = 0;
    const alloc = (bytes, align = 4) => {
      cursor = Math.ceil(cursor / align) * align;
      const ptr = base + cursor;
      cursor += Math.max(bytes, 1);
      return ptr;
    };
    const putU32 = (values) => {
      const ptr = alloc(values.length * 4, 4);
      const view = new DataView(api.memory.buffer);
      for (let i = 0; i < values.length; i += 1) view.setUint32(ptr + i * 4, values[i] >>> 0, true);
      return ptr;
    };
    const putI32 = (values) => {
      const ptr = alloc(values.length * 4, 4);
      const view = new DataView(api.memory.buffer);
      for (let i = 0; i < values.length; i += 1) view.setInt32(ptr + i * 4, values[i] | 0, true);
      return ptr;
    };
    const putF32 = (values) => {
      const ptr = alloc(values.length * 4, 4);
      const view = new DataView(api.memory.buffer);
      for (let i = 0; i < values.length; i += 1) view.setFloat32(ptr + i * 4, values[i], true);
      return ptr;
    };
    const putU16 = (values) => {
      const ptr = alloc(values.length * 2, 2);
      const view = new DataView(api.memory.buffer);
      for (let i = 0; i < values.length; i += 1) view.setUint16(ptr + i * 2, values[i], true);
      return ptr;
    };
    const putHeader = () => {
      const ptr = alloc(HEADER_BYTES, 4);
      const view = new DataView(api.memory.buffer);
      view.setUint32(ptr + 0, 2, true);
      view.setUint32(ptr + 4, HEADER_FULL, true);
      view.setFloat32(ptr + 8, 800, true);
      view.setFloat32(ptr + 12, 600, true);
      view.setFloat32(ptr + 16, 16, true);
      view.setUint32(ptr + 20, nodeCount, true);
      view.setUint32(ptr + 24, nodeCount, true);
      view.setUint32(ptr + 28, 0, true);
      view.setUint32(ptr + 32, 0xffffffff, true);
      view.setFloat32(ptr + 36, 0, true);
      view.setFloat32(ptr + 40, 0, true);
      view.setFloat32(ptr + 44, 1, true);
      return ptr;
    };
    const headerPtr = putHeader();
    const setStatus = api.air_layout_set_tree(
      handle,
      headerPtr,
      putI32(parent),
      putU32(records.map((_, i) => i)),
      putU32(flags),
      putU32(new Array(nodeCount).fill(0xffffffff)),
      putF32(new Array(nodeCount).fill(0)),
      putF32(new Array(nodeCount).fill(0)),
      putU16(new Array(nodeCount).fill(1)),
      putU16(new Array(nodeCount).fill(1)),
      putU32(Array.from({ length: nodeCount }, (_, i) => i)),
      putU32(flat),
    ) >>> 0;
    assert.equal(setStatus, 0, 'set_tree status');
    // Views must be refreshed after any call that may grow memory.
    const relayoutPtr = putHeader();
    assert.equal(api.air_layout_relayout(handle, relayoutPtr, 0, 0) >>> 0, 0, 'relayout status');

    // Output rows: sticky nodes at static y=50 (h=20) and y=130 (h=25);
    // flags_out carries OUT_FLAG_STICKY, sticky_index 0/1.
    const outCount = api.air_layout_output_count(handle) >>> 0;
    const outPtr = api.air_layout_output_ptr(handle) >>> 0;
    assert.equal(outCount, nodeCount);
    let outView = new DataView(api.memory.buffer);
    const rowBorder = (row) => [
      outView.getFloat32(outPtr + row * OUTPUT_STRIDE + OUT_OFF_RECT_BORDER, true),
      outView.getFloat32(outPtr + row * OUTPUT_STRIDE + OUT_OFF_RECT_BORDER + 4, true),
      outView.getFloat32(outPtr + row * OUTPUT_STRIDE + OUT_OFF_RECT_BORDER + 8, true),
      outView.getFloat32(outPtr + row * OUTPUT_STRIDE + OUT_OFF_RECT_BORDER + 12, true),
    ];
    const rowContent = (row) => [
      outView.getFloat32(outPtr + row * OUTPUT_STRIDE + OUT_OFF_RECT_CONTENT, true),
      outView.getFloat32(outPtr + row * OUTPUT_STRIDE + OUT_OFF_RECT_CONTENT + 4, true),
      outView.getFloat32(outPtr + row * OUTPUT_STRIDE + OUT_OFF_RECT_CONTENT + 8, true),
      outView.getFloat32(outPtr + row * OUTPUT_STRIDE + OUT_OFF_RECT_CONTENT + 12, true),
    ];
    const rowFlags = (row) => outView.getUint32(outPtr + row * OUTPUT_STRIDE + OUT_OFF_FLAGS, true);
    const rowStickyIndex = (row) => outView.getInt32(outPtr + row * OUTPUT_STRIDE + OUT_OFF_STICKY_INDEX, true);
    assert.deepEqual(rowBorder(3), [0, 50, 300, 20], 'sticky row 3 static box');
    assert.deepEqual(rowBorder(5), [0, 130, 300, 25], 'sticky row 5 static box');
    assert.equal(rowFlags(3) & OUT_FLAG_STICKY, OUT_FLAG_STICKY, 'row 3 sticky flag');
    assert.equal(rowFlags(5) & OUT_FLAG_STICKY, OUT_FLAG_STICKY, 'row 5 sticky flag');
    assert.equal(rowStickyIndex(3), 0);
    assert.equal(rowStickyIndex(5), 1);

    // ABI sticky table: 2 rows, each with its OWN inset (this is the raw
    // kernel truth; the JS side-band decode bug is documented in the header).
    const stickyCount = api.air_layout_sticky_count(handle) >>> 0;
    const stickyPtr = api.air_layout_sticky_ptr(handle) >>> 0;
    assert.equal(stickyCount, 2);
    assert.notEqual(stickyPtr, 0);
    const stickyView = new DataView(api.memory.buffer);
    const readSticky = (index) => {
      const base = stickyPtr + index * STICKY_STRIDE;
      return {
        nodeIndex: stickyView.getUint32(base + STICKY_OFF_NODE_INDEX, true),
        marginBox: [
          stickyView.getFloat32(base + STICKY_OFF_MARGIN_BOX, true),
          stickyView.getFloat32(base + STICKY_OFF_MARGIN_BOX + 4, true),
          stickyView.getFloat32(base + STICKY_OFF_MARGIN_BOX + 8, true),
          stickyView.getFloat32(base + STICKY_OFF_MARGIN_BOX + 12, true),
        ],
        cb: [
          stickyView.getFloat32(base + STICKY_OFF_CONSTRAINT_CB, true),
          stickyView.getFloat32(base + STICKY_OFF_CONSTRAINT_CB + 4, true),
          stickyView.getFloat32(base + STICKY_OFF_CONSTRAINT_CB + 8, true),
          stickyView.getFloat32(base + STICKY_OFF_CONSTRAINT_CB + 12, true),
        ],
        insetTop: stickyView.getFloat32(base + STICKY_OFF_INSET_TOP, true),
        insetRight: stickyView.getFloat32(base + STICKY_OFF_INSET_RIGHT, true),
        insetBottom: stickyView.getFloat32(base + STICKY_OFF_INSET_BOTTOM, true),
        insetLeft: stickyView.getFloat32(base + STICKY_OFF_INSET_LEFT, true),
        flags: stickyView.getUint32(base + STICKY_OFF_FLAGS, true),
        subtreeEnd: stickyView.getUint32(base + STICKY_OFF_SUBTREE_END, true),
      };
    };
    const row0 = readSticky(0);
    const row1 = readSticky(1);
    assert.equal(row0.nodeIndex, 3);
    assert.deepEqual(row0.marginBox, [0, 50, 300, 20]);
    assert.deepEqual(row0.cb, [0, 0, 300, 200]);
    approx(row0.insetTop, 11, 'row0 insetTop');
    assert.equal(row0.insetRight, STICKY_AUTO_SENTINEL);
    assert.equal(row0.insetBottom, STICKY_AUTO_SENTINEL);
    assert.equal(row0.insetLeft, STICKY_AUTO_SENTINEL);
    assert.equal(row0.flags, STICKY_FLAG_IS_STICKY);
    assert.equal(row0.subtreeEnd, 4);

    assert.equal(row1.nodeIndex, 5);
    assert.deepEqual(row1.marginBox, [0, 130, 300, 25]);
    assert.deepEqual(row1.cb, [0, 0, 300, 200]);
    approx(row1.insetTop, 33, 'row1 insetTop');
    assert.equal(row1.insetRight, STICKY_AUTO_SENTINEL);
    assert.equal(row1.flags, STICKY_FLAG_IS_STICKY);
    assert.equal(row1.subtreeEnd, 6);

    // Per-row scroll override through the sticky-v1 ABI: scroll y=200 on all
    // rows, view 300x200. Row 3: stickyStart 210 > 50 => shift 160; maxForward
    // = 200 - (50 + 20) = 130 => clamp 130, flags = 1|4|16 = 21.
    // Row 5: stickyStart 210 > 130 => shift 80; maxForward = 200 - (130+25)
    // = 45 => clamp 45, flags = 1|4|16 = 21.
    const scrollWords = [];
    for (let row = 0; row < nodeCount; row += 1) {
      scrollWords.push(row, f32Bits(0), f32Bits(200), f32Bits(0), f32Bits(0), f32Bits(300), f32Bits(200), 0);
    }
    cursor = 0;
    const scrollPtr = putU32(scrollWords);
    assert.equal(api.air_layout_sticky_set_scroll(handle, scrollPtr, nodeCount) >>> 0, 0, 'set_scroll status');
    const dispCount = api.air_layout_sticky_disp_count(handle) >>> 0;
    const dispPtr = api.air_layout_sticky_disp_ptr(handle) >>> 0;
    assert.equal(api.air_layout_sticky_disp_stride_u32() >>> 0, STICKY_DISP_STRIDE_U32);
    assert.equal(dispCount, nodeCount);
    assert.notEqual(dispPtr, 0);
    const dispView = new DataView(api.memory.buffer);
    const readDisp = (row) => ({
      nodeRow: dispView.getUint32(dispPtr + row * 16, true),
      dx: dispView.getFloat32(dispPtr + row * 16 + 4, true),
      dy: dispView.getFloat32(dispPtr + row * 16 + 8, true),
      flags: dispView.getUint32(dispPtr + row * 16 + 12, true),
    });
    const d3 = readDisp(3);
    assert.equal(d3.nodeRow, 3);
    approx(d3.dx, 0, 'disp row3 dx');
    approx(d3.dy, 130, 'disp row3 dy');
    assert.equal(d3.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y | STICKY_FLAG_CLAMPED_BOTTOM);
    const d5 = readDisp(5);
    assert.equal(d5.nodeRow, 5);
    approx(d5.dy, 45, 'disp row5 dy');
    assert.equal(d5.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y | STICKY_FLAG_CLAMPED_BOTTOM);
    assert.equal(readDisp(0).flags, 0, 'non-sticky row 0 flags');
    approx(readDisp(2).dy, 0, 'non-sticky row 2 dy');

    // Invalid sticky override rows fail closed with structured statuses and
    // keep the previous displacement table (atomic keep-old).
    assert.equal(api.air_layout_sticky_set_scroll(handle, 0, 1) >>> 0, 29, 'null pointer status');
    cursor = 0;
    const twoRows = putU32(new Array(16).fill(0));
    assert.equal(api.air_layout_sticky_set_scroll(handle, twoRows, 2) >>> 0, 36, 'row count mismatch status');
    const badScroll = [];
    for (let row = 0; row < nodeCount; row += 1) {
      badScroll.push(row, 0x7fc00000, f32Bits(200), f32Bits(0), f32Bits(0), f32Bits(300), f32Bits(200), 0);
    }
    cursor = 0;
    const badScrollPtr = putU32(badScroll);
    assert.equal(api.air_layout_sticky_set_scroll(handle, badScrollPtr, nodeCount) >>> 0, 36, 'NaN scroll status');
    // Failed calls keep the previous table.
    const keptView = new DataView(api.memory.buffer);
    approx(keptView.getFloat32(dispPtr + 3 * 16 + 8, true), 130, 'keep-old row3 dy');
    approx(keptView.getFloat32(dispPtr + 5 * 16 + 8, true), 45, 'keep-old row5 dy');
    // Invalid handle fails closed.
    assert.equal(api.air_layout_sticky_set_scroll(0, 0, 0) >>> 0, 32);
    assert.equal(api.air_layout_sticky_disp_count(0) >>> 0, 0);
    assert.equal(api.air_layout_sticky_disp_ptr(0) >>> 0, 0);
  } finally {
    api.air_layout_session_free(handle);
  }
});

test('KT09 T1h: style-kernel resolver feeds positioning styles end-to-end into the layout kernel with adapter parity', () => {
  const rules = [
    { selector: '.rel', declarations: { position: 'relative', width: '300px', height: '200px', 'padding-top': '10px', 'padding-right': '10px', 'padding-bottom': '10px', 'padding-left': '10px', 'border-top-width': '2px', 'border-right-width': '2px', 'border-bottom-width': '2px', 'border-left-width': '2px' } },
    { selector: '.abs', declarations: { position: 'absolute', left: '5px', top: '8px', width: '50px', height: '30px' } },
    { selector: '.scroller', declarations: { overflow: 'auto', width: '300px', height: '200px' } },
    { selector: '.filler', declarations: { height: '100px' } },
    { selector: '.stick', declarations: { position: 'sticky', top: '10px', left: '3px', height: '30px' } },
  ];
  const apr1 = encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({ prop, value: String(value), important: false })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
  const facade = createStyleKernelResolver({ core: CORE, precompiledRules: apr1 });
  const engine = makeEngine();
  const adapter = createLayoutEngine({ layoutCore: CORE });
  try {
    const mk = (className, children = []) => ({
      nodeType: 1,
      tagName: 'DIV',
      className,
      childNodes: children,
      style: {},
    });
    const abs = mk('abs');
    const rel = mk('rel', [abs]);
    const stick = mk('stick');
    const scroller = mk('scroller', [mk('filler'), stick]);
    const root = mk('', [rel, scroller]);
    const resolved = facade.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(resolved.nodeErrors.length, 0, 'style kernel row errors');
    // Kernel cascade results: position words (absolute=3, sticky=5, relative=2)
    // and px insets on the v2 row.
    assert.equal(facade.getStyleRecordV2(abs)[2], 3, 'abs position enum');
    assert.equal(facade.getStyleRecordV2(stick)[2], 5, 'sticky position enum');
    assert.equal(facade.getStyleRecordV2(rel)[2], 2, 'relative position enum');

    const hooks = {
      viewport: VIEWPORT,
      getStyleRecordV2: (node) => facade.getStyleRecordV2(node),
      getStyleRecordV2SideTables: () => facade.getStyleRecordV2SideTables(),
    };
    const res = engine.layoutTree(root, hooks);
    // rel 300x200 content + 10px padding + 2px border = 324x224 at (0,0);
    // abs at (2+5, 2+8) = (7,10).
    assertBox(res.nodes.get(rel), [0, 0, 324, 224], 'e2e rel');
    assertBox(res.nodes.get(abs), [7, 10, 50, 30], 'e2e abs');
    // Scroller flows after rel (y=224); filler 100 + sticky 30 => static y=324.
    assertBox(res.nodes.get(scroller), [0, 224, 300, 200], 'e2e scroller');
    assertBox(res.nodes.get(stick), [0, 324, 300, 30], 'e2e sticky static box');
    assert.deepEqual(res.nodes.get(stick).clipRect, [0, 224, 300, 200], 'e2e clip');
    const meta = res.sticky.get(stick);
    assert.deepEqual(meta.insets, { top: 10, right: null, bottom: null, left: 3 });
    assert.deepEqual(meta.cbContentBox, { x: 0, y: 224, w: 300, h: 200 });
    assert.deepEqual(meta.recordRange, [5, 6]);

    // createLayoutEngine adapter produces identical geometry.
    const viaAdapter = adapter.layoutTree(root, hooks);
    assertBox(viaAdapter.nodes.get(abs), [7, 10, 50, 30], 'adapter abs');
    assertBox(viaAdapter.nodes.get(stick), [0, 324, 300, 30], 'adapter sticky');
    assert.deepEqual(viaAdapter.sticky.get(stick).cbContentBox, { x: 0, y: 224, w: 300, h: 200 });
    const caps = adapter.getCapabilities();
    assert.equal(caps.wasm.available, true);
    assert.equal(caps.wasm.injected, true);
  } finally {
    adapter.dispose();
    engine.dispose();
    facade.dispose();
  }
});

// ---------------------------------------------------------------------------
// T2: negative / fail-closed & hygiene cases
// ---------------------------------------------------------------------------

test('KT09 T2a: fault-injected layout exports fail closed with typed RustLayoutError and non-zero kernel status', () => {
  const cases = [
    {
      name: 'set_tree status 10 (TREE)',
      override: { air_layout_set_tree: () => 10 },
      code: 'AIR_LAYOUT_TREE',
      status: 10,
      call: 'air_layout_set_tree',
    },
    {
      name: 'relayout status 28 (RICH_OUTPUT)',
      override: { air_layout_relayout: () => 28 },
      code: 'AIR_LAYOUT_RICH_OUTPUT',
      status: 28,
      call: 'air_layout_relayout',
    },
    {
      name: 'session_new returns 0',
      override: { air_layout_session_new: () => 0 },
      code: 'AIR_LAYOUT_SESSION_NEW_FAILED',
      status: undefined,
      call: undefined,
    },
    {
      name: 'abi_version returns 3',
      override: { air_layout_abi_version: () => 3 },
      code: 'AIR_LAYOUT_ABI_VERSION',
      status: undefined,
      call: undefined,
    },
  ];
  for (const entry of cases) {
    const wrapped = wrapExports(entry.override);
    const engine = createRustLayout({ layoutCore: { exports: wrapped, memory: CORE.exports.memory } });
    const root = el({ width: 800 }, [el({ height: 10 })]);
    assert.throws(
      () => engine.layoutTree(root, { viewport: VIEWPORT }),
      (err) => {
        assert.ok(err instanceof RustLayoutError, `${entry.name}: expected RustLayoutError, got ${err && err.name}`);
        assert.equal(err.code, entry.code, `${entry.name}: error code`);
        if (entry.status !== undefined) assert.equal(err.status, entry.status, `${entry.name}: status`);
        if (entry.call !== undefined) assert.equal(err.call, entry.call, `${entry.name}: call`);
        return true;
      },
      entry.name,
    );
    // Capability report surfaces the cached validation failure instead of
    // silently reporting the default standalone wasm as available.
    if (entry.code === 'AIR_LAYOUT_ABI_VERSION') {
      const caps = engine.getCapabilities();
      assert.equal(caps.wasm.available, false);
      assert.equal(caps.wasm.error.code, 'AIR_LAYOUT_ABI_VERSION');
      assert.match(caps.wasm.error.message, /version 3/);
      assert.match(caps.wasm.error.message, /expected 2/);
    }
    engine.dispose();
  }
});

test('KT09 T2b: fault-injected sticky-v1 set_scroll fails closed and missing sticky exports degrade to null solver', () => {
  // (a) Fault-injected sticky_set_scroll status 36 (INVALID_RECORD): the solver
  // must throw a typed error, never return stale or zeroed displacements.
  {
    const wrapped = wrapExports({ air_layout_sticky_set_scroll: () => 36 });
    const engine = createRustLayout({ layoutCore: { exports: wrapped, memory: CORE.exports.memory } });
    try {
      const st = el({ position: 'sticky', top: 10, height: 30 });
      const scroller = el({ overflow: 'auto', width: 300, height: 200 }, [el({ height: 100 }), st]);
      layoutWith(engine, el({ width: 800 }, [scroller]));
      assert.throws(
        () => engine.solveStickyDisplacements(new Map([[st, { scrollX: 0, scrollY: 100, viewW: 300, viewH: 200 }]])),
        (err) => {
          assert.ok(err instanceof RustLayoutError, 'expected RustLayoutError');
          assert.equal(err.code, 'AIR_LAYOUT_INVALID_RECORD');
          assert.equal(err.status, 36);
          assert.equal(err.stage, 'sticky');
          assert.equal(err.call, 'air_layout_sticky_set_scroll');
          return true;
        },
      );
    } finally {
      engine.dispose();
    }
  }
  // (b) Missing sticky-v1 export: capability report lists the missing export
  // and the solver returns null (no silent zero-displacement success).
  {
    const wrapped = wrapExports();
    delete wrapped.air_layout_sticky_set_scroll;
    const engine = createRustLayout({ layoutCore: { exports: wrapped, memory: CORE.exports.memory } });
    try {
      const stickyCaps = engine.getStickyCapabilities();
      assert.equal(stickyCaps.available, false);
      assert.equal(stickyCaps.reason, 'missing-exports');
      assert.deepEqual(stickyCaps.missing, ['air_layout_sticky_set_scroll']);
      assert.equal(stickyCaps.layoutBindingAvailable, true);
      const st = el({ position: 'sticky', top: 10, height: 30 });
      const res = layoutWith(engine, el({ width: 800 }, [st]));
      assert.equal(res.sticky.size, 1, 'side-band meta still present');
      assert.equal(res.sticky[Symbol.for('air-layout.sticky-v1-solver')], undefined, 'no solver facade');
      assert.equal(engine.solveStickyDisplacements(), null, 'solver degrades to null');
    } finally {
      engine.dispose();
    }
  }
  // (c) Invalid solver rows / NaN scroll / disposed engine fail closed with
  // typed errors rather than silently succeeding.
  {
    const engine = makeEngine();
    const st = el({ position: 'sticky', top: 10, height: 30 });
    const scroller = el({ overflow: 'auto', width: 300, height: 200 }, [el({ height: 100 }), st]);
    layoutWith(engine, el({ width: 800 }, [scroller]));
    for (const bad of [123, 'nope', {}]) {
      assert.throws(
        () => engine.solveStickyDisplacements(bad),
        (err) => err instanceof RustLayoutError && err.code === 'AIR_LAYOUT_STICKY_ROWS_INVALID',
        `invalid rows ${JSON.stringify(bad)}`,
      );
    }
    assert.throws(
      () => engine.solveStickyDisplacements(new Map([[st, { scrollX: NaN, scrollY: 0, viewW: 300, viewH: 200 }]])),
      (err) => err instanceof RustLayoutError && err.code === 'AIR_LAYOUT_INVALID_RECORD' && err.status === 36,
      'NaN scroll fails closed',
    );
    engine.dispose();
    assert.throws(
      () => engine.solveStickyDisplacements(),
      (err) => err instanceof RustLayoutError && err.code === 'AIR_LAYOUT_DISPOSED',
      'disposed engine fails closed',
    );
  }
  // (d) Invalid layout roots fail closed (TypeError, no silent empty layout).
  {
    const engine = makeEngine();
    try {
      for (const bad of [null, undefined, 42, 'x']) {
        assert.throws(
          () => engine.layoutTree(bad, { viewport: VIEWPORT }),
          (err) => err instanceof TypeError,
          `invalid root ${String(bad)}`,
        );
      }
    } finally {
      engine.dispose();
    }
  }
});

test('KT09 T2c: hygiene — committed dist-v5 surface, test determinism, and source LF/no-retired-imports', () => {
  // Export surface: 288 functions + memory + __data_end + __heap_base = 291,
  // zero imports; M591 unmerged air_style_extras_* exports must not be assumed.
  const module = new WebAssembly.Module(WASM_BYTES);
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'dist-v5 has 0 imports');
  const names = WebAssembly.Module.exports(module).map((entry) => entry.name);
  assert.equal(names.length, 291, '291 total exports');
  assert.equal(names.filter((n) => !['memory', '__data_end', '__heap_base'].includes(n)).length, 288, '288 functions');
  assert.ok(names.includes('memory'));
  assert.ok(names.includes('air_layout_sticky_set_scroll'));
  assert.ok(names.includes('air_layout_sticky_disp_ptr'));
  assert.ok(names.includes('air_layout_sticky_ptr'));
  assert.equal(names.some((n) => n.startsWith('air_style_extras_')), false, 'M591 extras exports absent in committed dist-v5');
  assert.equal(CORE.exports.air_core_abi_version(), 5);
  assert.equal(CORE.exports.air_core_capabilities(), 0x7ffffffe);
  assert.equal(CORE.exports.air_layout_abi_version(), 2);
  assert.equal(CORE.exports.air_layout_output_stride(), OUTPUT_STRIDE);
  assert.equal(CORE.exports.air_layout_sticky_disp_stride_u32(), STICKY_DISP_STRIDE_U32);

  // The real exports object is frozen against property redefinition, which is
  // why fault injection uses plain-object wrappers.
  assert.throws(
    () => Object.defineProperty(CORE.exports, 'air_layout_set_tree', { value: () => 10 }),
    (err) => err instanceof TypeError,
    'wasm exports are non-configurable',
  );

  // Same scene laid out twice in one engine produces bit-identical output.
  const engine = makeEngine();
  try {
    const st = el({ position: 'sticky', top: 10, left: 3, height: 30 });
    const scroller = el({ overflow: 'auto', width: 300, height: 200 }, [el({ height: 100 }), st]);
    const root = el({ width: 800 }, [scroller]);
    const first = layoutWith(engine, root);
    const second = layoutWith(engine, root);
    const snap = (res) => [...res.nodes.values()].map((b) => [b.x, b.y, b.w, b.h]);
    assert.deepEqual(snap(second), snap(first), 'repeated layout is deterministic');
    assert.deepEqual(
      second.sticky.get(st).insets,
      { top: 10, right: null, bottom: null, left: 3 },
      'sticky side-band deterministic',
    );
  } finally {
    engine.dispose();
  }

  // Hygiene: the test file is LF-only and only imports kernel/facade/adapter
  // paths (never the retired JS style value/resolver modules).
  const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(source.includes('\r'), false, 'LF only (0 CR)');
  const importLines = source.split('\n').filter((line) => /^\s*import\b/.test(line));
  const retired = [/\bvalues\.mjs['"]/, /\/resolver\.mjs['"]/, /StyleResolver/];
  for (const pattern of retired) {
    assert.equal(
      importLines.some((line) => pattern.test(line)),
      false,
      `must not import retired module ${pattern}`,
    );
  }
  for (const required of ['rust-layout.mjs', 'engine.mjs', 'kernel-resolver.mjs', 'audit_core.wasm']) {
    assert.ok(source.includes(required), `exercises ${required}`);
  }
});
