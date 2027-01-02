// M422 LOGRID: a track-less `display: grid` container emits no UST1 gridTracks
// side row, so `resolver.getGridStyle` returns null (pinned kernel contract).
// The layout-options getGridStyle hook layer must fall back to the StyleRecord
// v2 row alignment words (JUSTIFY_ITEMS / ALIGN_ITEMS) so grid item centering
// survives, while missing/invalid rows and resolver errors still fail closed
// to null.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import './helpers.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import { StyleKernelResolverError, STYLE_KERNEL_RESOLVER_ERROR } from '../../src/air-style/kernel-common.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { STYLE_V2_WORD, STYLE_V2_ENUM } from '../../src/air-contracts/style-record-v2.mjs';
import { SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const CORE_V5_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const PRIOR_VALUE_CORE_PROVIDER = getValueCoreAdapterProvider();
const INLINE_CORE_ADAPTER = createInlineCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const PRIOR_INLINE_CORE_PROVIDER = getInlineCoreAdapterProvider();

before(() => {
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
  setInlineCoreAdapterProvider(INLINE_CORE_ADAPTER);
});

after(() => {
  setValueCoreAdapterProvider(PRIOR_VALUE_CORE_PROVIDER ?? null);
  setInlineCoreAdapterProvider(PRIOR_INLINE_CORE_PROVIDER ?? null);
});

const VP1000 = { width: 1000, height: 900, dpr: 1 };

function decls(list, order = 0) {
  return {
    selector: list.selector,
    declarations: list.declarations.map(([prop, value]) => ({ prop, value })),
    media: null,
    order,
  };
}

function findByClass(node, cls) {
  if (!node || typeof node !== 'object') return null;
  try {
    if ((node.getAttribute?.('class') || '').split(/\s+/).includes(cls)) return node;
  } catch (_classError) {
    // Fall through to children.
  }
  for (const child of node.childNodes || []) {
    const found = findByClass(child, cls);
    if (found) return found;
  }
  return null;
}

function findAllByClass(node, cls, out = []) {
  if (!node || typeof node !== 'object') return out;
  try {
    if ((node.getAttribute?.('class') || '').split(/\s+/).includes(cls)) out.push(node);
  } catch (_classError) {
    // Fall through to children.
  }
  for (const child of node.childNodes || []) findAllByClass(child, cls, out);
  return out;
}

function measure(input) {
  return { width: Array.from(input.text).length * 10, height: 20 };
}

function tracklessGridHarness() {
  const html = '<div class="screen"><div class="start-inner"><div class="cards">'
    + '<button class="card">A</button><button class="card">B</button>'
    + '<button class="card">C</button><button class="card">D</button>'
    + '</div></div></div>';
  const doc = buildDocumentFromHtml(html);
  const harness = createKernelTestHarness([
    decls({ selector: '*', declarations: [['box-sizing', 'border-box']] }),
    decls({
      selector: '.screen',
      declarations: [
        ['width', '100%'], ['padding', '20px'], ['display', 'grid'],
        ['justify-items', 'center'], ['align-items', 'center'],
      ],
    }),
    decls({ selector: '.start-inner', declarations: [['width', '880px']] }),
    decls({
      selector: '.cards',
      declarations: [['display', 'grid'], ['grid-template-columns', 'repeat(4, 1fr)'], ['gap', '10px']],
    }),
    decls({ selector: '.card', declarations: [['height', '40px'], ['font-size', '16px']] }),
  ]);
  harness.resolveTree(doc.documentElement, { viewport: VP1000 });
  return {
    doc,
    harness,
    screen: findByClass(doc.documentElement, 'screen'),
    startInner: findByClass(doc.documentElement, 'start-inner'),
    cardsGrid: findByClass(doc.documentElement, 'cards'),
    cards: findAllByClass(doc.documentElement, 'card'),
  };
}

test('track-less grid container: v2 alignment words drive the layout hook when the gridTracks row is absent', () => {
  const { harness, screen } = tracklessGridHarness();
  try {
    const view = createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] });
    const row = harness.getStyleRecordV2(screen);
    assert.equal(row[STYLE_V2_WORD.DISPLAY] >>> 0, STYLE_V2_ENUM.display.grid, 'screen display word is grid');
    assert.equal(row[STYLE_V2_WORD.JUSTIFY_ITEMS] >>> 0, STYLE_V2_ENUM.alignment.center, 'justify-items word is center');
    assert.equal(row[STYLE_V2_WORD.ALIGN_ITEMS] >>> 0, STYLE_V2_ENUM.alignment.center, 'align-items word is center');
    assert.equal(view.getGridStyle(screen), null, 'kernel getGridStyle stays null without a template track list');
    assert.equal(row[SIDE_TABLE_REF_WORD.gridTracks] >>> 0, 0, 'no gridTracks side row is emitted for the track-less container');

    const hooks = createResolverLayoutHooks(view, { viewport: VP1000 });
    const grid = hooks.getGridStyle(screen, VP1000);
    assert.ok(grid !== null, 'layout hook falls back to the v2 alignment words');
    assert.equal(grid.gridTemplateColumns, '', 'no explicit template columns');
    assert.equal(grid.gridTemplateRows, '', 'no explicit template rows');
    assert.equal(grid.justifyItems, 'center', 'justify-items keyword from the v2 row');
    assert.equal(grid.alignItems, 'center', 'align-items keyword from the v2 row');
  } finally {
    harness.dispose();
  }
});

test('track-less grid container: 880px item is centered in the 960px content box (x=60)', () => {
  const { doc, harness, screen, startInner, cards } = tracklessGridHarness();
  try {
    const view = createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] });
    const hooks = createResolverLayoutHooks(view, { viewport: VP1000 });
    const engine = createLayoutEngine({ measureTextRun: measure });
    try {
      const ctx = buildLayoutCallContext({
        viewport: VP1000,
        getStyleRecordV2: (node) => harness.getStyleRecordV2(node),
        getStyleRecordV2SideTables: () => harness.getStyleRecordV2SideTables(),
      }, hooks, {}, VP1000);
      const res = engine.layoutTree(doc.documentElement, ctx);
      const sb = res.nodes.get(screen);
      const ib = res.nodes.get(startInner);
      assert.equal(sb.w, 1000, 'screen border width');
      assert.equal(sb.contentW, 960, 'screen content width');
      assert.equal(ib.w, 880, 'item keeps its 880px width');
      assert.equal(ib.x, 60, '880px item is centered in the 960px content box');
      const boxes = cards.map((card) => res.nodes.get(card));
      const colW = (880 - 30) / 4;
      for (let i = 0; i < 4; i += 1) {
        assert.ok(Math.abs(boxes[i].w - colW) <= 1e-9, `card ${i} width`);
        assert.ok(Math.abs(boxes[i].x - (60 + i * (colW + 10))) <= 1e-9, `card ${i} x`);
      }
    } finally {
      engine.dispose();
    }
  } finally {
    harness.dispose();
  }
});

test('non-grid nodes and missing v2 rows keep the null getGridStyle contract', () => {
  const { harness, startInner } = tracklessGridHarness();
  try {
    const view = createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] });
    const hooks = createResolverLayoutHooks(view, { viewport: VP1000 });
    // The plain child is not a grid container: no alignment fallback applies.
    assert.equal(hooks.getGridStyle(startInner, VP1000), null, 'non-grid node yields null');
    // Resolver without any v2 row accessor: null.
    const noRowHooks = createResolverLayoutHooks({ getGridStyle: () => null }, { viewport: VP1000 });
    assert.equal(noRowHooks.getGridStyle(startInner, VP1000), null, 'missing v2 row yields null');
    // Invalid/short row: null.
    const shortRowHooks = createResolverLayoutHooks({
      getGridStyle: () => null,
      getStyleRecordV2: () => new Uint32Array(8),
    }, { viewport: VP1000 });
    assert.equal(shortRowHooks.getGridStyle(startInner, VP1000), null, 'invalid v2 row yields null');
  } finally {
    harness.dispose();
  }
});

test('resolver errors still propagate instead of collapsing into an alignment fallback', () => {
  const { harness, screen } = tracklessGridHarness();
  try {
    const view = createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] });
    const faulty = {
      ...view,
      getGridStyle() {
        throw new StyleKernelResolverError(
          'injected grid failure',
          STYLE_KERNEL_RESOLVER_ERROR.KERNEL_ABI_UNSUPPORTED,
          { operation: 'getGridStyle' },
        );
      },
    };
    const hooks = createResolverLayoutHooks(faulty, { viewport: VP1000 });
    assert.throws(
      () => hooks.getGridStyle(screen, VP1000),
      (err) => err instanceof StyleKernelResolverError
        && err.code === STYLE_KERNEL_RESOLVER_ERROR.KERNEL_ABI_UNSUPPORTED,
      'typed kernel failure propagates from getGridStyle',
    );
  } finally {
    harness.dispose();
  }
});
