// M537: real-DOM badge shrink-to-fit probe. A bare text child of an
// absolutely positioned shrink-to-fit box must inherit the parent's computed
// text style and participate as in-flow inline content: the anonymous text
// row must never inherit the parent's `position: absolute` flag (which made
// the kernel treat the run as out-of-flow and collapse the badge to its
// padding/border chrome).
import './wasm-default.mjs';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const VP = { width: 800, height: 600 };

const priorInlineProvider = getInlineCoreAdapterProvider();
const priorValueCoreProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(
    fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
  ))),
  {},
);
const inlineAdapter = createInlineCoreAdapter({
  exports: coreInstance.exports,
  memory: coreInstance.exports.memory,
});
const valueCoreAdapter = createValueCoreAdapter({
  exports: coreInstance.exports,
  memory: coreInstance.exports.memory,
});

before(() => {
  setInlineCoreAdapterProvider(inlineAdapter);
  setValueCoreAdapterProvider(valueCoreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});

const CSS = [
  { selector: '*', declarations: { 'box-sizing': 'border-box' }, media: null, order: 0 },
  {
    selector: '.level-card',
    declarations: {
      position: 'relative',
      width: '170px',
      padding: '14px 8px 12px',
      border: '1px solid #333',
    },
    media: null,
    order: 1,
  },
  {
    selector: '.level-card .badge',
    declarations: {
      position: 'absolute',
      top: '-8px',
      right: '6px',
      padding: '2px 7px',
      'font-size': '10px',
      background: '#9e5',
    },
    media: null,
    order: 2,
  },
  { selector: '.level-name', declarations: { 'font-size': '14px' }, media: null, order: 3 },
];

const BADGE_HTML = '<body><div class="level-card"><span class="badge">热身</span><div class="level-name">第一关</div></div></body>';

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const child of node.childNodes || []) findAll(child, pred, out);
  return out;
}

function classOf(node) {
  try {
    return node.getAttribute?.('class') || '';
  } catch (_classError) {
    return '';
  }
}

function layoutHtml(html, rules = CSS, measureTextRun) {
  const doc = buildDocumentFromHtml(html);
  const harness = createKernelTestHarness(rules);
  harness.resolveTree(doc.documentElement, { viewport: VP });
  const view = createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] });
  const hooks = createResolverLayoutHooks(view, { viewport: VP });
  const ctx = buildLayoutCallContext({ viewport: VP }, hooks, {}, VP);
  if (measureTextRun) ctx.measureTextRun = measureTextRun;
  const engine = createRustLayout();
  try {
    return {
      doc,
      view,
      result: engine.layoutTree(doc.documentElement, ctx),
    };
  } finally {
    engine.dispose();
    harness.dispose();
  }
}

const charWidth = (input) => ({ width: Array.from(String(input.text)).length * 10, height: 12 });

test('M537: absolute shrink-to-fit badge sizes to its bare text child and places the text inside the content box', () => {
  const { doc, result } = layoutHtml(BADGE_HTML, CSS, charWidth);
  const badge = findAll(doc.documentElement, (n) => classOf(n) === 'badge')[0];
  const textNode = findAll(badge, (n) => n.nodeType === 3)[0];
  assert.ok(badge, 'badge element exists');
  assert.ok(textNode, 'badge text node exists');

  const badgeBox = result.nodes.get(badge);
  const textBox = result.nodes.get(textNode);
  assert.ok(badgeBox, 'badge box exists');
  assert.ok(textBox, 'text box exists');

  assert.ok(badgeBox.w >= 28, `badge width should size to content (got ${badgeBox.w})`);
  assert.ok(badgeBox.h >= 14, `badge height should size to content (got ${badgeBox.h})`);
  assert.ok(badgeBox.w <= 40, `badge width stays shrink-to-fit (got ${badgeBox.w})`);

  const contentX = badgeBox.contentX !== undefined ? badgeBox.contentX : badgeBox.x + 7;
  const contentY = badgeBox.contentY !== undefined ? badgeBox.contentY : badgeBox.y + 2;
  assert.ok(
    textBox.x >= contentX - 0.5,
    `text starts inside badge content box (text.x=${textBox.x}, content.x=${contentX})`,
  );
  assert.ok(
    textBox.y >= contentY - 0.5,
    `text starts inside badge content box (text.y=${textBox.y}, content.y=${contentY})`,
  );
  assert.ok(
    textBox.x + textBox.w <= contentX + (badgeBox.contentW ?? 0) + 0.5,
    `text ends within badge content box (text right=${textBox.x + textBox.w}, content right=${contentX + (badgeBox.contentW ?? 0)})`,
  );
  assert.ok(
    textBox.y + textBox.h <= contentY + (badgeBox.contentH ?? 0) + 0.5,
    `text bottom within badge content box (text bottom=${textBox.y + textBox.h}, content bottom=${contentY + (badgeBox.contentH ?? 0)})`,
  );
});

test('M537: inline and inline-block elements with bare text size to their content', () => {
  const html = '<body><div class="row"><span class="pill">标签</span><span class="chip">AB</span></div></body>';
  const rules = [
    { selector: '*', declarations: { 'box-sizing': 'border-box' }, media: null, order: 0 },
    { selector: '.row', declarations: { width: '300px', 'font-size': '16px' }, media: null, order: 1 },
    {
      selector: '.pill',
      declarations: { display: 'inline-block', padding: '2px 6px', 'font-size': '12px' },
      media: null,
      order: 2,
    },
    {
      selector: '.chip',
      declarations: { display: 'inline', padding: '1px 4px', 'font-size': '12px' },
      media: null,
      order: 3,
    },
  ];
  const { doc, result } = layoutHtml(html, rules, charWidth);
  const pill = findAll(doc.documentElement, (n) => classOf(n) === 'pill')[0];
  const chip = findAll(doc.documentElement, (n) => classOf(n) === 'chip')[0];
  const pillText = findAll(pill, (n) => n.nodeType === 3)[0];
  const chipText = findAll(chip, (n) => n.nodeType === 3)[0];

  const pillBox = result.nodes.get(pill);
  const pillTextBox = result.nodes.get(pillText);
  const chipBox = result.nodes.get(chip);
  const chipTextBox = result.nodes.get(chipText);
  assert.ok(pillBox && pillTextBox, 'inline-block pill and its text have boxes');
  assert.ok(chipBox && chipTextBox, 'inline chip and its text have boxes');

  assert.ok(pillBox.w >= 24, `inline-block width tracks text (got ${pillBox.w})`);
  assert.ok(pillBox.w <= 50, `inline-block width stays shrink-to-fit (got ${pillBox.w})`);
  assert.ok(pillTextBox.x >= pillBox.x + 6 - 0.5, `pill text inside padding (got ${pillTextBox.x} vs ${pillBox.x + 6})`);
  assert.ok(chipTextBox.w >= 20, `inline text run keeps measured width (got ${chipTextBox.w})`);
  assert.ok(chipBox.w >= 20, `inline box width covers its text run (got ${chipBox.w})`);
});
