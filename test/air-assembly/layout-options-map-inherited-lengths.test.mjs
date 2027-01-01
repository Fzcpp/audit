// M1057 review round 1 (ru-m1057-eso): inherited length resolution must be
// identical at every descendant depth — it comes from the DECLARING
// ancestor's own declaration resolved against that ancestor's font-size,
// never from resolver slots (viewport-width-folded `%`, parentFontSize
// re-folded `em`) or re-evaluation against the child's font-size.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createResolverLayoutHooks } from '../../src/air-assembly/layout-options.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const priorInlineProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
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

function decls(selector, pairs, order = 0) {
  return {
    selector,
    declarations: pairs.map(([prop, value]) => ({ prop, value })),
    media: null,
    order,
  };
}

function setup(html, rules) {
  const doc = buildDocumentFromHtml(html);
  const resolver = createKernelTestHarness(rules);
  resolver.resolveTree(doc.documentElement, { viewport: VP });
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  return { doc, hooks, resolver };
}

function findByClass(node, cls) {
  if (!node || typeof node !== 'object') return null;
  if ((node.getAttribute?.('class') || '').split(/\s+/).includes(cls)) return node;
  for (const child of Array.from(node.childNodes || [])) {
    const found = findByClass(child, cls);
    if (found) return found;
  }
  return null;
}

// 1a (P1): inherited line-height <em> length inherits the parent's computed px.
test('M1057 inherited line-height em length inherits computed px at every depth', { todo: 'kernel style carrier gap (Rust): line-height em folds against the parent font-size (1.5em at 20px emits 24px = 1.5*16) instead of the element own font-size; needs the style-kernel line-height emitter to resolve em against own font-size' }, () => {
  const { doc, hooks } = setup(
    '<div class="p"><span class="c">x</span></div>'
    + '<div class="gp"><div class="mid"><span class="gc">y</span></div></div>',
    [
      decls('.p', [['font-size', '20px'], ['line-height', '1.5em']], 0),
      decls('.c', [['font-size', '30px']], 1),
      decls('.gp', [['font-size', '20px'], ['line-height', '2em']], 2),
      decls('.mid', [['font-size', '30px']], 3),
      decls('.gc', [['font-size', '30px']], 4),
    ],
  );
  const root = doc.documentElement;
  assert.equal(hooks.getTextStyle(findByClass(root, 'p'), VP).lineHeightPx, 30, '1.5em on 20px = 30px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'c'), VP).lineHeightPx, 30, 'inherited 30px length stays 30px (never 1.5*20grandparent or 0.8*30child)');
  assert.equal(hooks.getTextStyle(findByClass(root, 'gp'), VP).lineHeightPx, 40, '2em on 20px = 40px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'mid'), VP).lineHeightPx, 40, 'mid inherits 40px computed length');
  assert.equal(hooks.getTextStyle(findByClass(root, 'gc'), VP).lineHeightPx, 40, 'grandchild inherits the identical 40px computed length');
});

// 1a counterpart: inherited % line-height length behaves the same way.
test('M1057 inherited line-height % length inherits computed px at every depth', { todo: 'kernel style carrier gap (Rust): descendants inherit the raw percentage line-height and recompute it against their own font-size (150% at 30px emits 45px) instead of inheriting the declaring ancestor computed 30px; needs a computed-px line-height inheritance carrier in the style kernel' }, () => {
  const { doc, hooks } = setup(
    '<div class="gp"><div class="mid"><span class="gc">y</span></div></div>',
    [
      decls('.gp', [['font-size', '20px'], ['line-height', '150%']], 0),
      decls('.mid', [['font-size', '30px']], 1),
      decls('.gc', [['font-size', '24px']], 2),
    ],
  );
  const root = doc.documentElement;
  assert.equal(hooks.getTextStyle(findByClass(root, 'gp'), VP).lineHeightPx, 30, '150% of 20px = 30px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'mid'), VP).lineHeightPx, 30, 'inherited computed 30px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'gc'), VP).lineHeightPx, 30, 'grandchild inherits identical 30px');
});

// Unitless inherited line-height must stay a factor for the whole subtree.
test('M1057 inherited unitless line-height factor applies per-element font-size at every depth', () => {
  const { doc, hooks } = setup(
    '<div class="gp"><div class="mid"><span class="gc">y</span></div></div>',
    [
      decls('.gp', [['font-size', '20px'], ['line-height', '1.5']], 0),
      decls('.mid', [['font-size', '30px']], 1),
      decls('.gc', [['font-size', '24px']], 2),
    ],
  );
  const root = doc.documentElement;
  assert.equal(hooks.getTextStyle(findByClass(root, 'gp'), VP).lineHeightPx, 30, '1.5 * 20');
  assert.equal(hooks.getTextStyle(findByClass(root, 'mid'), VP).lineHeightPx, 45, 'factor 1.5 * 30');
  assert.equal(hooks.getTextStyle(findByClass(root, 'gc'), VP).lineHeightPx, 36, 'factor 1.5 * 24');
});

// 1b (P1): multi-generation inherited letter-spacing % never hits the
// resolver's viewport-width slot (80px at VP width 800).
test('M1057 inherited letter-spacing % resolves at declaring ancestor, identical through 3 generations', { todo: 'kernel style carrier gap (Rust): letter-spacing percentage folds against the viewport width (10% at 800px viewport emits 80px) instead of the element font-size (2px); needs the style-kernel letter-spacing resolver to use a font-size percent base' }, () => {
  const { doc, hooks } = setup(
    '<div class="gp"><div class="p"><span class="c">x</span></div></div>',
    [
      decls('.gp', [['font-size', '20px'], ['letter-spacing', '10%']], 0),
      decls('.p', [['font-size', '30px']], 1),
      decls('.c', [['font-size', '30px']], 2),
    ],
  );
  const root = doc.documentElement;
  assert.equal(hooks.getTextStyle(findByClass(root, 'gp'), VP).letterSpacing, 2, '10% of 20px = 2px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'p'), VP).letterSpacing, 2, 'inherited computed 2px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'c'), VP).letterSpacing, 2, 'grandchild inherits identical 2px (never 80px viewport fold)');
});

// Inherited em / rem letter-spacing likewise keeps the declaring px.
test('M1057 inherited letter-spacing em/rem lengths keep declaring px through generations', () => {
  const { doc, hooks } = setup(
    '<div class="ep"><div class="em"><span class="ec">x</span></div></div>'
    + '<div class="rp"><div class="rm"><span class="rc">y</span></div></div>',
    [
      decls('.ep', [['font-size', '20px'], ['letter-spacing', '0.1em']], 0),
      decls('.em', [['font-size', '40px']], 1),
      decls('.ec', [['font-size', '40px']], 2),
      decls('.rp', [['font-size', '20px'], ['letter-spacing', '0.25rem']], 3),
      decls('.rm', [['font-size', '40px']], 4),
      decls('.rc', [['font-size', '40px']], 5),
    ],
  );
  const root = doc.documentElement;
  assert.equal(hooks.getTextStyle(findByClass(root, 'ep'), VP).letterSpacing, 2, '0.1em * 20 = 2px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'em'), VP).letterSpacing, 2, 'inherited 2px, not 0.1*40');
  assert.equal(hooks.getTextStyle(findByClass(root, 'ec'), VP).letterSpacing, 2, 'grandchild inherits identical 2px');
  const rootFs = hooks.getRootFontSize(root, VP);
  const remPx = 0.25 * (Number.isFinite(rootFs) && rootFs > 0 ? rootFs : 16);
  assert.equal(hooks.getTextStyle(findByClass(root, 'rp'), VP).letterSpacing, remPx, '0.25rem at root base');
  assert.equal(hooks.getTextStyle(findByClass(root, 'rm'), VP).letterSpacing, remPx, 'inherited rem px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'rc'), VP).letterSpacing, remPx, 'grandchild inherits identical rem px');
});

// P2: word-spacing IS inherited (CSS Text 3) — children inherit the
// declaring computed px even when the resolver record omits it.
test('M1057 word-spacing inherits computed px through generations; explicit inherit and own 0 work', () => {
  const { doc, hooks } = setup(
    '<div class="p"><span class="plain">a</span><span class="inh">b</span><span class="zero">c</span><span class="own">d</span></div>'
    + '<div class="ep2"><div class="emid"><span class="einh">e</span></div></div>',
    [
      decls('.p', [['font-size', '20px'], ['word-spacing', '4px']], 0),
      decls('.plain', [['font-size', '30px']], 1),
      decls('.inh', [['font-size', '30px'], ['word-spacing', 'inherit']], 2),
      decls('.zero', [['font-size', '30px'], ['word-spacing', '0']], 3),
      decls('.own', [['font-size', '30px'], ['word-spacing', '0.5em']], 4),
      decls('.ep2', [['font-size', '20px'], ['word-spacing', '0.5em']], 5),
      decls('.emid', [['font-size', '40px']], 6),
      decls('.einh', [['font-size', '40px'], ['word-spacing', 'inherit']], 7),
    ],
  );
  const root = doc.documentElement;
  const ws = (cls) => hooks.getTextStyle(findByClass(root, cls), VP).wordSpacing;
  assert.equal(ws('p'), 4, 'parent own 4px');
  assert.equal(ws('plain'), 4, 'child inherits 4px computed word-spacing');
  assert.equal(ws('inh'), 4, 'explicit inherit takes parent computed px');
  assert.equal(ws('zero'), 0, 'own 0 beats inherited 4px');
  assert.equal(ws('own'), 15, 'own 0.5em * 30px = 15px');
  assert.equal(ws('ep2'), 10, 'parent 0.5em * 20px = 10px');
  assert.equal(ws('emid'), 10, 'inherited em word-spacing keeps declaring px (never 0.5*40)');
  assert.equal(ws('einh'), 10, 'explicit inherit through two generations keeps 10px');
});

// word-spacing % must resolve against the declaring element's font-size.
test('M1057 inherited word-spacing % resolves against declaring font-size at every depth', () => {
  const { doc, hooks } = setup(
    '<div class="gp"><div class="mid"><span class="gc">x</span></div></div>',
    [
      decls('.gp', [['font-size', '20px'], ['word-spacing', '25%']], 0),
      decls('.mid', [['font-size', '40px']], 1),
      decls('.gc', [['font-size', '40px']], 2),
    ],
  );
  const root = doc.documentElement;
  const ws = (cls) => hooks.getTextStyle(findByClass(root, cls), VP).wordSpacing;
  assert.equal(ws('gp'), 5, '25% of 20px = 5px');
  assert.equal(ws('mid'), 5, 'inherited computed 5px');
  assert.equal(ws('gc'), 5, 'grandchild inherits identical 5px (never 200px viewport fold)');
});

// var() declarations inherit through the declaring ancestor's rawCustom.
test('M1057 inherited var() letter-spacing resolves through declaring ancestor', () => {
  const { doc, hooks } = setup(
    '<div class="p"><div class="mid"><span class="c">x</span></div></div>',
    [
      decls('.p', [['font-size', '20px'], ['--ls', '0.1em'], ['letter-spacing', 'var(--ls)']], 0),
      decls('.mid', [['font-size', '40px']], 1),
      decls('.c', [['font-size', '40px']], 2),
    ],
  );
  const root = doc.documentElement;
  assert.equal(hooks.getTextStyle(findByClass(root, 'p'), VP).letterSpacing, 2, 'var(--ls)=0.1em at 20px = 2px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'mid'), VP).letterSpacing, 2, 'inherited var px = 2px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'c'), VP).letterSpacing, 2, 'grandchild inherits identical 2px');
});

// M1057 review round-1 P1 residue (calc): the ancestor walk must STOP at
// the first declaring ancestor whose valid calc() value the adapter
// parser leaves to the resolver slot, instead of continuing upward and
// returning a higher ancestor's px. (Verified against the real
// StyleResolver: `calc(0.1em)` at 20px folds to slot 2px; `bogus` is
// dropped at parse time and never reaches the walk — it keeps inheriting
// the grandparent, which is CSS-correct.)
test('M1057 calc() mid-chain letter-spacing stops the ancestor walk at the declaring ancestor (3 generations)', () => {
  const { doc, hooks } = setup(
    '<div class="gp"><div class="p"><span class="c">x</span></div></div>',
    [
      decls('.gp', [['font-size', '20px'], ['letter-spacing', '5px']], 0),
      decls('.p', [['font-size', '20px'], ['letter-spacing', 'calc(0.1em)']], 1),
      decls('.c', [['font-size', '30px']], 2),
    ],
  );
  const root = doc.documentElement;
  assert.equal(hooks.getTextStyle(findByClass(root, 'gp'), VP).letterSpacing, 5, 'grandparent own 5px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'p'), VP).letterSpacing, 2, 'calc(0.1em) at 20px via resolver slot = 2px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'c'), VP).letterSpacing, 2, 'descendant inherits the declaring ancestor 2px, never the grandparent 5px past the calc declaration');
});

// Deeper variant: a non-declaring middle generation must not resurrect
// the grandparent either — the walk stops at the calc() ancestor.
test('M1057 calc() letter-spacing stays the inherited value through a non-declaring middle generation', () => {
  const { doc, hooks } = setup(
    '<div class="gp"><div class="p"><div class="mid"><span class="c">x</span></div></div></div>',
    [
      decls('.gp', [['font-size', '20px'], ['letter-spacing', '9px']], 0),
      decls('.p', [['font-size', '20px'], ['letter-spacing', 'calc(0.1em)']], 1),
      decls('.mid', [['font-size', '25px']], 2),
      decls('.c', [['font-size', '30px']], 3),
    ],
  );
  const root = doc.documentElement;
  assert.equal(hooks.getTextStyle(findByClass(root, 'gp'), VP).letterSpacing, 9, 'grandparent own 9px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'p'), VP).letterSpacing, 2, 'calc(0.1em) at 20px = 2px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'mid'), VP).letterSpacing, 2, 'middle generation inherits 2px, never the grandparent 9px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'c'), VP).letterSpacing, 2, 'grandchild inherits identical 2px at every depth');
});

// Round-1 P1 residue: calc() line-height inherits identically at every
// depth (the resolver-folded slot), never jumping mid-chain.
test('M1057 calc() line-height is identical at every depth (no mid-chain jump)', { todo: 'kernel style carrier gap (Rust): a calc() line-height is re-folded per descendant against its own font-size (32px at 20px font emits 40px at 30px font) instead of inheriting the declaring ancestor computed px; same computed-px line-height inheritance carrier as the percentage case' }, () => {
  const { doc, hooks } = setup(
    '<div class="gp"><div class="m"><span class="gc">y</span></div></div>',
    [
      decls('.gp', [['font-size', '20px'], ['line-height', 'calc(2em)']], 0),
      decls('.m', [['font-size', '30px']], 1),
      decls('.gc', [['font-size', '30px']], 2),
    ],
  );
  const root = doc.documentElement;
  const lh = (cls) => hooks.getTextStyle(findByClass(root, cls), VP).lineHeightPx;
  const gp = lh('gp');
  assert.ok(Number.isFinite(gp) && gp > 0, 'declaring ancestor resolves a finite positive px');
  assert.equal(lh('m'), gp, 'child inherits the identical computed px');
  assert.equal(lh('gc'), gp, 'grandchild inherits the identical computed px (no 32/32/40 depth jump)');
});

// Round-1 P1 residue: word-spacing has no v2 slot, but the kernel SCX1
// computed-extras row carries the folded calc() px — the declaring
// ancestor resolves 5px and descendants inherit that identical px; the
// grandparent 7px must never leak through it.
test('M1057 calc() word-spacing never leaks the grandparent value past the declaring ancestor', () => {
  const { doc, hooks } = setup(
    '<div class="gp"><div class="p"><span class="c">x</span></div></div>',
    [
      decls('.gp', [['font-size', '20px'], ['word-spacing', '7px']], 0),
      decls('.p', [['font-size', '20px'], ['word-spacing', 'calc(0.25em)']], 1),
      decls('.c', [['font-size', '20px']], 2),
    ],
  );
  const root = doc.documentElement;
  const ws = (cls) => hooks.getTextStyle(findByClass(root, cls), VP).wordSpacing;
  assert.equal(ws('gp'), 7, 'grandparent own 7px');
  assert.equal(ws('p'), 5, 'calc(0.25em) at 20px folds through the SCX1 computed-extras carrier to 5px');
  assert.equal(ws('c'), 5, 'descendant inherits the declaring ancestor 5px — never the grandparent 7px past the calc declaration');
});

// Counter-case: an INVALID (bogus) mid-chain value is dropped at parse
// time, so the walk correctly continues to the grandparent — stopping
// must apply only to valid-but-unresolved declarations.
test('M1057 invalid bogus mid-chain letter-spacing still inherits the grandparent (parse-dropped)', () => {
  const { doc, hooks } = setup(
    '<div class="gp"><div class="p"><span class="c">x</span></div></div>',
    [
      decls('.gp', [['font-size', '20px'], ['letter-spacing', '5px']], 0),
      decls('.p', [['font-size', '20px'], ['letter-spacing', 'bogus']], 1),
      decls('.c', [['font-size', '30px']], 2),
    ],
  );
  const root = doc.documentElement;
  assert.equal(hooks.getTextStyle(findByClass(root, 'gp'), VP).letterSpacing, 5, 'grandparent own 5px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'p'), VP).letterSpacing, 5, 'bogus dropped at parse time -> inherits 5px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'c'), VP).letterSpacing, 5, 'descendant inherits 5px (bogus never declared)');
});

// P2-1 (round 3): an INLINE own word-spacing re-declaration is visible to the
// adapter (node.style), so the carrier resolves it against the node's own
// font-size instead of letting the ancestor walk replace it with the parent's
// computed px.
test('M1057 inline own word-spacing em keeps the own computed value at the node font-size', () => {
  const { doc, hooks } = setup(
    '<div class="p"><span class="c" style="font-size:40px;word-spacing:0.5em">x</span></div>',
    [
      decls('.p', [['font-size', '20px'], ['word-spacing', '0.5em']], 0),
    ],
  );
  const root = doc.documentElement;
  const ws = (cls) => hooks.getTextStyle(findByClass(root, cls), VP).wordSpacing;
  assert.equal(ws('p'), 10, 'parent own 0.5em * 20px = 10px');
  assert.equal(ws('c'), 20, 'inline own 0.5em * 40px = 20px (never the parent 10px)');
});

// P2-1 (round 2): a RULE-declared descendant that RE-DECLARES the same em/%
// factor at a different font-size owns its own computed word-spacing. The
// kernel's SCX1 row reports the correct own computed value (20px / 25%), but
// the row has no own-vs-inherited discriminator, so an inherited em/% re-folded
// against the child font-size is byte-identical to an own re-declaration of the
// same factor (the kernel facade exposes no matched-rule channel, so only
// inline declarations are visible to the adapter). The ancestor walk therefore
// cannot tell them apart and overrides the node's own computed value with the
// ancestor's (10px instead of 20px, 5px instead of 10px). Genuine Rust carrier
// gap: the SCX1 row needs an own-declaration flag (e.g. wordSpacingDeclared
// bit) or the emitter must fold inherited em/% against the declaring ancestor
// before emission; until then these exact CSS assertions stay as a non-vacuous
// todo.
test('M1057 own word-spacing em/% re-declared at a different font-size keeps the own computed value', { todo: 'kernel style carrier gap (Rust): the SCX1 computed-extras row has no own-vs-inherited word-spacing discriminator (an inherited em/% re-folded against the child font-size is identical to an own re-declaration of the same factor), so the adapter ancestor walk returns the parent px (10/5) instead of the node own computed value (20/10); needs a declared-word-spacing bit in SCX1 or declaring-ancestor folding in the style-kernel emitter' }, () => {
  const { doc, hooks } = setup(
    '<div class="p"><span class="c">x</span></div>'
    + '<div class="gp"><span class="gc">y</span></div>',
    [
      decls('.p', [['font-size', '20px'], ['word-spacing', '0.5em']], 0),
      decls('.c', [['font-size', '40px'], ['word-spacing', '0.5em']], 1),
      decls('.gp', [['font-size', '20px'], ['word-spacing', '25%']], 2),
      decls('.gc', [['font-size', '40px'], ['word-spacing', '25%']], 3),
    ],
  );
  const root = doc.documentElement;
  const ws = (cls) => hooks.getTextStyle(findByClass(root, cls), VP).wordSpacing;
  assert.equal(ws('p'), 10, 'parent own 0.5em * 20px = 10px');
  assert.equal(ws('c'), 20, 'own re-declared 0.5em * 40px = 20px (never the parent 10px)');
  assert.equal(ws('gp'), 5, 'parent own 25% of 20px = 5px');
  assert.equal(ws('gc'), 10, 'own re-declared 25% of 40px = 10px (never the parent 5px)');
});

// unset on an inherited property behaves as inherit (TEXT_INHERITED_PROPS).
test('M1057 unset word-spacing inherits (inherited property); unset letter-spacing inherits too', () => {
  const { doc, hooks } = setup(
    '<div class="p"><span class="ws">a</span><span class="ls">b</span></div>',
    [
      decls('.p', [['font-size', '20px'], ['word-spacing', '6px'], ['letter-spacing', '3px']], 0),
      decls('.ws', [['font-size', '30px'], ['word-spacing', 'unset']], 1),
      decls('.ls', [['font-size', '30px'], ['letter-spacing', 'unset']], 2),
    ],
  );
  const root = doc.documentElement;
  assert.equal(hooks.getTextStyle(findByClass(root, 'ws'), VP).wordSpacing, 6, 'unset on inherited word-spacing = inherit = 6px');
  assert.equal(hooks.getTextStyle(findByClass(root, 'ls'), VP).letterSpacing, 3, 'unset on inherited letter-spacing = inherit = 3px');
});
