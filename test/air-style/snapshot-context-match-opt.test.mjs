/**
 * M954: snapshot context matching without per-node `contextKeyOf` string
 * building. The per-node / per-pseudo getter paths call
 * `ensureSnapshotForNode` / `snapshotReusableFor` with `{ viewport }`; the
 * viewport-only fast path must reuse the same snapshot row (no extra
 * `air_style_resolve` call) while every context change (width, safe area,
 * env/media options, prefers-reduced-motion, pointer/hover media, pseudo
 * states, pseudo-element selection, node class / root change) must produce the
 * fresh, correct style row.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { doc, el } from './helpers.mjs';
import { STYLE_V2_UNIT, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);

let cachedCoreModule = null;
function coreModule() {
  if (cachedCoreModule === null) {
    cachedCoreModule = new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL)));
  }
  return cachedCoreModule;
}

function instrumentedCore() {
  const instance = new WebAssembly.Instance(coreModule(), {});
  const real = instance.exports;
  const counts = { setTree: 0, resolve: 0 };
  const wrapped = {};
  for (const key of Object.keys(real)) {
    if (key === 'air_style_set_tree') {
      wrapped[key] = (...args) => {
        counts.setTree += 1;
        return real.air_style_set_tree(...args);
      };
    } else if (key === 'air_style_resolve') {
      wrapped[key] = (...args) => {
        counts.resolve += 1;
        return real.air_style_resolve(...args);
      };
    } else {
      wrapped[key] = real[key];
    }
  }
  return { core: { exports: wrapped, memory: real.memory }, counts };
}

function rgbOf(row) {
  return [
    readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_R),
    readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_G),
    readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_B),
  ].map((value) => Math.round(value * 255));
}

function opacityOf(row) {
  return readV2F32(row, STYLE_V2_WORD.OPACITY_VALUE);
}

function paddingLeftOf(row) {
  return {
    unit: row[STYLE_V2_WORD.PADDING_LEFT_UNIT] >>> 0,
    value: readV2F32(row, STYLE_V2_WORD.PADDING_LEFT_VALUE),
  };
}

function borderLeftOf(row) {
  return {
    unit: row[STYLE_V2_WORD.BORDER_LEFT_WIDTH_UNIT] >>> 0,
    value: readV2F32(row, STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE),
  };
}

const RULES = [
  {
    selector: '.card',
    declarations: {
      color: '#0000ff',
      'padding-left': 'calc(10px + env(safe-area-inset-left))',
    },
  },
  { selector: '.card', media: '(min-width: 800px)', declarations: { opacity: '0.5' } },
  { selector: '.card', media: '(pointer: coarse)', declarations: { color: '#ff0000' } },
  { selector: '.card', media: '(hover: none)', declarations: { 'border-left-width': '3px' } },
  { selector: '.card', media: '(prefers-reduced-motion: reduce)', declarations: { opacity: '0.25' } },
  { selector: '.card:hover', declarations: { color: '#00ff00' } },
  { selector: '.card:focus', declarations: { color: '#ffff00' } },
  { selector: '.card::before', declarations: { content: '"x"', color: '#112233' } },
  { selector: '.card::before', media: '(min-width: 800px)', declarations: { color: '#445566' } },
  { selector: '.card::after', declarations: { content: '"y"', color: '#778899' } },
  { selector: '.plain', declarations: { color: '#abcdef' } },
];

const WIDE = Object.freeze({ width: 1000, height: 800, safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 2 } });
const NARROW = Object.freeze({ width: 500, height: 800, safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 2 } });

function makeHarness() {
  const { core, counts } = instrumentedCore();
  const harness = createKernelTestHarness(RULES, { core });
  return { harness, counts };
}

test('M954 same viewport {viewport} repeated resolveNode/resolvePseudo/getter reuses the snapshot without re-solving', () => {
  const { harness, counts } = makeHarness();
  try {
    const card = el('div', { className: 'card' });
    const plain = el('div', { className: 'plain' });
    const root = doc([card, plain]);
    const first = harness.resolveTree(root, { viewport: WIDE });
    assert.deepEqual(first.nodeErrors, []);
    assert.equal(counts.resolve, 1, 'initial resolveTree runs the kernel once');
    const cardRow = first.stylesV2.get(card);
    const plainRow = first.stylesV2.get(plain);
    assert.ok(cardRow instanceof Uint32Array);
    assert.deepEqual(rgbOf(cardRow), [0, 0, 255]);
    assert.deepEqual(rgbOf(plainRow), [0xab, 0xcd, 0xef]);

    const resolvesAfterTree = counts.resolve;
    const setsAfterTree = counts.setTree;

    // Same viewport object and fresh deep-equal viewport objects (the shape
    // the assembly layout/paint paths pass per node / per pseudo).
    for (let i = 0; i < 12; i += 1) {
      const viewport = i % 2 === 0
        ? WIDE
        : { width: 1000, height: 800, safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 2 } };
      const row = harness.resolveNode(card, { viewport });
      assert.equal(row, cardRow, `resolveNode call ${i} reuses the snapshot row reference`);
      const plainNodeRow = harness.resolveNode(plain, { viewport });
      assert.equal(plainNodeRow, plainRow, `resolveNode plain call ${i} reuses the snapshot row reference`);
      const beforeRow = harness.resolvePseudo(card, '::before', { viewport });
      assert.ok(beforeRow instanceof Uint32Array);
      assert.deepEqual(rgbOf(beforeRow), [0x44, 0x55, 0x66], 'wide ::before color');
      assert.equal(harness.resolvePseudo(card, '::before', { viewport }), beforeRow, 'resolvePseudo reuses the pseudo row reference');
      const afterRow = harness.resolvePseudo(card, '::after', { viewport });
      assert.ok(afterRow instanceof Uint32Array);
      assert.deepEqual(rgbOf(afterRow), [0x77, 0x88, 0x99], 'wide ::after color');
      assert.equal(harness.getRootFontSize(card, { viewport }), 16, 'getter runs on the reused snapshot');
    }
    assert.equal(counts.resolve, resolvesAfterTree, 'viewport-only calls never invoke air_style_resolve again');
    assert.equal(counts.setTree, setsAfterTree, 'viewport-only calls never re-upload the tree');
    assert.equal(harness.getStyleRecordV2(card), cardRow, 'getter snapshot stays the same row');

    // A changed viewport must re-resolve and return the new row/value.
    const narrowResolves = counts.resolve;
    const narrowRow = harness.resolveNode(card, { viewport: NARROW });
    assert.notEqual(narrowRow, cardRow, 'changed width yields a fresh row');
    assert.equal(counts.resolve, narrowResolves + 1, 'changed width re-runs air_style_resolve once');
    assert.equal(opacityOf(narrowRow), 1, 'min-width: 800 rule no longer applies at 500px');
    assert.equal(opacityOf(cardRow), 0.5, 'wide row keeps min-width rule value');
    const narrowReuse = counts.resolve;
    assert.equal(harness.resolveNode(card, { viewport: NARROW }), narrowRow, 'narrow viewport is then reused');
    assert.equal(harness.resolvePseudo(card, '::before', { viewport: NARROW }), harness.resolvePseudo(card, '::before', { viewport: NARROW }));
    const narrowBefore = harness.resolvePseudo(card, '::before', { viewport: NARROW });
    assert.deepEqual(rgbOf(narrowBefore), [0x11, 0x22, 0x33], 'narrow ::before falls back to base color');
    assert.equal(counts.resolve, narrowReuse, 'narrow repeat calls reuse the snapshot');
  } finally {
    harness.dispose();
  }
});

test('M954 safe-area inset change re-resolves env() and returns the new resolved value', () => {
  const { harness, counts } = makeHarness();
  try {
    const card = el('div', { className: 'card' });
    const root = doc([card]);
    harness.resolveTree(root, { viewport: WIDE });
    const row2 = harness.resolveNode(card, { viewport: WIDE });
    assert.deepEqual(paddingLeftOf(row2), { unit: STYLE_V2_UNIT.px, value: 12 }, 'left inset 2 + 10px');
    const resolves = counts.resolve;
    assert.equal(harness.resolveNode(card, { viewport: WIDE }), row2, 'same insets reuse');
    assert.equal(counts.resolve, resolves);

    const left5 = { width: 1000, height: 800, safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 5 } };
    const row5 = harness.resolveNode(card, { viewport: left5 });
    assert.notEqual(row5, row2, 'changed inset re-resolves');
    assert.equal(counts.resolve, resolves + 1);
    assert.deepEqual(paddingLeftOf(row5), { unit: STYLE_V2_UNIT.px, value: 15 }, 'left inset 5 + 10px');
    const resolvesAfter = counts.resolve;
    assert.equal(harness.resolveNode(card, { viewport: { ...left5 } }), row5, 'fresh equal inset viewport reuses');
    assert.equal(counts.resolve, resolvesAfter);

    // In-place mutation of the same viewport object must not hit the stale row.
    const mutable = { width: 1000, height: 800, safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 5 } };
    assert.equal(harness.resolveNode(card, { viewport: mutable }), row5);
    mutable.safeAreaInsets.left = 8;
    const row8 = harness.resolveNode(card, { viewport: mutable });
    assert.notEqual(row8, row5, 'in-place inset mutation re-resolves');
    assert.deepEqual(paddingLeftOf(row8), { unit: STYLE_V2_UNIT.px, value: 18 }, 'left inset 8 + 10px');
  } finally {
    harness.dispose();
  }
});

test('M954 env/media/pointer/hover/reduced-motion options never reuse a mismatched snapshot', () => {
  const { harness, counts } = makeHarness();
  try {
    const card = el('div', { className: 'card' });
    const root = doc([card]);
    harness.resolveTree(root, { viewport: WIDE });
    const baseRow = harness.resolveNode(card, { viewport: WIDE });
    assert.deepEqual(rgbOf(baseRow), [0, 0, 255], 'base blue color');
    assert.equal(opacityOf(baseRow), 0.5);
    assert.deepEqual(borderLeftOf(baseRow), { unit: STYLE_V2_UNIT.px, value: 0 });

    // Pointer media via viewport field.
    const coarseVp = { width: 1000, height: 800, safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 2 }, pointer: 'coarse' };
    let resolves = counts.resolve;
    const coarseRow = harness.resolveNode(card, { viewport: coarseVp });
    assert.notEqual(coarseRow, baseRow);
    assert.equal(counts.resolve, resolves + 1);
    assert.deepEqual(rgbOf(coarseRow), [255, 0, 0], 'pointer: coarse rule applies');
    assert.equal(harness.resolveNode(card, { viewport: { ...coarseVp } }), coarseRow, 'coarse viewport reused');
    assert.equal(counts.resolve, resolves + 1);

    // Pointer media via the separate `env` option (extra key -> string key path).
    resolves = counts.resolve;
    const envOpts = { viewport: NARROW, env: { pointer: 'coarse' } };
    const envRow = harness.resolveNode(card, envOpts);
    assert.notEqual(envRow, baseRow);
    assert.equal(counts.resolve, resolves + 1);
    assert.deepEqual(rgbOf(envRow), [255, 0, 0], 'opts.env pointer: coarse applies');
    assert.equal(harness.resolveNode(card, { viewport: NARROW, env: { pointer: 'coarse' } }), envRow, 'same env option reuses');
    assert.equal(counts.resolve, resolves + 1);
    const envFine = harness.resolveNode(card, { viewport: NARROW, env: { pointer: 'fine' } });
    assert.notEqual(envFine, envRow, 'changed env option re-resolves');
    assert.deepEqual(rgbOf(envFine), [0, 0, 255], 'fine pointer returns base blue');
    assert.equal(counts.resolve, resolves + 2);

    // Hover media.
    const hoverVp = { width: 1000, height: 800, hover: 'none' };
    const hoverRow = harness.resolveNode(card, { viewport: hoverVp });
    assert.notEqual(hoverRow, baseRow);
    assert.deepEqual(borderLeftOf(hoverRow), { unit: STYLE_V2_UNIT.px, value: 3 }, 'hover: none rule applies');

    // Reduced motion via viewport field and via the separate `media` option.
    const reducedVp = { width: 1000, height: 800, prefersReducedMotion: 'reduce', safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 2 } };
    const reducedRow = harness.resolveNode(card, { viewport: reducedVp });
    assert.notEqual(reducedRow, baseRow);
    assert.equal(opacityOf(reducedRow), 0.25, 'prefers-reduced-motion: reduce applies');
    const mediaRow = harness.resolveNode(card, { viewport: WIDE, media: { prefersReducedMotion: 'reduce' } });
    assert.notEqual(mediaRow, baseRow);
    assert.equal(opacityOf(mediaRow), 0.25, 'opts.media prefersReducedMotion applies');
    resolves = counts.resolve;
    assert.equal(harness.resolveNode(card, { viewport: WIDE, media: { prefersReducedMotion: 'reduce' } }), mediaRow, 'same media option reuses');
    assert.equal(counts.resolve, resolves);
    const backToBase = harness.resolveNode(card, { viewport: WIDE });
    assert.notEqual(backToBase, mediaRow, 'returning to the base context re-resolves away from the reduced-motion snapshot');
    assert.deepEqual(rgbOf(backToBase), [0, 0, 255]);
    assert.equal(opacityOf(backToBase), 0.5, 'base min-width opacity is restored');
    const baseResolves = counts.resolve;
    assert.equal(harness.resolveNode(card, { viewport: { ...WIDE } }), backToBase, 'fresh equal base viewport reuses the restored snapshot');
    assert.equal(counts.resolve, baseResolves);
  } finally {
    harness.dispose();
  }
});

test('M954 pseudoStates changes re-resolve while equal enumerable states reuse; opaque source never reuses', () => {
  const { harness, counts } = makeHarness();
  try {
    const card = el('div', { className: 'card' });
    const root = doc([card]);
    harness.resolveTree(root, { viewport: WIDE });
    const baseRow = harness.resolveNode(card, { viewport: WIDE });
    assert.deepEqual(rgbOf(baseRow), [0, 0, 255]);

    let resolves = counts.resolve;
    const hoverRow = harness.resolveNode(card, { viewport: WIDE, pseudoStates: ['hover'] });
    assert.notEqual(hoverRow, baseRow);
    assert.equal(counts.resolve, resolves + 1);
    assert.deepEqual(rgbOf(hoverRow), [0, 255, 0], '.card:hover color applies');
    assert.equal(harness.resolveNode(card, { viewport: WIDE, pseudoStates: ['hover'] }), hoverRow, 'fresh equal pseudoStates array reuses');
    assert.equal(counts.resolve, resolves + 1);
    assert.equal(harness.resolveNode(card, { viewport: WIDE, pseudoStates: new Set(['hover']) }), hoverRow, 'Set form yields the same global pseudo-state key');
    assert.equal(counts.resolve, resolves + 1);

    const focusRow = harness.resolveNode(card, { viewport: WIDE, pseudoStates: ['focus'] });
    assert.notEqual(focusRow, hoverRow, 'changed pseudoStates re-resolves');
    assert.deepEqual(rgbOf(focusRow), [255, 255, 0], '.card:focus color applies');
    assert.equal(counts.resolve, resolves + 2);

    const noneRow = harness.resolveNode(card, { viewport: WIDE, pseudoStates: [] });
    assert.deepEqual(rgbOf(noneRow), [0, 0, 255], 'empty pseudoStates returns base color');
    assert.notEqual(noneRow, baseRow, 'empty explicit pseudoStates key differs from default key');

    // Opaque (function) pseudo-state source: cacheable false, always re-resolves
    // (the kernel still preserves identical row identity across its layout match).
    resolves = counts.resolve;
    const opaqueA = harness.resolveNode(card, { viewport: WIDE, pseudoStates: () => [] });
    assert.equal(counts.resolve, resolves + 1, 'opaque source re-runs resolve');
    assert.deepEqual(rgbOf(opaqueA), [0, 0, 255]);
    const opaqueB = harness.resolveNode(card, { viewport: WIDE, pseudoStates: () => [] });
    assert.equal(counts.resolve, resolves + 2, 'opaque source never reuses a snapshot');
    assert.deepEqual(rgbOf(opaqueB), [0, 0, 255]);
    const opaqueFocus = harness.resolveNode(card, { viewport: WIDE, pseudoStates: () => ['focus'] });
    assert.equal(counts.resolve, resolves + 3, 'opaque function source is honored on every call');
    assert.deepEqual(rgbOf(opaqueFocus), [255, 255, 0], 'opaque function pseudo-state source applies focus');
  } finally {
    harness.dispose();
  }
});

test('M954 pseudo-element selection and class/root changes never reuse a stale snapshot', () => {
  const { harness, counts } = makeHarness();
  try {
    const card = el('div', { className: 'card' });
    const root = doc([card]);
    harness.resolveTree(root, { viewport: WIDE });
    const beforeWide = harness.resolvePseudo(card, '::before', { viewport: WIDE });
    const afterWide = harness.resolvePseudo(card, '::after', { viewport: WIDE });
    assert.deepEqual(rgbOf(beforeWide), [0x44, 0x55, 0x66]);
    assert.deepEqual(rgbOf(afterWide), [0x77, 0x88, 0x99]);
    assert.notEqual(beforeWide, afterWide, 'distinct pseudo-elements return distinct rows');
    const resolves = counts.resolve;
    assert.equal(harness.resolvePseudo(card, '::before', { viewport: WIDE }), beforeWide);
    assert.equal(harness.resolvePseudo(card, ':before', { viewport: WIDE }), beforeWide, 'non-normalized pseudo alias reuses the same row');
    assert.equal(counts.resolve, resolves);

    // In-place class change requires resolveTree (documented contract); the
    // same viewport must then resolve the new class rules instead of reusing
    // the old snapshot via the fast path.
    card.className = 'plain';
    const plainAgain = harness.resolveTree(root, { viewport: WIDE });
    assert.deepEqual(plainAgain.nodeErrors, []);
    const plainRow = harness.resolveNode(card, { viewport: WIDE });
    assert.notEqual(plainRow, beforeWide);
    assert.deepEqual(rgbOf(plainRow), [0xab, 0xcd, 0xef], 'changed class name resolves the .plain rule');
    assert.equal(harness.resolveNode(card, { viewport: WIDE }), plainRow, 'new snapshot is reused afterward');

    // A different root with the same viewport resolves its own snapshot.
    const otherRoot = doc([el('div', { className: 'card' })]);
    const otherCard = otherRoot.childNodes[0];
    const otherRow = harness.resolveNode(otherCard, { viewport: WIDE });
    assert.ok(otherRow instanceof Uint32Array);
    assert.notEqual(otherRow, plainRow, 'different root does not reuse the previous root snapshot');
    assert.deepEqual(rgbOf(otherRow), [0, 0, 255], 'other root resolves .card rules');
  } finally {
    harness.dispose();
  }
});
