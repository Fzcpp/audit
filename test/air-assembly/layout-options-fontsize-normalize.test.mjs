// M1375: fontSize normalization for `air-assembly/layout-options.mjs`
// (`getTextStyle`).
//
// Consumers (air-layout `readStyleSnapshot` / js-layout measureTextRun,
// air-runtime `layoutOptionsFor` -> `font.sizePx`, air-font `layoutText` /
// `measureText`) measure text from a numeric px `fontSize`. Passing a CSS
// string (`"20px"`, `"1.25rem"`) or letting a `0` fall through a `||`
// default to 16 silently mis-measures text width/height and mispositions
// badges. Verified contract:
//   - every channel the adapter reads (purpose-built `getTextStyle`
//     accessor, binary StyleRecord FONT_SIZE slot, side entry `fontSize`,
//     raw `effective` `font-size`, inherited parent and the resolver's 16px
//     initial) emits a finite numeric px `fontSize`;
//   - CSS strings convert once (`px`/`rem`/`em`/`%`/bare numeric), never
//     leak as strings into the emitted options;
//   - explicit `0` stays `0` (not overridden by the 16 default);
//   - negative/NaN/Infinity/CSS-wide keywords are omitted so the fallback
//     applies only when font-size is genuinely absent;
//   - `lineHeight` (`"24px"` / unitless `1.5`) and `letterSpacing`
//     (numeric or `em`) normalize against that same px fontSize.
//
// Pure Node, self-contained helpers (no shared fixtures, no Chrome).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import { createResolverLayoutHooks } from '../../src/air-assembly/layout-options.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const priorInlineProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  ))),
  {},
);
const inlineAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(inlineAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
});

const VP = { width: 800, height: 600 };
const ELEMENT = { nodeType: 1, tagName: 'DIV' };

function recordWithValues({ fontSize, lineHeight, letterSpacing } = {}) {
  const declarations = {};
  if (fontSize !== undefined) declarations['font-size'] = `${fontSize}px`;
  if (lineHeight !== undefined) declarations['line-height'] = `${lineHeight}px`;
  if (letterSpacing !== undefined) declarations['letter-spacing'] = `${letterSpacing}px`;
  const resolver = createKernelTestHarness([{ selector: 'div', declarations }]);
  try {
    const node = { nodeType: 1, tagName: 'DIV', className: '', childNodes: [], attributes: {}, style: {} };
    resolver.resolveTree(node, { viewport: VP });
    return resolver.getStyleRecordV2(node);
  } finally {
    resolver.dispose();
  }
}

function accessorHooks(value, extra = {}) {
  return createResolverLayoutHooks({ getTextStyle: () => value, ...extra }, { viewport: VP });
}

function entryHooks(entry, extra = {}) {
  return createResolverLayoutHooks({ _lookupSideEntry: () => entry, ...extra }, { viewport: VP });
}

function mockResolver(html, rules) {
  const doc = buildDocumentFromHtml(html);
  const resolver = createKernelTestHarness(rules);
  resolver.resolveTree(doc.documentElement, { viewport: VP });
  const view = createStyleKernelResolverView(resolver.kernel, { omit: ['resolveNode'] });
  const hooks = createResolverLayoutHooks(view, { viewport: VP });
  return { doc, hooks, resolver };
}

function decls(selector, pairs, order = 0) {
  return {
    selector,
    declarations: pairs.map(([prop, value]) => ({ prop, value })),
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
  for (const child of Array.from(node.childNodes || [])) {
    const found = findByClass(child, cls);
    if (found) return found;
  }
  return null;
}

// ---------------------------------------------------------------------------
// CSS strings normalize to numeric px and never leak as strings
// ---------------------------------------------------------------------------

test('M1375 accessor fontSize "20px" emits numeric 20 (not the string) and scales lineHeight/letterSpacing', () => {
  const style = accessorHooks({ fontSize: '20px', lineHeight: '24px', letterSpacing: '0.1em' })
    .getTextStyle(ELEMENT, VP);
  assert.equal(typeof style.fontSize, 'number', 'emitted fontSize must be a number');
  assert.equal(style.fontSize, 20);
  assert.notEqual(style.fontSize, '20px');
  assert.ok(Number.isFinite(style.fontSize));
  assert.equal(style.lineHeightPx, 24, '"24px" line-height stays 24px');
  assert.equal(style.lineHeight, 24, 'lineHeight is px (air-font lineHeightPxFromStyle never re-multiplies)');
  assert.ok(Math.abs(style.letterSpacing - 2) < 1e-9, '0.1em * 20px = 2px');
  assert.equal(JSON.parse(JSON.stringify(style)).fontSize, 20, 'serialized options carry numeric 20');
});

test('M1375 accessor fontSize accepts numeric, rem (with/without root) and em (inherited parent base)', () => {
  const numeric = accessorHooks({ fontSize: 20 }).getTextStyle(ELEMENT, VP);
  assert.equal(numeric.fontSize, 20, 'numeric px passes through unchanged');

  const remWithRoot = accessorHooks({ fontSize: '1.25rem' }, { getRootFontSize: () => 20 })
    .getTextStyle(ELEMENT, VP);
  assert.equal(remWithRoot.fontSize, 25, '1.25rem * root 20px = 25px');

  const remDefaultRoot = accessorHooks({ fontSize: '1.25rem' }).getTextStyle(ELEMENT, VP);
  assert.equal(remDefaultRoot.fontSize, 20, '1.25rem falls back to the 16px root only when root size is absent');

  const parentNode = { nodeType: 1, tagName: 'DIV' };
  const childNode = { nodeType: 1, tagName: 'SPAN', parentNode };
  const entries = new Map([
    [parentNode, { fontSize: 20, effective: new Map() }],
    [childNode, { fontSize: '1.5em', effective: new Map() }],
  ]);
  const hooks = createResolverLayoutHooks({ _lookupSideEntry: (n) => entries.get(n) || null }, { viewport: VP });
  assert.equal(hooks.getTextStyle(childNode, VP).fontSize, 30, '1.5em against parent 20px = 30px');
});

test('M1375 side-entry and raw effective string font-size normalize to px and feed dependent lengths', () => {
  const entry = entryHooks({
    fontSize: '20px',
    effective: new Map([['letter-spacing', '0.14em'], ['line-height', '1.5']]),
  }).getTextStyle(ELEMENT, VP);
  assert.equal(entry.fontSize, 20);
  assert.equal(typeof entry.fontSize, 'number');
  assert.ok(Math.abs(entry.letterSpacing - 2.8) < 1e-9, '0.14em * 20px = 2.8px using normalized entry fontSize');
  assert.equal(entry.lineHeightPx, 30, 'unitless 1.5 * 20px = 30px');
  assert.equal(entry.lineHeight, 30);

  const effectiveOnly = entryHooks({
    effective: new Map([['font-size', '20px'], ['letter-spacing', '0.1em']]),
  }).getTextStyle(ELEMENT, VP);
  assert.equal(effectiveOnly.fontSize, 20, 'raw effective `font-size: 20px` emits numeric 20');
  assert.ok(Math.abs(effectiveOnly.letterSpacing - 2) < 1e-9);

  const remEntry = entryHooks({ fontSize: '2rem', effective: new Map() }, { getRootFontSize: () => 18 })
    .getTextStyle(ELEMENT, VP);
  assert.equal(remEntry.fontSize, 36, '2rem * root 18px = 36px');
});

test('M1375 binary StyleRecord slot fontSize stays a numeric px value across shapes', () => {
  const hooks = createResolverLayoutHooks({
    resolveNode: () => recordWithValues({ fontSize: 20, lineHeight: 30, letterSpacing: 2 }),
  }, { viewport: VP });
  const style = hooks.getTextStyle(ELEMENT, VP);
  assert.equal(typeof style.fontSize, 'number');
  assert.equal(style.fontSize, 20);
  assert.equal(style.lineHeightPx, 30);
  assert.equal(style.letterSpacing, 2);
});

// ---------------------------------------------------------------------------
// Explicit 0 stays 0 (never ||-defaulted to 16)
// ---------------------------------------------------------------------------

test('M1375 fontSize 0 survives from accessor, entry, raw effective and binary slot (never defaulted to 16)', () => {
  const accessorZero = accessorHooks({ fontSize: 0, lineHeight: 1.5, letterSpacing: '0.1em' })
    .getTextStyle(ELEMENT, VP);
  assert.equal(accessorZero.fontSize, 0, 'numeric 0 stays 0');
  assert.equal(accessorZero.lineHeightPx, 0, 'unitless line-height at font-size 0 is 0px, not 16*1.5');
  assert.equal(accessorZero.letterSpacing, 0, '0.1em at font-size 0 is 0px');

  const accessorZeroPx = accessorHooks({ fontSize: '0px' }).getTextStyle(ELEMENT, VP);
  assert.equal(accessorZeroPx.fontSize, 0, '"0px" stays 0');

  const entryZero = entryHooks({ fontSize: 0, effective: new Map() }).getTextStyle(ELEMENT, VP);
  assert.equal(entryZero.fontSize, 0, 'entry fontSize 0 stays 0');

  const effectiveZero = entryHooks({ effective: new Map([['font-size', '0px']]) }).getTextStyle(ELEMENT, VP);
  assert.equal(effectiveZero.fontSize, 0, 'raw effective font-size 0px stays 0');

  const slotHooks = createResolverLayoutHooks({
    resolveNode: () => recordWithValues({ fontSize: 0 }),
  }, { viewport: VP });
  assert.equal(slotHooks.getTextStyle(ELEMENT, VP).fontSize, 0, 'binary slot 0 stays 0');

  const childZero = mockResolver(
    '<div class="p"><span class="z">x</span></div>',
    [
      decls('.p', [['font-size', '24px']], 0),
      decls('.z', [['font-size', '0px']], 1),
    ],
  );
  const zStyle = childZero.hooks.getTextStyle(
    findByClass(childZero.doc.documentElement, 'z'),
    VP,
  );
  assert.equal(zStyle.fontSize, 0, 'real resolver `font-size: 0px` child is 0, not inherited 24 or default 16');
});

// ---------------------------------------------------------------------------
// Precedence and genuine-absence fallbacks
// ---------------------------------------------------------------------------

test('M1375 accessor fontSize wins over the record slot; missing accessor fontSize uses the slot', () => {
  const record = recordWithValues({ fontSize: 24, lineHeight: 36, letterSpacing: 7 });
  const hooks = createResolverLayoutHooks({
    resolveNode: () => record,
    getTextStyle: () => ({ fontSize: '20px', letterSpacing: '0.1em' }),
  }, { viewport: VP });
  const style = hooks.getTextStyle(ELEMENT, VP);
  assert.equal(style.fontSize, 20, 'accessor fontSize 20px wins over record slot 24');
  assert.ok(Math.abs(style.letterSpacing - 2) < 1e-9, 'em base uses accessor 20px, not record 24px');

  const slotOnly = createResolverLayoutHooks({
    resolveNode: () => record,
    getTextStyle: () => ({ letterSpacing: '0.1em' }),
  }, { viewport: VP });
  const slotStyle = slotOnly.getTextStyle(ELEMENT, VP);
  assert.equal(slotStyle.fontSize, 24, 'no accessor fontSize -> record slot 24 emitted');
  assert.ok(Math.abs(slotStyle.letterSpacing - 2.4) < 1e-9, '0.1em * 24px');
});

test('M1375 missing fontSize inherits parent / resolves to 16px default only when genuinely absent', () => {
  const { doc, hooks } = mockResolver(
    '<div class="p"><span class="c">x</span></div>',
    [decls('.p', [['font-size', '24px']], 0)],
  );
  const rootStyle = hooks.getTextStyle(doc.documentElement, VP);
  assert.equal(rootStyle.fontSize, 16, 'unstyled root resolves to the 16px initial computed slot');
  const parentStyle = hooks.getTextStyle(findByClass(doc.documentElement, 'p'), VP);
  const childStyle = hooks.getTextStyle(findByClass(doc.documentElement, 'c'), VP);
  assert.equal(parentStyle.fontSize, 24);
  assert.equal(childStyle.fontSize, 24, 'child with no own font-size inherits parent computed 24px');

  const parentNode = { nodeType: 1, tagName: 'DIV' };
  const childNode = { nodeType: 1, tagName: 'SPAN', parentNode };
  const entries = new Map([
    [parentNode, { fontSize: '24px', effective: new Map() }],
    [childNode, { fontSize: undefined, effective: new Map() }],
  ]);
  const childHooks = createResolverLayoutHooks({ _lookupSideEntry: (n) => entries.get(n) || null }, { viewport: VP });
  assert.equal(childHooks.getTextStyle(childNode, VP).fontSize, 24, 'missing child fontSize falls back to inherited parent');

  const trulyAbsent = entryHooks({ effective: new Map() }).getTextStyle(ELEMENT, VP);
  assert.equal(trulyAbsent, undefined, 'genuinely absent font-size omits the field (consumer defaults to 16), never 0/NaN/string');
});

test('M1375 invalid fontSize values are omitted (no NaN, negative, CSS-wide keyword or string leak)', () => {
  for (const bad of [NaN, Infinity, -5, '-2px', 'inherit', 'initial', 'unset', 'var(--fs)', 'calc(1rem)', 'bogus', '']) {
    const style = accessorHooks({ fontSize: bad }).getTextStyle(ELEMENT, VP);
    assert.equal(style, undefined, `${String(bad)} must not emit a fontSize (or NaN)`);
  }
  const symbolStyle = accessorHooks({ fontSize: Symbol('bad') }).getTextStyle(ELEMENT, VP);
  assert.equal(symbolStyle, undefined, 'Symbol fontSize is rejected');

  const record = recordWithValues({ fontSize: 16 });
  record[STYLE_V2_WORD.FONT_SIZE_VALUE] = 0x7fc00000;
  const nanStyle = createResolverLayoutHooks({ resolveNode: () => record }, { viewport: VP })
    .getTextStyle(ELEMENT, VP);
  assert.equal('fontSize' in nanStyle, false, 'NaN binary slot is omitted');

  const fallback = createResolverLayoutHooks({
    resolveNode: () => recordWithValues({ fontSize: 24 }),
    getTextStyle: () => ({ fontSize: 'inherit' }),
  }, { viewport: VP }).getTextStyle(ELEMENT, VP);
  assert.equal(fallback.fontSize, 24, 'invalid accessor fontSize falls back to the valid record slot');
});
