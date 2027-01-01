/**
 * M697 gap fixes (follow-ups from the M689 report):
 * - C1 per-property longhand grammar registry (Rust `inline_grammar.rs`,
 *   `LONGHAND_GRAMMAR_PROPERTIES`) wired into setProperty/inline writes,
 *   cssText, style attributes and shorthand expansion through the inline
 *   core adapter; CSS-wide keywords and var()/env()/calc()/clamp()/min()/
 *   max()/attr()/fit-content() pass-through stay accepted; unknown/custom/
 *   complex deferred properties stay permissive.
 * - External form="id" association now reaches formElementsOf, so
 *   form.elements/form.length/checkValidity/reportValidity/reset/requestSubmit
 *   include controls outside the form subtree (and exclude form="other").
 * - options / selectedOptions are stable-identity live collections that reflect
 *   DOM and selectedness mutations on references acquired earlier.
 * Round-2 (rev2-m697-r1 P2-1): valid-value false rejections fixed — auto for
 * alignSelf/justifySelf/placeSelf (initial values), adjacent transform
 * functions without whitespace, flex-basis content keywords, CSS system
 * colors, 3-token `display` list-item values, and shorthand wholesale
 * dynamic pass-through aligned with longhands; regression tests cover the
 * initial value of every registered property.
 * Note: M673 assertions that encoded the two deferred behaviors (fresh option
 * snapshot identity, permissive '/' token in margin shorthand) were updated in
 * m673-gap-fixes.test.mjs to the M697 contract.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { parseStyleTextToEntries } from '../../src/air-vnode/style.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

test('longhand grammar: M689 C1 probes rejected; prior entries survive invalid writes', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.style.marginTop = '10px';
  el.style.marginTop = 'banana';
  assert.equal(el.style.marginTop, '10px');
  el.style.marginTop = '10px 20px';
  assert.equal(el.style.marginTop, '10px');
  el.style.setProperty('margin-top', '12px');
  assert.equal(el.style.marginTop, '12px');
  el.style.setProperty('margin-top', 'banana');
  assert.equal(el.style.marginTop, '12px');
  // width: negative and unitless non-zero rejected; zero/percent/keywords accepted.
  el.style.width = '-5px';
  assert.equal(el.style.width, '');
  el.style.width = '10';
  assert.equal(el.style.width, '');
  el.style.width = '0';
  assert.equal(el.style.width, '0');
  el.style.width = '50%';
  assert.equal(el.style.width, '50%');
  el.style.width = 'auto';
  assert.equal(el.style.width, 'auto');
  el.style.width = 'min-content';
  assert.equal(el.style.width, 'min-content');
  // margin accepts negative lengths; padding rejects negatives and auto.
  el.style.marginLeft = '-5px';
  assert.equal(el.style.marginLeft, '-5px');
  el.style.paddingTop = '-1px';
  assert.equal(el.style.paddingTop, '');
  el.style.paddingTop = 'auto';
  assert.equal(el.style.paddingTop, '');
  el.style.paddingTop = '5px';
  assert.equal(el.style.paddingTop, '5px');
  // keyword property rejects unknown keyword, accepts common case/whitespace.
  el.style.display = 'banana';
  assert.equal(el.style.display, '');
  el.style.display = 'NONE';
  assert.equal(el.style.display, 'NONE');
  el.style.display = ' block ';
  assert.equal(el.style.display, ' block ');
  el.style.display = 'inline-flex';
  assert.equal(el.style.display, 'inline-flex');
  el.style.display = 'none inline';
  assert.equal(el.style.display, 'inline-flex');
});

test('longhand grammar: color, numeric and keyword families', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.style.color = 'red';
  assert.equal(el.style.color, 'red');
  el.style.color = '#0af';
  assert.equal(el.style.color, '#0af');
  el.style.color = '#00aaff';
  assert.equal(el.style.color, '#00aaff');
  el.style.color = 'rgb(1, 2, 3)';
  assert.equal(el.style.color, 'rgb(1, 2, 3)');
  el.style.color = 'currentColor';
  assert.equal(el.style.color, 'currentColor');
  el.style.color = 'oklch(0.7 0.1 200)';
  assert.equal(el.style.color, 'oklch(0.7 0.1 200)');
  el.style.color = 'transparent';
  assert.equal(el.style.color, 'transparent');
  el.style.color = 'banana';
  assert.equal(el.style.color, 'transparent');
  el.style.color = 'rgb(1, 2, 3) red';
  assert.equal(el.style.color, 'transparent');
  el.style.backgroundColor = '#112233';
  assert.equal(el.style.backgroundColor, '#112233');
  el.style.backgroundColor = 'not-a-color';
  assert.equal(el.style.backgroundColor, '#112233');
  // numeric families
  el.style.zIndex = '1.5';
  assert.equal(el.style.zIndex, '');
  el.style.zIndex = '-1';
  assert.equal(el.style.zIndex, '-1');
  el.style.zIndex = 'auto';
  assert.equal(el.style.zIndex, 'auto');
  el.style.opacity = 'abc';
  assert.equal(el.style.opacity, '');
  el.style.opacity = '0.5';
  assert.equal(el.style.opacity, '0.5');
  el.style.opacity = '50%';
  assert.equal(el.style.opacity, '50%');
  el.style.flexGrow = '-1';
  assert.equal(el.style.flexGrow, '');
  el.style.flexGrow = '3';
  assert.equal(el.style.flexGrow, '3');
  el.style.flexGrow = '1.5';
  assert.equal(el.style.flexGrow, '1.5');
  el.style.order = '1.5';
  assert.equal(el.style.order, '');
  el.style.order = '-2';
  assert.equal(el.style.order, '-2');
  el.style.flexBasis = 'banana';
  assert.equal(el.style.flexBasis, '');
  el.style.flexBasis = 'content';
  assert.equal(el.style.flexBasis, 'content');
  // typography
  el.style.fontWeight = 'bold';
  assert.equal(el.style.fontWeight, 'bold');
  el.style.fontWeight = '700';
  assert.equal(el.style.fontWeight, '700');
  el.style.fontWeight = '0';
  assert.equal(el.style.fontWeight, '700');
  el.style.fontWeight = 'heavy';
  assert.equal(el.style.fontWeight, '700');
  el.style.fontSize = '-1px';
  assert.equal(el.style.fontSize, '');
  el.style.fontSize = '12px';
  assert.equal(el.style.fontSize, '12px');
  el.style.fontSize = 'larger';
  assert.equal(el.style.fontSize, 'larger');
  el.style.lineHeight = 'normal';
  assert.equal(el.style.lineHeight, 'normal');
  el.style.lineHeight = '1.5';
  assert.equal(el.style.lineHeight, '1.5');
  el.style.lineHeight = '150%';
  assert.equal(el.style.lineHeight, '150%');
  el.style.lineHeight = '-2';
  assert.equal(el.style.lineHeight, '150%');
  el.style.verticalAlign = 'bottom';
  assert.equal(el.style.verticalAlign, 'bottom');
  el.style.verticalAlign = '10px';
  assert.equal(el.style.verticalAlign, '10px');
  el.style.verticalAlign = '-2px';
  assert.equal(el.style.verticalAlign, '-2px');
  el.style.verticalAlign = 'banana';
  assert.equal(el.style.verticalAlign, '-2px');
  // border widths/styles
  el.style.borderTopWidth = 'thin';
  assert.equal(el.style.borderTopWidth, 'thin');
  el.style.borderTopWidth = '5px';
  assert.equal(el.style.borderTopWidth, '5px');
  el.style.borderTopWidth = '-1px';
  assert.equal(el.style.borderTopWidth, '5px');
  el.style.borderTopWidth = '10%';
  assert.equal(el.style.borderTopWidth, '5px');
  el.style.borderTopStyle = 'solid';
  assert.equal(el.style.borderTopStyle, 'solid');
  el.style.borderTopStyle = 'nope';
  assert.equal(el.style.borderTopStyle, 'solid');
  // transforms
  el.style.transform = 'translate(10px, 20px) rotate(90deg)';
  assert.equal(el.style.transform, 'translate(10px, 20px) rotate(90deg)');
  el.style.transform = 'none';
  assert.equal(el.style.transform, 'none');
  el.style.transform = 'banana';
  assert.equal(el.style.transform, 'none');
  el.style.transform = 'rotate(90deg';
  assert.equal(el.style.transform, 'none');
  // float alias, pointer-events, visibility
  el.style.cssFloat = 'left';
  assert.equal(el.style.float, 'left');
  el.style.float = 'banana';
  assert.equal(el.style.float, 'left');
  el.style.pointerEvents = 'none';
  assert.equal(el.style.pointerEvents, 'none');
  el.style.pointerEvents = 'banana';
  assert.equal(el.style.pointerEvents, 'none');
  el.style.visibility = 'hidden';
  assert.equal(el.style.visibility, 'hidden');
  el.style.visibility = 'NONE';
  assert.equal(el.style.visibility, 'hidden');
});

test('longhand grammar: CSS-wide keywords and var/env/calc/min/max/attr pass-through', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  for (const kw of ['inherit', 'initial', 'unset', 'revert', 'revert-layer']) {
    el.style.marginTop = kw;
    assert.equal(el.style.marginTop, kw);
  }
  el.style.marginTop = 'var(--space)';
  assert.equal(el.style.marginTop, 'var(--space)');
  el.style.width = 'calc(100% - 20px)';
  assert.equal(el.style.width, 'calc(100% - 20px)');
  el.style.paddingTop = 'env(safe-area-inset-top)';
  assert.equal(el.style.paddingTop, 'env(safe-area-inset-top)');
  el.style.width = 'min(100%, 600px)';
  assert.equal(el.style.width, 'min(100%, 600px)');
  el.style.height = 'clamp(10px, 50vh, 400px)';
  assert.equal(el.style.height, 'clamp(10px, 50vh, 400px)');
  el.style.color = 'rgb(var(--r), 0, 0)';
  assert.equal(el.style.color, 'rgb(var(--r), 0, 0)');
  el.style.marginTop = 'var(--a) 10px';
  assert.equal(el.style.marginTop, 'var(--a) 10px');
  el.style.flexShrink = 'attr(data-s number)';
  assert.equal(el.style.flexShrink, 'attr(data-s number)');
  // dynamic tokens inside shorthand expansion pass through as well.
  el.style.margin = 'env(safe-area-inset-top) calc(1px + 2px)';
  assert.equal(el.style.marginTop, 'env(safe-area-inset-top)');
  assert.equal(el.style.marginRight, 'calc(1px + 2px)');
  // dynamic text inside quotes does not smuggle invalid static values.
  assert.equal(coreAdapter.validateLonghand('color', '"var(--x)"'), false);
  // kernel grammar sanity for the registered/unregistered split
  assert.equal(coreAdapter.validateLonghand('width', '-5px'), false);
  assert.equal(coreAdapter.validateLonghand('width', 'var(--w)'), true);
  assert.equal(coreAdapter.validateLonghand('marginTop', ''), true);
  assert.equal(coreAdapter.validateLonghand('--custom', 'banana 10px'), true);
  assert.equal(coreAdapter.validateLonghand('unknownProp', 'banana 10px'), true);
});

test('longhand grammar: shorthand expansion validates each longhand token and drops whole declaration', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.style.margin = '10px 20px';
  assert.equal(el.style.marginTop, '10px');
  assert.equal(el.style.marginRight, '20px');
  const before = el.style.cssText;
  el.style.margin = '10px banana';
  assert.equal(el.style.cssText, before);
  el.style.margin = '10px / 20px';
  assert.equal(el.style.cssText, before);
  el.style.margin = '10px -5px';
  assert.equal(el.style.marginTop, '10px');
  assert.equal(el.style.marginRight, '-5px');
  el.style.margin = '0 auto';
  assert.equal(el.style.marginTop, '0');
  assert.equal(el.style.marginLeft, 'auto');
  // padding rejects negative / keyword tokens without partial application.
  const p = doc.createElement('div');
  p.style.padding = '1px';
  p.style.padding = '10px -1px';
  assert.equal(p.style.paddingTop, '1px');
  assert.equal(p.style.paddingRight, '1px');
  assert.equal(p.style.paddingBottom, '1px');
  assert.equal(p.style.paddingLeft, '1px');
  p.style.padding = '10px auto';
  assert.equal(p.style.paddingTop, '1px');
  p.style.padding = '4px 8px 12px';
  assert.equal(p.style.paddingTop, '4px');
  assert.equal(p.style.paddingRight, '8px');
  assert.equal(p.style.paddingBottom, '12px');
  assert.equal(p.style.paddingLeft, '8px');
  // overflow axis keywords
  el.style.overflow = 'hidden auto';
  assert.equal(el.style.overflowX, 'hidden');
  assert.equal(el.style.overflowY, 'auto');
  el.style.overflow = 'hidden banana';
  assert.equal(el.style.overflowX, 'hidden');
  assert.equal(el.style.overflowY, 'auto');
  // border width/style/color shorthand tokens
  const b = doc.createElement('div');
  b.style.borderWidth = 'thin medium thick 1px';
  assert.equal(b.style.borderTopWidth, 'thin');
  assert.equal(b.style.borderRightWidth, 'medium');
  assert.equal(b.style.borderBottomWidth, 'thick');
  assert.equal(b.style.borderLeftWidth, '1px');
  b.style.borderWidth = '1px -2px';
  assert.equal(b.style.borderTopWidth, 'thin');
  b.style.borderStyle = 'solid dashed';
  assert.equal(b.style.borderTopStyle, 'solid');
  assert.equal(b.style.borderRightStyle, 'dashed');
  b.style.borderStyle = 'solid banana';
  assert.equal(b.style.borderRightStyle, 'dashed');
  b.style.borderColor = 'red #00f';
  assert.equal(b.style.borderTopColor, 'red');
  assert.equal(b.style.borderRightColor, '#00f');
  b.style.borderColor = 'red banana';
  assert.equal(b.style.borderTopColor, 'red');
  assert.equal(b.style.borderRightColor, '#00f');
  // border-radius shorthand & direct radius longhands
  b.style.borderRadius = '10px 20px / 5px';
  assert.equal(b.style.borderTopLeftRadius, '10px 5px');
  assert.equal(b.style.borderTopRightRadius, '20px 5px');
  const radiusCss = b.style.cssText;
  b.style.borderRadius = '-5px';
  assert.equal(b.style.cssText, radiusCss);
  b.style.borderRadius = '10px banana';
  assert.equal(b.style.cssText, radiusCss);
  b.style.borderRadius = 'var(--r) / 2px';
  assert.equal(b.style.borderTopLeftRadius, 'var(--r) 2px');
  assert.equal(b.style.borderRadius, 'var(--r) / 2px');
  const r = doc.createElement('div');
  r.style.borderTopLeftRadius = '10px 15px';
  assert.equal(r.style.borderTopLeftRadius, '10px 15px');
  r.style.borderTopLeftRadius = '-1px';
  assert.equal(r.style.borderTopLeftRadius, '10px 15px');
  r.style.borderTopLeftRadius = 'banana';
  assert.equal(r.style.borderTopLeftRadius, '10px 15px');
  r.style.borderTopLeftRadius = '10px 15px 20px';
  assert.equal(r.style.borderTopLeftRadius, '10px 15px');
  // inset longhands accept auto and negative offsets, reject unknown keywords
  b.style.inset = 'auto -10px';
  assert.equal(b.style.top, 'auto');
  assert.equal(b.style.left, '-10px');
  b.style.inset = 'auto banana';
  assert.equal(b.style.left, '-10px');
  assert.equal(b.style.right, '-10px');
});

test('longhand grammar: cssText, style attribute and clone paths share validation', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.style.cssText = 'color: red; margin-top: banana; width: -5px; height: 20px; padding-left: 4px; padding-right: -2px';
  assert.equal(el.style.color, 'red');
  assert.equal(el.style.marginTop, '');
  assert.equal(el.style.width, '');
  assert.equal(el.style.height, '20px');
  assert.equal(el.style.paddingLeft, '4px');
  assert.equal(el.style.paddingRight, '');
  assert.equal(el.style.cssText, 'color: red; height: 20px; padding-left: 4px');
  // setProperty keeps prior value; cssText assignment replaces the whole block.
  el.style.marginTop = '4px';
  el.style.setProperty('margin-top', 'banana');
  assert.equal(el.style.marginTop, '4px');
  el.style.cssText = 'margin-top: banana; color: rgb(1, 2, 3)';
  assert.equal(el.style.marginTop, '');
  assert.equal(el.style.color, 'rgb(1, 2, 3)');
  // setAttribute('style') path drops invalid declarations and normalizes.
  el.setAttribute('style', 'width: -5px; height: 10px; display: block; padding-left: banana; color: red; border-radius: 3px 4px / 5px 6px');
  assert.equal(el.style.width, '');
  assert.equal(el.style.height, '10px');
  assert.equal(el.style.display, 'block');
  assert.equal(el.style.paddingLeft, '');
  assert.equal(el.style.color, 'red');
  assert.equal(el.style.borderTopLeftRadius, '3px 5px');
  assert.ok(!el.getAttribute('style').includes('banana'));
  assert.ok(!el.getAttribute('style').includes('-5px'));
  // parseStyleTextToEntries delegates to adapter.parseCssText (kernel drops invalid declarations).
  const parsed = parseStyleTextToEntries('margin-top: banana; width: 12px');
  assert.deepEqual(parsed, coreAdapter.parseCssText('margin-top: banana; width: 12px'));
  assert.deepEqual(parsed, [['width', '12px', '']]);
  const clone = el.cloneNode(false);
  assert.equal(clone.style.height, '10px');
  assert.equal(clone.style.borderTopLeftRadius, '3px 5px');
  // custom properties, unknown names and deferred complex properties stay permissive.
  const p = doc.createElement('div');
  p.style.setProperty('--custom', 'banana 10px');
  assert.equal(p.style.getPropertyValue('--custom'), 'banana 10px');
  p.style.fooBar = 'banana';
  assert.equal(p.style.fooBar, 'banana');
  p.style.background = 'linear-gradient(red, blue)';
  assert.equal(p.style.background, 'linear-gradient(red, blue)');
  p.style.fill = 'url(data:image/png;base64,AAAA)';
  assert.equal(p.style.fill, 'url(data:image/png;base64,AAAA)');
  p.style.setProperty('constructor', 'not-a-grammar');
  assert.equal(p.style.getPropertyValue('constructor'), 'not-a-grammar');
});

test('round-2 P2-1 regression: valid values the registry used to drop silently', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  // align-self / justify-self / place-self initial value `auto` (JS reset idiom).
  el.style.alignSelf = 'auto';
  assert.equal(el.style.alignSelf, 'auto');
  el.style.justifySelf = 'auto';
  assert.equal(el.style.justifySelf, 'auto');
  el.style.placeSelf = 'auto';
  assert.equal(el.style.placeSelf, 'auto');
  el.style.placeSelf = 'center stretch';
  assert.equal(el.style.placeSelf, 'center stretch');
  el.style.alignSelf = 'banana';
  assert.equal(el.style.alignSelf, 'auto');
  // adjacent transform functions without whitespace (minified styles).
  el.style.transform = 'translate(10px)rotate(45deg)';
  assert.equal(el.style.transform, 'translate(10px)rotate(45deg)');
  el.style.transform = 'translate3d(1px,2px,3px)scale(2)rotateX(10deg)';
  assert.equal(el.style.transform, 'translate3d(1px,2px,3px)scale(2)rotateX(10deg)');
  el.style.transform = 'translate(10px) banana(45deg)';
  assert.equal(el.style.transform, 'translate3d(1px,2px,3px)scale(2)rotateX(10deg)');
  el.style.transform = 'translate(10px)rotate(45deg';
  assert.equal(el.style.transform, 'translate3d(1px,2px,3px)scale(2)rotateX(10deg)');
  // flex-basis <width> keywords.
  for (const kw of ['min-content', 'max-content', 'fit-content']) {
    el.style.flexBasis = kw;
    assert.equal(el.style.flexBasis, kw);
  }
  // CSS system colors (Color 4 set + CSS2 legacy set), case-insensitive.
  for (const name of ['CanvasText', 'Canvas', 'Highlight', 'HighlightText', 'ButtonFace', 'FieldText', 'LinkText', 'MarkText', 'AccentColor']) {
    el.style.color = name;
    assert.equal(el.style.color, name);
  }
  el.style.backgroundColor = 'Highlight';
  assert.equal(el.style.backgroundColor, 'Highlight');
  el.style.outlineColor = 'CanvasText';
  assert.equal(el.style.outlineColor, 'CanvasText');
  el.style.borderTopColor = 'canvastext';
  assert.equal(el.style.borderTopColor, 'canvastext');
  // 3-token display values with list-item.
  el.style.display = 'inline flow list-item';
  assert.equal(el.style.display, 'inline flow list-item');
  el.style.display = 'block flow list-item';
  assert.equal(el.style.display, 'block flow list-item');
  el.style.display = 'inline flow list-item banana';
  assert.equal(el.style.display, 'block flow list-item');
  // helper export: wholesale dynamic pass-through detection.
  assert.equal(coreAdapter.isDynamic('var(--x) banana'), true);
  assert.equal(coreAdapter.isDynamic('calc(1px + 2px) -5px'), true);
  assert.equal(coreAdapter.isDynamic('"var(--x)"'), false);
  assert.equal(coreAdapter.isDynamic('10px 20px'), false);
  assert.equal(coreAdapter.isDynamic('inherit'), true);
  assert.equal(coreAdapter.isDynamic(''), false);
});

test('round-2 P2-1 regression: shorthand wholesale dynamic pass-through aligns with longhands', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  // Longhand pass-through accepts the dynamic declaration verbatim…
  el.style.marginTop = 'var(--x) banana';
  assert.equal(el.style.marginTop, 'var(--x) banana');
  el.style.marginTop = '';
  // …and the shorthand now expands whole instead of validating each token.
  el.style.margin = 'var(--x) banana';
  assert.equal(el.style.marginTop, 'var(--x)');
  assert.equal(el.style.marginRight, 'banana');
  assert.equal(el.style.marginBottom, 'var(--x)');
  assert.equal(el.style.marginLeft, 'banana');
  // CSS-wide shorthand passes through whole as well.
  el.style.margin = 'inherit';
  assert.equal(el.style.marginTop, 'inherit');
  assert.equal(el.style.marginRight, 'inherit');
  // Static invalid shorthands are still dropped whole.
  const p = doc.createElement('div');
  p.style.padding = '1px';
  p.style.padding = '1px -1px';
  assert.equal(p.style.paddingTop, '1px');
  assert.equal(p.style.paddingRight, '1px');
  // Dynamic shorthand preserves prior semantics through cssText too.
  el.style.cssText = 'margin: var(--x) banana; width: 10px';
  assert.equal(el.style.marginTop, 'var(--x)');
  assert.equal(el.style.width, '10px');
});

test('round-2 P2-1 regression: initial value of every registered property is accepted', () => {
  // The registered longhand set is the Rust `LONGHAND_GRAMMAR_PROPERTIES`
  // const in crates/audit-style-kernel/src/inline_grammar.rs; read it from
  // source so the coverage assertion below still fails if a property is
  // added without an initial value.
  const registrySource = readFileSync(
    new URL('../../crates/audit-style-kernel/src/inline_grammar.rs', import.meta.url),
    'utf8',
  );
  const registryBlock = registrySource.match(
    /pub const LONGHAND_GRAMMAR_PROPERTIES: \[&str; \d+\] = \[([\s\S]*?)\];/,
  );
  assert.ok(registryBlock, 'inline_grammar.rs must declare LONGHAND_GRAMMAR_PROPERTIES');
  const LONGHAND_GRAMMAR_PROPERTIES = [
    ...registryBlock[1].matchAll(/"([A-Za-z0-9-]+)"/g),
  ].map((m) => m[1]);
  assert.equal(LONGHAND_GRAMMAR_PROPERTIES.length, 130, 'registered longhand count');
  // CSS initial/inherited value per registered property (spec initial column;
  // lineHeight/fontWeight/letterSpacing/wordSpacing/columnGap are `normal`,
  // which is also their inherited keyword). Every entry must validate.
  const INITIAL_VALUES = {
    marginTop: '0', marginRight: '0', marginBottom: '0', marginLeft: '0',
    top: 'auto', right: 'auto', bottom: 'auto', left: 'auto',
    paddingTop: '0', paddingRight: '0', paddingBottom: '0', paddingLeft: '0',
    width: 'auto', height: 'auto', inlineSize: 'auto', blockSize: 'auto',
    minWidth: 'auto', minHeight: 'auto', minInlineSize: 'auto', minBlockSize: 'auto',
    maxWidth: 'none', maxHeight: 'none', maxInlineSize: 'none', maxBlockSize: 'none',
    borderTopWidth: 'medium', borderRightWidth: 'medium', borderBottomWidth: 'medium', borderLeftWidth: 'medium',
    outlineWidth: 'medium', outlineOffset: '0',
    borderTopLeftRadius: '0', borderTopRightRadius: '0', borderBottomRightRadius: '0', borderBottomLeftRadius: '0',
    borderSpacing: '0', columnGap: 'normal', rowGap: 'normal',
    columnWidth: 'auto', columnCount: 'auto',
    letterSpacing: 'normal', wordSpacing: 'normal', verticalAlign: 'baseline',
    fontSize: 'medium', lineHeight: 'normal', fontWeight: 'normal', fontStyle: 'normal',
    flexGrow: '0', flexShrink: '1', flexBasis: 'auto',
    order: '0', opacity: '1', zIndex: 'auto',
    color: 'canvastext', backgroundColor: 'transparent',
    borderTopColor: 'currentcolor', borderRightColor: 'currentcolor',
    borderBottomColor: 'currentcolor', borderLeftColor: 'currentcolor',
    textDecorationColor: 'currentcolor', textEmphasisColor: 'currentcolor', columnRuleColor: 'currentcolor',
    caretColor: 'auto', accentColor: 'auto', outlineColor: 'auto',
    display: 'inline', position: 'static', visibility: 'visible', pointerEvents: 'auto',
    overflowX: 'visible', overflowY: 'visible', float: 'none', clear: 'none',
    boxSizing: 'content-box', direction: 'ltr', textAlign: 'start', textAlignLast: 'auto',
    textTransform: 'none', whiteSpace: 'normal', textOverflow: 'clip',
    wordBreak: 'normal', overflowWrap: 'normal',
    flexDirection: 'row', flexWrap: 'nowrap',
    justifyContent: 'normal', justifyItems: 'legacy', justifySelf: 'auto',
    alignItems: 'normal', alignContent: 'normal', alignSelf: 'auto',
    placeItems: 'normal', placeSelf: 'auto', placeContent: 'normal',
    borderTopStyle: 'none', borderRightStyle: 'none', borderBottomStyle: 'none', borderLeftStyle: 'none',
    outlineStyle: 'none', textDecorationLine: 'none', textDecorationStyle: 'solid',
    listStylePosition: 'outside', objectFit: 'fill', userSelect: 'auto', resize: 'none',
    tableLayout: 'auto', borderCollapse: 'separate', emptyCells: 'show', captionSide: 'top',
    writingMode: 'horizontal-tb', contain: 'none', isolation: 'auto',
    mixBlendMode: 'normal', overflowAnchor: 'auto',
    overscrollBehaviorX: 'auto', overscrollBehaviorY: 'auto',
    touchAction: 'auto', scrollBehavior: 'auto', transformStyle: 'flat',
    backfaceVisibility: 'visible', perspective: 'none', transform: 'none',
    // `all` accepts only CSS-wide keywords, `initial` is its valid value.
    all: 'initial',
    // M827 background longhands (initial column).
    backgroundImage: 'none', backgroundPosition: '0% 0%', backgroundPositionX: '0%', backgroundPositionY: '0%',
    backgroundSize: 'auto', backgroundRepeat: 'repeat', backgroundAttachment: 'scroll',
    backgroundOrigin: 'border-box', backgroundClip: 'border-box',
  };
  assert.deepEqual(
    [...LONGHAND_GRAMMAR_PROPERTIES].sort(),
    Object.keys(INITIAL_VALUES).sort(),
    'INITIAL_VALUES must cover every registered property exactly',
  );
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  for (const name of LONGHAND_GRAMMAR_PROPERTIES) {
    const initial = INITIAL_VALUES[name];
    assert.equal(
      coreAdapter.validateLonghand(name, initial), true,
      `${name} initial value ${JSON.stringify(initial)} must validate`,
    );
    el.style.setProperty(name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`), initial);
    assert.equal(el.style.getPropertyValue(name), initial, `${name} initial value must round-trip`);
  }
});

test('external form= controls join formElementsOf/form.elements/length in tree order', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<input id="before" name="b" form="f1" value="bv">'
    + '<form id="f1"><input id="inside" name="n" value="iv">'
    + '<select id="sel" name="s"><option value="a">A</option></select></form>'
    + '<form id="f2"><input id="other" name="o" form="f1"><input id="f2own" name="m"></form>'
    + '<textarea id="after" name="t" form="f1">text</textarea>'
    + '<input id="dangling" name="d" form="missing">'
    + '<input id="empty" name="e" form="">';
  const f1 = doc.getElementById('f1');
  const f2 = doc.getElementById('f2');
  assert.deepEqual(f1.elements.map((e) => e.id), ['before', 'inside', 'sel', 'other', 'after']);
  assert.equal(f1.length, 5);
  assert.equal(f1.elements.namedItem('b').id, 'before');
  assert.equal(f1.elements.namedItem('t').id, 'after');
  // form="f1" overrides the nearest ancestor form (f2).
  assert.deepEqual(f2.elements.map((e) => e.id), ['f2own']);
  for (const id of ['before', 'inside', 'sel', 'other', 'after']) {
    assert.equal(doc.getElementById(id).form, f1);
  }
  assert.equal(doc.getElementById('dangling').form, null);
  assert.equal(doc.getElementById('empty').form, null);
  assert.equal(f1.form, undefined);
  assert.equal(doc.forms.length, 2);
  assert.equal(doc.forms.namedItem('f2'), f2);
});

test('external form= controls participate in checkValidity/reportValidity/reset/requestSubmit', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<form id="f"><input id="inside" name="in" value="idef"><button id="btn" type="submit">go</button></form>'
    + '<input id="ext" name="ext" form="f" value="edef">'
    + '<select id="sel" name="sel" form="f"><option value="a" selected>A</option><option value="b">B</option></select>'
    + '<input id="chk" name="chk" type="checkbox" form="f" checked>'
    + '<textarea id="ta" name="ta" form="f">tdef</textarea>';
  const f = doc.getElementById('f');
  const inside = doc.getElementById('inside');
  const ext = doc.getElementById('ext');
  const sel = doc.getElementById('sel');
  const chk = doc.getElementById('chk');
  const ta = doc.getElementById('ta');
  // reset restores external controls too.
  inside.value = 'typed';
  ext.value = 'typed';
  sel.value = 'b';
  chk.checked = false;
  ta.value = 'edited';
  ext.setCustomValidity('stale');
  const resetEvents = [];
  f.addEventListener('reset', (ev) => resetEvents.push([ev.bubbles, ev.cancelable]));
  assert.equal(f.reset(), true);
  assert.deepEqual(resetEvents, [[true, true]]);
  assert.equal(inside.value, 'idef');
  assert.equal(ext.value, 'edef');
  assert.equal(sel.value, 'a');
  assert.equal(chk.checked, true);
  assert.equal(ta.value, 'tdef');
  assert.equal(ext.validity.customError, false);
  // reset veto aborts external restoration as well.
  ext.value = 'typed2';
  let veto = true;
  const vetoListener = (ev) => { if (veto) ev.preventDefault(); };
  f.addEventListener('reset', vetoListener);
  assert.equal(f.reset(), false);
  assert.equal(ext.value, 'typed2');
  f.removeEventListener('reset', vetoListener);
  // validation: external required-empty control blocks checkValidity/requestSubmit.
  ext.setAttribute('required', '');
  ext.value = '';
  const invalids = [];
  ext.addEventListener('invalid', (ev) => invalids.push([ev.type, ev.bubbles, ev.cancelable]));
  const submits = [];
  f.addEventListener('submit', () => submits.push('submit'));
  assert.equal(f.checkValidity(), false);
  assert.deepEqual(invalids, [['invalid', false, false]]);
  assert.equal(f.reportValidity(), false);
  assert.equal(invalids.length, 2);
  assert.equal(f.requestSubmit(), false);
  assert.equal(invalids.length, 3);
  assert.equal(submits.length, 0);
  // novalidate skips validation and fires submit.
  f.setAttribute('novalidate', '');
  assert.equal(f.requestSubmit(), true);
  assert.equal(submits.length, 1);
  f.removeAttribute('novalidate');
  // fixing the external control unblocks validation and submission.
  ext.value = 'ok';
  assert.equal(f.checkValidity(), true);
  assert.equal(f.requestSubmit(), true);
  assert.equal(submits.length, 2);
  // external control owned by another form only counts there.
  const other = doc.createElement('form');
  other.id = 'f2';
  doc.body.appendChild(other);
  const extOther = doc.createElement('input');
  extOther.setAttribute('form', 'f2');
  extOther.setAttribute('required', '');
  doc.body.appendChild(extOther);
  assert.equal(f.checkValidity(), true);
  assert.equal(other.checkValidity(), false);
  assert.equal(other.elements.length, 1);
  assert.equal(other.elements[0], extOther);
  // inside form f2 subtree but form="f" belongs only to f.
  const insideOther = doc.createElement('input');
  insideOther.setAttribute('form', 'f');
  insideOther.value = 'x';
  other.appendChild(insideOther);
  assert.equal(f.elements.includes(insideOther), true);
  assert.equal(other.elements.includes(insideOther), false);
});

test('external form= association tracks form attribute/id changes and detached roots', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<form id="f1"></form><form id="f2"></form><input id="ext">';
  const f1 = doc.getElementById('f1');
  const f2 = doc.getElementById('f2');
  const ext = doc.getElementById('ext');
  assert.equal(f1.elements.length, 0);
  ext.setAttribute('form', 'f1');
  assert.deepEqual(f1.elements.map((e) => e.id), ['ext']);
  assert.equal(ext.form, f1);
  ext.setAttribute('form', 'f2');
  assert.equal(f1.elements.length, 0);
  assert.deepEqual(f2.elements.map((e) => e.id), ['ext']);
  // id rename rebinds form= lookup.
  f2.id = 'renamed';
  assert.equal(ext.form, null);
  assert.equal(f2.elements.length, 0);
  ext.setAttribute('form', 'renamed');
  assert.equal(ext.form, f2);
  assert.deepEqual(f2.elements.map((e) => e.id), ['ext']);
  // duplicate ids: first form in tree order wins for .form and form.elements.
  doc.body.innerHTML = '<form id="dup"><input id="dupFirst"></form>'
    + '<form id="dup"><input id="dupSecond" form="dup"></form>'
    + '<input id="dupExt" form="dup">';
  const forms = doc.querySelectorAll('form');
  assert.equal(doc.getElementById('dupExt').form, forms[0]);
  assert.deepEqual(forms[0].elements.map((e) => e.id), ['dupFirst', 'dupSecond', 'dupExt']);
  assert.equal(forms[1].elements.length, 0);
  // removing form attribute falls back to nearest ancestor or null.
  const ext2 = doc.getElementById('dupExt');
  ext2.removeAttribute('form');
  assert.equal(ext2.form, null);
  forms[0].appendChild(ext2);
  assert.equal(ext2.form, forms[0]);
  assert.equal(forms[0].elements.namedItem('dupExt'), ext2);
  // Moving ext2 into the first form makes it the last child there, so tree
  // order puts dupSecond (still inside the second form) after it.
  assert.deepEqual(forms[0].elements.map((e) => e.id), ['dupFirst', 'dupExt', 'dupSecond']);
  // detached root that is itself a form resolves form= against its own id.
  const detached = doc.createElement('form');
  detached.id = 'solo';
  const dExt = doc.createElement('input');
  dExt.setAttribute('form', 'solo');
  detached.appendChild(dExt);
  assert.equal(dExt.form, detached);
  assert.deepEqual(detached.elements.map((e) => e.tagName), ['INPUT']);
  // detached container tree: sibling form= control binds to the detached form.
  const rootWrap = doc.createElement('div');
  const dForm = doc.createElement('form');
  dForm.id = 'solo2';
  const dPeer = doc.createElement('input');
  dPeer.setAttribute('form', 'solo2');
  rootWrap.appendChild(dPeer);
  rootWrap.appendChild(dForm);
  assert.equal(dPeer.form, dForm);
  assert.deepEqual(dForm.elements.map((e) => e.tagName), ['INPUT']);
  // controls in a different detached tree do not leak into attached forms.
  const stray = doc.createElement('input');
  stray.setAttribute('form', 'dup');
  assert.equal(stray.form, null);
  assert.equal(forms[0].elements.includes(stray), false);
});

test('options collection is live and identity-stable across DOM mutations', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<select id="s"><option value="a">A</option><option value="b">B</option></select>';
  const sel = doc.getElementById('s');
  const opts = sel.options;
  assert.equal(opts, sel.options);
  assert.equal(Array.isArray(opts), true);
  assert.equal(opts.length, 2);
  assert.equal(opts[0].value, 'a');
  assert.equal(opts.item(1).value, 'b');
  assert.equal(opts.item(1.9).value, 'b');
  assert.equal(opts.item(-1), null);
  assert.deepEqual(opts.map((o) => o.value), ['a', 'b']);
  assert.deepEqual([...opts].map((o) => o.value), ['a', 'b']);
  assert.deepEqual(Array.from(opts).map((o) => o.value), ['a', 'b']);
  assert.equal(opts.indexOf(sel.childNodes[1]), 1);
  // appendChild reflects on the already-acquired reference.
  const c = doc.createElement('option');
  c.value = 'c';
  c.textContent = 'C';
  sel.appendChild(c);
  assert.equal(opts.length, 3);
  assert.equal(opts[2], c);
  assert.equal('2' in opts, true);
  assert.equal('3' in opts, false);
  assert.deepEqual(Object.keys(opts), ['0', '1', '2']);
  // select.add(d, ref) inserts before the referenced option.
  const d = doc.createElement('option');
  d.value = 'd';
  d.id = 'opt-d';
  d.setAttribute('name', 'nd');
  sel.add(d, sel.childNodes[1]);
  assert.deepEqual(opts.map((o) => o.value), ['a', 'd', 'b', 'c']);
  assert.equal(opts.namedItem('opt-d'), d);
  assert.equal(opts.namedItem('nd'), d);
  // optgroup children and removals.
  const g = doc.createElement('optgroup');
  const g1 = doc.createElement('option');
  g1.value = 'e';
  g.appendChild(g1);
  sel.appendChild(g);
  assert.deepEqual(opts.map((o) => o.value), ['a', 'd', 'b', 'c', 'e']);
  sel.remove(1);
  assert.deepEqual(opts.map((o) => o.value), ['a', 'b', 'c', 'e']);
  g.removeChild(g1);
  assert.deepEqual(opts.map((o) => o.value), ['a', 'b', 'c']);
  // moving an option to another select updates both live views.
  const sel2 = doc.createElement('select');
  doc.body.appendChild(sel2);
  const opts2 = sel2.options;
  sel2.appendChild(c);
  assert.deepEqual(opts.map((o) => o.value), ['a', 'b']);
  assert.deepEqual(opts2.map((o) => o.value), ['c']);
  assert.equal(sel.length, 2);
  assert.equal(sel2.length, 1);
  // Index writes replace per HTMLOptionsCollection's legacy indexed setter
  // (M751; supersedes the M697 read-only no-op contract — see
  // m751-gap-fixes.test.mjs). (M723: options.length forwards to the
  // select.length setter — see m723-gap-fixes.test.mjs.)
  opts[0] = g1;
  assert.equal(opts.length, 2);
  assert.equal(opts[0].value, 'e');
  // array methods operate on fresh live snapshots.
  const seen = [];
  opts.forEach((o, i) => seen.push(`${i}:${o.value}`));
  assert.deepEqual(seen, ['0:e', '1:b']);
  assert.deepEqual([...opts.keys()], [0, 1]);
  assert.equal(opts.slice(0, 1)[0].value, 'e');
  assert.equal(opts.some((o) => o.value === 'b'), true);
  assert.deepEqual(opts.filter((o) => o.value === 'e').map((o) => o.value), ['e']);
  assert.equal(opts.lastIndexOf(opts[0]), 0);
});

test('selectedOptions collection is live across selection changes', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<select id="s" multiple><option id="o1" value="a" selected>A</option>'
    + '<option id="o2" value="b">B</option><option id="o3" value="c" selected>C</option></select>';
  const sel = doc.getElementById('s');
  const o1 = doc.getElementById('o1');
  const o2 = doc.getElementById('o2');
  const selOpts = sel.selectedOptions;
  assert.equal(selOpts, sel.selectedOptions);
  assert.deepEqual(selOpts.map((o) => o.value), ['a', 'c']);
  assert.equal(selOpts.length, 2);
  o2.selected = true;
  assert.deepEqual(selOpts.map((o) => o.value), ['a', 'b', 'c']);
  o1.selected = false;
  assert.deepEqual(selOpts.map((o) => o.value), ['b', 'c']);
  assert.equal(selOpts.namedItem('o2'), o2);
  // single select: value/selectedIndex changes reflect on a held collection.
  doc.body.innerHTML = '<select id="one"><option value="x">X</option><option value="y">Y</option></select>';
  const one = doc.getElementById('one');
  const oneSelected = one.selectedOptions;
  assert.deepEqual(oneSelected.map((o) => o.value), ['x']);
  one.value = 'y';
  assert.deepEqual(oneSelected.map((o) => o.value), ['y']);
  assert.equal(oneSelected.item(0), one.childNodes[1]);
  one.selectedIndex = -1;
  assert.equal(oneSelected.length, 0);
  assert.equal(oneSelected[0], undefined);
  one.selectedIndex = 0;
  assert.equal(oneSelected.length, 1);
  assert.equal(oneSelected[0].value, 'x');
  // DOM removal and multiple -> single collapse update the held view.
  doc.body.innerHTML = '<select id="m" multiple><option id="m1" value="a" selected>A</option>'
    + '<option id="m2" value="b" selected>B</option><option id="m3" value="c" selected>C</option></select>';
  const m = doc.getElementById('m');
  const mSelected = m.selectedOptions;
  assert.equal(mSelected.length, 3);
  m.removeChild(doc.getElementById('m2'));
  assert.deepEqual(mSelected.map((o) => o.value), ['a', 'c']);
  m.multiple = false;
  assert.deepEqual(mSelected.map((o) => o.value), ['a']);
  assert.equal(mSelected[0], doc.getElementById('m1'));
  // indexed/length writes are ignored for the read-only live view.
  mSelected[0] = null;
  mSelected.length = 0;
  assert.deepEqual(mSelected.map((o) => o.value), ['a']);
});

test('perf guard: grammar checks, external form scan and live collections stay linear', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  const t0 = Date.now();
  for (let i = 0; i < 2000; i++) {
    el.style.marginTop = `${i}px`;
    el.style.marginTop = 'banana';
    el.style.color = i % 2 ? '#123456' : 'rgb(1, 2, 3)';
  }
  assert.equal(el.style.marginTop, '1999px');
  const form = doc.createElement('form');
  form.id = 'perf-form';
  for (let i = 0; i < 400; i++) {
    const input = doc.createElement('input');
    input.setAttribute('name', `c${i}`);
    input.setAttribute('value', 'v');
    if (i % 2 === 0) {
      input.setAttribute('form', 'perf-form');
      doc.body.appendChild(input);
    } else {
      form.appendChild(input);
    }
  }
  doc.body.appendChild(form);
  assert.equal(form.elements.length, 400);
  for (let k = 0; k < 50; k++) assert.equal(form.checkValidity(), true);
  const sel = doc.createElement('select');
  doc.body.appendChild(sel);
  const opts = sel.options;
  for (let i = 0; i < 500; i++) {
    const o = doc.createElement('option');
    o.value = `v${i}`;
    sel.appendChild(o);
  }
  assert.equal(opts.length, 500);
  assert.equal(opts[499].value, 'v499');
  assert.equal([...opts].length, 500);
  assert.ok(Date.now() - t0 < 5000, 'M697 surfaces must stay linear');
});
