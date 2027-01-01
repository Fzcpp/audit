/**
 * M534 style-kernel resolver facade: kernel-only content path and terminal
 * facade boundary, exercised against the real committed unified core
 * `crates/audit-core/dist/audit_core.wasm` (ABI 5, links
 * `air_style_content_count/ptr/len` + the selector/cascade kernel).
 *
 * What this test proves on real kernel data:
 *   1. Content: with kernel content-info active, a JS `contentDelegate` passed
 *      in options is INERT. A spy that counts calls and returns bogus content
 *      stays at 0 for pseudo rules WITH content (`::before` string, `::after`
 *      none), for unmatched pseudos, and for a typed kernel row error
 *      (`env()`-dependent pseudo) — the kernel SCT1 rows are the only source
 *      and a row error fails closed (`null` under allowNodeErrors) instead of
 *      swallowing the typed error into the delegate.
 *   2. resolveNode: the default resolver view exposes `resolveNode` and its
 *      128-word v2 row is identical to `getStyleRecordV2(node)`; the view is
 *      the same kernel data path (`kernelFacade` identity).
 *   3. Kernel-backed getters: `getComputedBox` / `getStyleRecordV2SideTables` /
 *      `getContentInfo` / `getPseudoContent` return real values decoded from
 *      the kernel v2 words + UST1 side tables (object-fit, clip-path, filter,
 *      font-variant-numeric, font-style, tableStyles, textExtras).
 *
 * Deliberately omitted from the view/facade for lack of a kernel carrier
 * (ADR-030 terminal boundary — do NOT assert fake values, do NOT add JS
 * re-parsing shims):
 *   - `getBoxExtras`         needs the legacy BoxExtras record (animation /
 *                            transition shorthand text, declared-relevance,
 *                            background-clip keyword); no v2 word / UST1 row
 *                            carries them (`getComputedBox` is the
 *                            representable subset).
 *   - `getTableSpan`         host DOM data (colspan/rowspan attributes), not a
 *                            style-kernel output.
 *   - `getCalcLengths`       calc() is folded into v2 length words; no
 *                            decomposition channel exists in UST1.
 *   - `getMathLengthDecomps` min()/max()/clamp() are folded into v2 length
 *                            words; no branch decomposition channel exists.
 *   - `getSideTables`        retired v1 side-table shape; the genuine v2
 *                            accessor is `getStyleRecordV2SideTables()`.
 *   - `setRules`             takes decoded JS rule objects; the kernel consumes
 *                            APR1 bytes and there is no runtime APR1 encoder.
 * These six stay fail-closed stubs on the facade (`UNSUPPORTED_METHOD`) and
 * are hidden from the resolver view so `typeof resolver.x === 'function'`
 * gating reads them as unavailable.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  STYLE_KERNEL_RESOLVER_UNSUPPORTED_METHODS,
  createStyleKernelResolver,
  createStyleKernelResolverView,
  isStyleKernelResolver,
} from '../../src/air-style/kernel-resolver.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../src/air-style/kernel-common.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from './helpers.mjs';

const DIST_V5_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

const TERMINAL_UNSUPPORTED = Object.freeze([
  'getBoxExtras', 'getTableSpan', 'getCalcLengths',
  'getSideTables', 'setRules',
]);

let cachedCoreBytes = null;
function coreBytes() {
  if (cachedCoreBytes === null) cachedCoreBytes = new Uint8Array(readFileSync(DIST_V5_PATH));
  return cachedCoreBytes;
}

async function instantiateCore() {
  const { instance } = await WebAssembly.instantiate(coreBytes(), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function apr1FromRules(rules) {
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

async function makeDistV5Facade(rules, options = {}) {
  const core = await instantiateCore();
  return createStyleKernelResolver({
    core,
    precompiledRules: apr1FromRules(rules),
    ...options,
  });
}

// ---------------------------------------------------------------------------
// (a) contentDelegate is inert when kernel content-info is active
// ---------------------------------------------------------------------------

test('M534 dist: contentDelegate spy stays at 0; kernel content rows are the only source', async () => {
  const rules = [
    { selector: '.has-before::before', declarations: { content: '"KERNEL-BEFORE"' } },
    { selector: '.has-after::after', declarations: { content: 'none' } },
    { selector: '.plain', declarations: { color: '#112233' } },
  ];
  let spyCalls = 0;
  const bogusDelegate = () => {
    spyCalls += 1;
    return { kind: 'string', raw: '"BOGUS-DELEGATE"', text: 'BOGUS-DELEGATE', unsupported: [] };
  };
  const facade = await makeDistV5Facade(rules, { contentDelegate: bogusDelegate });
  assert.equal(facade.mode, 'unified-core');
  assert.equal(facade.kernelKind, 'adapter');
  assert.equal(facade.hasKernelContent, true, 'dist links air_style_content_*');
  assert.equal(facade.report().contentSource, 'kernel');
  assert.equal(facade.hasContentDelegate, true, 'contentDelegate option still accepted');

  const before = el('div', { className: 'has-before' });
  const after = el('div', { className: 'has-after' });
  const plain = el('div', { className: 'plain' });
  const root = doc([before, after, plain]);
  const out = facade.resolveTree(root, { viewport: VIEWPORT });
  assert.equal(out.nodeErrors.length, 0);

  // Rule WITH content: kernel string, never the bogus delegate text.
  const beforeContent = facade.getPseudoContent(before, '::before', { viewport: VIEWPORT });
  assert.deepEqual(beforeContent, { kind: 'string', raw: '"KERNEL-BEFORE"', text: 'KERNEL-BEFORE', unsupported: [] });
  assert.notEqual(beforeContent.text, 'BOGUS-DELEGATE');

  // Rule WITH content: `none` keyword resolves to the kernel none row.
  const afterContent = facade.getPseudoContent(after, '::after', { viewport: VIEWPORT });
  assert.deepEqual(afterContent, { kind: 'none', raw: 'none', text: '', unsupported: [] });

  // Rule WITHOUT content (no matching pseudo rule): CSS no-content -> null.
  assert.equal(facade.getPseudoContent(plain, '::before', { viewport: VIEWPORT }), null);
  assert.equal(facade.getPseudoContent(plain, '::after', { viewport: VIEWPORT }), null);
  assert.equal(facade.getContentInfo(plain, '::before', { viewport: VIEWPORT }), null);

  // The view over the same facade keeps the delegate inert too.
  const view = createStyleKernelResolverView(facade);
  assert.equal(view.name, 'style-kernel-resolver');
  assert.equal(view.mode, facade.mode);
  assert.equal(view.kernelFacade, facade);
  assert.equal(view.getPseudoContent(before, '::before', { viewport: VIEWPORT }).text, 'KERNEL-BEFORE');
  assert.equal(view.getPseudoContent(after, '::after', { viewport: VIEWPORT }).kind, 'none');
  assert.equal(view.getPseudoContent(plain, '::before', { viewport: VIEWPORT }), null);

  assert.equal(spyCalls, 0, 'contentDelegate spy was never invoked');
});

test('M534 dist: typed kernel row error fails closed without consulting contentDelegate', async () => {
  const rules = [
    { selector: '.err::before', declarations: { content: '"ERR"', 'padding-left': 'env(no-such-var)' } },
    { selector: '.ok::before', declarations: { content: '"OK"' } },
  ];
  let spyCalls = 0;
  const bogusDelegate = () => {
    spyCalls += 1;
    return { kind: 'string', raw: '"BOGUS"', text: 'BOGUS', unsupported: [] };
  };
  const facade = await makeDistV5Facade(rules, { contentDelegate: bogusDelegate });
  const errNode = el('div', { className: 'err' });
  const okNode = el('div', { className: 'ok' });
  const root = doc([errNode, okNode]);

  // Strict resolve surfaces the typed kernel error (not swallowed).
  assert.throws(
    () => facade.resolveTree(root, { viewport: VIEWPORT }),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED,
  );

  // Soft resolve keeps the snapshot; the errored pseudo row has no SCT1 row
  // and fails closed to null — the delegate is never called.
  const soft = facade.resolveTree(root, { viewport: VIEWPORT, allowNodeErrors: true });
  assert.equal(soft.nodeErrors.length, 1);
  assert.equal(soft.nodeErrors[0].kind, 'pseudo');
  assert.equal(soft.nodeErrors[0].pseudo, '::before');
  assert.equal(facade.getPseudoContent(errNode, '::before', { viewport: VIEWPORT, allowNodeErrors: true }), null);
  assert.equal(facade.getPseudoContent(errNode, '::before', { viewport: VIEWPORT }), null);
  assert.equal(facade.getContentInfo(errNode, '::before', { viewport: VIEWPORT, allowNodeErrors: true }), null);

  // The healthy sibling still reads its kernel content row.
  assert.equal(facade.getPseudoContent(okNode, '::before', { viewport: VIEWPORT }).text, 'OK');
  assert.equal(spyCalls, 0, 'typed kernel error never reached the JS contentDelegate');
});

// ---------------------------------------------------------------------------
// (b) resolveNode on real nodes returns the kernel v2 row
// ---------------------------------------------------------------------------

test('M534 dist: default view resolveNode returns the kernel v2 row consistent with getStyleRecordV2', async () => {
  const rules = [
    { selector: '.a', declarations: { color: '#112233', display: 'flex', width: '120px' } },
    { selector: '.a::before', declarations: { content: '"x"' } },
  ];
  const facade = await makeDistV5Facade(rules);
  const a = el('div', { className: 'a' });
  const root = doc([a]);
  facade.resolveTree(root, { viewport: VIEWPORT });

  const view = createStyleKernelResolverView(facade);
  assert.equal(isStyleKernelResolver(view), true);
  assert.equal(typeof view.resolveNode, 'function', 'default view exposes resolveNode');
  assert.equal('resolveNode' in createStyleKernelResolverView(facade, { omit: ['resolveNode'] }), false,
    'omit still hides resolveNode when explicitly requested');

  const row = view.resolveNode(a, { viewport: VIEWPORT });
  assert.ok(row instanceof Uint32Array, 'resolveNode returns a Uint32Array row');
  assert.equal(row.length, 128, 'resolveNode returns the 128-word v2 row');
  assert.deepEqual(Array.from(row), Array.from(view.getStyleRecordV2(a)),
    'resolveNode row equals getStyleRecordV2 for the same node');
  assert.deepEqual(Array.from(row), Array.from(facade.resolveNode(a, { viewport: VIEWPORT })),
    'view resolveNode forwards the facade row');

  // Non-element / unresolved inputs fail closed to null.
  assert.equal(view.resolveNode({ nodeType: 3, tagName: '#TEXT', childNodes: [] }, { viewport: VIEWPORT }), null);
  assert.equal(view.resolveNode(null, { viewport: VIEWPORT }), null);
});

// ---------------------------------------------------------------------------
// (c) genuine kernel-backed getters decode real v2/UST1 data
// ---------------------------------------------------------------------------

test('M534 dist: kernel-backed getters decode real v2 words and UST1 side tables', async () => {
  const rules = [
    {
      selector: '.box',
      declarations: {
        'object-fit': 'cover',
        'clip-path': 'inset(1px)',
        filter: 'blur(2px)',
        'font-style': 'italic',
        'font-variant-numeric': 'tabular-nums',
      },
    },
    {
      selector: '.table',
      declarations: {
        display: 'table',
        'table-layout': 'fixed',
        'border-collapse': 'collapse',
        'border-spacing': '4px 6px',
        'caption-side': 'bottom',
        'empty-cells': 'hide',
      },
    },
    { selector: '.a::before', declarations: { content: '"KERNEL"' } },
  ];
  const facade = await makeDistV5Facade(rules);
  const box = el('div', { className: 'box' });
  const table = el('div', { className: 'table' });
  const a = el('div', { className: 'a' });
  const plain = el('div', { className: 'plain' });
  const root = doc([box, table, a, plain]);
  facade.resolveTree(root, { viewport: VIEWPORT });

  // UST1 side tables carry the typed rows the getters decode.
  const tables = facade.getStyleRecordV2SideTables();
  assert.equal(Array.isArray(tables.textExtras), true);
  assert.equal(Array.isArray(tables.clipShapes), true);
  assert.equal(Array.isArray(tables.filters), true);
  assert.equal(Array.isArray(tables.images), true);
  assert.equal(Array.isArray(tables.tableStyles), true);
  assert.ok(tables.textExtras.length >= 1, 'textExtras row decoded from kernel UST1');
  assert.ok(tables.clipShapes.length >= 1, 'clipShapes row decoded from kernel UST1');
  assert.ok(tables.filters.length >= 1, 'filters row decoded from kernel UST1');
  assert.ok(tables.tableStyles.length >= 1, 'tableStyles row decoded from kernel UST1');

  // getComputedBox decodes the representable box-extras subset from the v2
  // words + UST1 rows.
  const boxView = facade.getComputedBox(box);
  assert.equal(boxView.relevant, true);
  assert.equal(boxView.objectFit, 'cover');
  assert.deepEqual(boxView.filter, [{ type: 'blur', value: 2 }]);
  assert.equal(boxView.fontStyle, 'italic');
  assert.deepEqual(boxView.fontVariantNumeric, ['tabular-nums']);
  assert.equal(boxView.clipPath.type, 'inset');
  assert.equal(boxView.clipPath.top.value, 1);
  assert.equal(boxView.clipPath.top.unit, 'px');
  assert.equal(facade.getComputedBox(plain).relevant, false, 'plain node has no relevant box extras');

  // getTableStyle decodes the tableStyles UST1 row.
  const tableStyle = facade.getTableStyle(table);
  assert.equal(tableStyle.tableLayout, 'fixed');
  assert.equal(tableStyle.borderCollapse, 'collapse');
  assert.equal(tableStyle.borderSpacing, '4px 6px');
  assert.equal(tableStyle.captionSide, 'bottom');
  assert.equal(tableStyle.emptyCells, 'hide');

  // getContentInfo returns the raw kernel SCT1 row; getPseudoContent the
  // pseudo row.
  assert.deepEqual(facade.getContentInfo(a, '::before', { viewport: VIEWPORT }), {
    kind: 'string', raw: '"KERNEL"', text: 'KERNEL', unsupported: [],
  });
  assert.deepEqual(facade.getPseudoContent(a, '::before', { viewport: VIEWPORT }), {
    kind: 'string', raw: '"KERNEL"', text: 'KERNEL', unsupported: [],
  });
});

// ---------------------------------------------------------------------------
// (d) terminal boundary: the six methods without a kernel carrier stay
//     fail-closed and are hidden from the view (no fake values asserted)
// ---------------------------------------------------------------------------

test('M534: methods without a kernel carrier stay fail-closed and hidden from the view', async () => {
  const facade = await makeDistV5Facade([{ selector: '.a', declarations: { color: '#112233' } }]);
  const view = createStyleKernelResolverView(facade);

  assert.deepEqual([...STYLE_KERNEL_RESOLVER_UNSUPPORTED_METHODS], [...TERMINAL_UNSUPPORTED]);
  assert.equal(typeof view.getMathLengthDecomps, 'function', 'view exposes getMathLengthDecomps');
  for (const name of TERMINAL_UNSUPPORTED) {
    // Facade keeps the fail-closed stub (never a silent no-op).
    assert.equal(typeof facade[name], 'function', `facade defines fail-closed stub ${name}`);
    assert.throws(
      () => facade[name](),
      (err) => err instanceof StyleKernelResolverError
        && err.code === STYLE_KERNEL_RESOLVER_ERROR.UNSUPPORTED_METHOD
        && err.details.method === name,
      `facade.${name} throws UNSUPPORTED_METHOD`,
    );
    // View hides it so `typeof resolver.x === 'function'` gating reads as unavailable.
    assert.equal(name in view, false, `view hides ${name}`);
    assert.equal(view[name], undefined);
  }
});
