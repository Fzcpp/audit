import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSelector, parseAnPlusB } from '../../tools/css-state-compiler/selector-ast.mjs';
import { compileSelectorList } from '../../tools/css-state-compiler/state-conditions.mjs';
import { compileAir1Package, proveIntrinsicWidthIsolation, verifyCompiledPackage } from '../../tools/compiler/compile-templates.mjs';
import { INTRINSIC_WIDTH_REASON_CODES } from '../../tools/compiler/intrinsic-width-proof.mjs';
import { openTemplateDescriptors } from '../../src/ir-loader/load-template.mjs';
import { createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import { createLk2LayoutBridge } from '../../src/layout-l2/bridge.mjs';
import { createRng, createElement, appendChild, oracleMatchesSelectorList } from '../css-state-compiler/mini-dom-oracle.mjs';
import { findTyporaRoot, makeFixedTextBundle } from '../layout-l2/helpers.mjs';

const BLOCK_HOST_ANCESTORS = Object.freeze([Object.freeze({ tag: 'section', style: 'display:block; width: 1600px' })]);

function compileBits(ctx, ownerNodeLocalIndex, slotExtra = {}, slotInputExtra = {}) {
  const owner = Number.isInteger(ownerNodeLocalIndex) ? ownerNodeLocalIndex : 0;
  const tpl = {
    templateSourceId: 'ui/r10-test',
    nodes: ctx.nodes,
    slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'f32', ownerNodeLocalIndex: owner, ...slotExtra }],
  };
  const styleContext = {};
  for (const k of ['ancestors', 'ancestorsComplete', 'prevSiblings', 'prevSiblingsFromNearest']) {
    if (ctx[k] !== undefined) styleContext[k] = ctx[k];
  }
  const scOpt = Object.keys(styleContext).length ? { styleContext } : {};
  const rules = Array.isArray(ctx.rules) ? ctx.rules : [];
  const strictAb = compileAir1Package({ templates: [tpl], styleRules: rules, ...scOpt, intrinsicWidthProof: 'strict' });
  const presAb = compileAir1Package({ templates: [tpl], styleRules: rules, ...scOpt, intrinsicWidthProof: true });
  assert.equal(verifyCompiledPackage(strictAb).valid, true, 'strict AIR1 package passes verifyCompiledPackage');
  assert.equal(verifyCompiledPackage(presAb).valid, true, 'preserve-explicit AIR1 package passes verifyCompiledPackage');
  const slotObj = { kind: 'text', nodeIndex: owner, ownerNodeLocalIndex: owner, ...slotInputExtra };
  const direct = proveIntrinsicWidthIsolation(slotObj, ctx);
  return {
    direct,
    strictBit: openTemplateDescriptors(strictAb)[0].slots[0].slotFlags & 1,
    presBit: openTemplateDescriptors(presAb)[0].slots[0].slotFlags & 1,
    strictProofs: strictAb.intrinsicProofs || [],
  };
}

function assertRejected(ctx, ownerNodeLocalIndex, label) {
  const r = compileBits(ctx, ownerNodeLocalIndex);
  assert.equal(r.direct.proven, false, `${label}: direct prove must be false, got ${JSON.stringify(r.direct)}`);
  assert.equal(r.strictBit, 0, `${label}: strict AIR1 bit0 must be 0, direct=${JSON.stringify(r.direct)}`);
  assert.equal(r.presBit, 0, `${label}: preserve-explicit (no explicit true) AIR1 bit0 must be 0`);
  return r.direct;
}

function assertAccepted(ctx, ownerNodeLocalIndex, label) {
  const r = compileBits(ctx, ownerNodeLocalIndex);
  assert.equal(r.direct.proven, true, `${label}: direct prove must be true, got ${JSON.stringify(r.direct)}`);
  assert.equal(r.strictBit, 1, `${label}: strict AIR1 bit0 must be 1`);
  assert.equal(r.presBit, 1, `${label}: preserve-explicit AIR1 bit0 must be 1`);
  return r.direct;
}

test('R10 P1-1: id attribute exact raw DOM string (never trimmed), T_ID top-level sync and source conflicts', () => {
  const a1Ctx = {
    nodes: [
      { tag: 'div', parentLocalIndex: null, staticClasses: 'hud', style: 'display:block; width:400px' },
      { tag: 'div', parentLocalIndex: 0, id: ' x ' },
    ],
    rules: [
      { selector: 'div', declarations: 'display:inline-block; width:auto' },
      { selector: '#x', declarations: 'display:block; width:150px' },
    ],
  };
  assertRejected(a1Ctx, 1, 'A1 id=" x " must not match #x');

  const a2Ctx = {
    nodes: [
      { tag: 'div', parentLocalIndex: null, staticClasses: 'hud', style: 'display:block; width:400px' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', id: ' x ' },
    ],
    rules: [
      { selector: '.score', declarations: 'display:block; width:150px' },
      { selector: ':not(#x)', declarations: 'display:inline-block !important; width:auto !important' },
    ],
  };
  assertRejected(a2Ctx, 1, 'A2 id=" x " matches :not(#x) danger rule');

  // mini-dom-oracle and M66 compileSelectorList independently confirm true DOM selector direction on id=" x ":
  const mdNode = createElement('div', { id: ' x ', classes: 'score' });
  assert.equal(oracleMatchesSelectorList(mdNode, '#x'), false);
  assert.equal(oracleMatchesSelectorList(mdNode, ':not(#x)'), true);
  assert.equal(oracleMatchesSelectorList(mdNode, 'div'), true);
  assert.equal(oracleMatchesSelectorList(mdNode, '[id=" x "]'), true);
  const m66Id = compileSelectorList('#x');
  assert.equal(m66Id.evaluate({ self: { tag: 'div', id: ' x ', attrs: { id: ' x ' } } }), false);
  assert.equal(m66Id.evaluate({ self: { tag: 'div', id: 'x', attrs: { id: 'x' } } }), true);

  // All id source fields and non-trim values:
  for (const field of ['top', 'attrs', 'attributes']) {
    for (const idVal of [' x ', 'x ', ' x', 'X', 'x:y', '', ' ', 'a b']) {
      const child = { tag: 'div', parentLocalIndex: 0, staticClasses: 'score' };
      if (field === 'top') child.id = idVal;
      else if (field === 'attrs') child.attrs = { id: idVal };
      else child.attributes = { id: idVal };
      const ctx = {
        nodes: [{ tag: 'div', parentLocalIndex: null, style: 'display:block; width:400px' }, child],
        rules: [
          { selector: '.score', declarations: 'display:block; width:150px' },
          { selector: ':not(#x)', declarations: 'display:inline-block !important; width:auto !important' },
          { selector: '#X', declarations: 'display:inline-block !important; width:auto !important' },
        ],
      };
      assertRejected(ctx, 1, `field=${field} id=${JSON.stringify(idVal)} matches :not(#x) or #X danger`);
    }
  }

  // [id] presence with empty string id (DOM has id="" attribute present):
  assertRejected({
    nodes: [
      { tag: 'div', parentLocalIndex: null, style: 'display:block; width:400px' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', id: '' },
    ],
    rules: [
      { selector: '.score', declarations: 'display:block; width:150px' },
      { selector: 'div[id]', declarations: 'display:inline-block !important; width:auto !important' },
    ],
  }, 1, 'id="" must match [id]');

  // Positive: exact id="x" + #x fixed width proves and compiles bit0=1; strict clears explicit true when id differs:
  assertAccepted({
    nodes: [
      { tag: 'div', parentLocalIndex: null, style: 'display:block; width:400px' },
      { tag: 'div', parentLocalIndex: 0, id: 'x' },
    ],
    rules: [
      { selector: '.none', declarations: 'display:inline-block; width:auto' },
      { selector: '#x', declarations: 'display:block; width:150px' },
    ],
  }, 1, 'positive id=x matches #x fixed 150px');

  {
    const ab = compileAir1Package({
      templates: [{
        templateSourceId: 'ui/r10-id-strict-clear',
        nodes: [
          { tag: 'div', parentLocalIndex: null, style: 'display:block; width:400px' },
          { tag: 'div', parentLocalIndex: 0, id: ' x ' },
        ],
        slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'f32', ownerNodeLocalIndex: 1, intrinsicWidthIsolation: true }],
      }],
      styleRules: [{ selector: '#x', declarations: 'width: 150px' }],
      intrinsicWidthProof: 'strict',
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0, 'strict mode clears explicit true when #x proof unproven');
  }

  // Multi-source raw-string conflicts (untrimmed):
  for (const pair of [['x', ' x '], ['x ', 'x'], ['', 'x'], ['X', 'x']]) {
    const r = assertRejected({
      nodes: [
        { tag: 'div', parentLocalIndex: null, style: 'display:block; width:400px' },
        { tag: 'div', parentLocalIndex: 0, id: pair[0], attrs: { id: pair[1] }, staticClasses: 'score' },
      ],
      rules: [{ selector: '#x', declarations: 'display:block; width:150px' }],
    }, 1, `conflicting raw id sources ${JSON.stringify(pair)}`);
    assert.equal(r.reasonCode, INTRINSIC_WIDTH_REASON_CODES.ATTRIBUTE_SOURCE_CONFLICT);
  }
});

test('R10 P1-2: template root targetNode.prevSiblings read faithfully; multi-source consistency; structural alignment', () => {
  for (const sel of ['.sib + .score', '.sib ~ .score']) {
    const nodes = [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', prevSiblings: [{ tag: 'div', staticClasses: 'sib' }] }];
    const rules = [
      { selector: '.score', declarations: 'display:block; width:150px' },
      { selector: sel, declarations: 'display:inline-block !important; width:auto !important' },
    ];
    assertRejected({ nodes, rules }, 0, `targetNode.prevSiblings with ${sel}`);

    // Also with explicit non-flex block host parent (isolate selector matching from P1-3 layout parent guard):
    assertRejected({ nodes, rules, ancestors: BLOCK_HOST_ANCESTORS.slice() }, 0, `targetNode.prevSiblings + block host with ${sel}`);
  }

  // mini-dom-oracle confirms .sib + .score and .sib ~ .score match real tree:
  {
    const body = createElement('body');
    const sib = createElement('div', { classes: 'sib' });
    const target = createElement('div', { classes: 'score' });
    appendChild(body, sib);
    appendChild(body, target);
    assert.equal(oracleMatchesSelectorList(target, '.sib + .score'), true);
    assert.equal(oracleMatchesSelectorList(target, '.sib ~ .score'), true);
  }

  // Information monotonicity with proven non-flex block host ancestors:
  const host = { ancestors: [{ tag: 'div', style: 'display:block; width:600px' }] };
  const dangerPlus = { selector: '.sib + .score', declarations: 'display:inline-block !important; width:auto !important' };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 0 }, {
    nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', style: 'display:block; width:150px' }], rules: [dangerPlus], ...host,
  }).proven, false, 'without prevSiblings template root + sibling rule remains uncertain -> false');

  for (const via of ['node', 'slot', 'ctx']) {
    const nodes = [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', style: 'display:block; width:150px' }];
    const slotExtra = {};
    const ctx = { nodes, rules: [dangerPlus, { selector: '.score', declarations: 'display:block; width:150px' }], ...host };
    if (via === 'node') nodes[0].prevSiblings = [];
    else if (via === 'slot') slotExtra.prevSiblings = [];
    else ctx.prevSiblings = [];
    const slotInput = { kind: 'text', nodeIndex: 0, ...slotExtra };
    assert.equal(proveIntrinsicWidthIsolation(slotInput, ctx).proven, true, `explicit empty prevSiblings via ${via} makes .sib+.score known false -> true`);
  }

  // Structural pseudo alignment with prevSiblings (outside and inside :not/:is):
  const sib = { tag: 'div', staticClasses: 'sib' };
  const structuralDanger = (selector) => [
    { selector: '.score', declarations: 'display:block; width:150px' },
    { selector, declarations: 'display:inline-block !important; width:auto !important' },
  ];
  assertAccepted({ nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', prevSiblings: [sib] }], rules: structuralDanger('.score:first-child'), ...host }, 0, '.first-child NOT matched with 1 prev sibling -> danger ignored -> true');
  assertRejected({ nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', prevSiblings: [sib] }], rules: structuralDanger('.score:nth-child(2)'), ...host }, 0, '.nth-child(2) matched with 1 prev sibling -> danger applies -> false');
  assertRejected({ nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', prevSiblings: [sib] }], rules: structuralDanger('.score:not(:first-child)'), ...host }, 0, '.score:not(:first-child) matched with 1 prev sibling -> false');
});

test('R10 P1-2b: structural positive where :is(:first-child) truly not matched and prevSiblings multi-source conflicts rejected', () => {
  const host = { ancestors: [{ tag: 'div', style: 'display:block; width:600px' }] };
  const sib = { tag: 'div', staticClasses: 'sib' };
  assertAccepted({
    nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', prevSiblings: [sib] }],
    rules: [{ selector: '.score', declarations: 'display:block; width:150px' }, { selector: '.score:is(:first-child)', declarations: 'width:auto !important' }],
    ...host,
  }, 0, ':is(:first-child) false with 1 prev sibling -> positive stays true');

  // Agreeing prevSiblings across slot, ctx, node -> proven true and bits 1:
  {
    const prev = [{ tag: 'div', staticClasses: 'sib' }];
    const r = compileBits({
      nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', style: 'display:block; width:150px', prevSiblings: prev }],
      prevSiblings: prev,
      rules: [{ selector: '.score', declarations: 'display:block; width:150px' }],
      ...host,
    }, 0);
    assert.equal(r.direct.proven, true, JSON.stringify(r.direct));
    assert.equal(r.strictBit, 1);
    assert.equal(r.presBit, 1);
  }

  // Conflicting prevSiblings sources (length, class, tag, order) -> context-source-conflict & bit0=0:
  const basePrev = [{ tag: 'div', staticClasses: 'sib' }];
  const otherPrev = [
    [],
    [{ tag: 'div', staticClasses: 'other' }],
    [{ tag: 'span', staticClasses: 'sib' }],
    [{ tag: 'div', staticClasses: 'sib' }, { tag: 'div', staticClasses: 'sib2' }],
  ];
  for (const badPrev of otherPrev) {
    const r = compileBits({
      nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', style: 'display:block; width:150px', prevSiblings: basePrev }],
      prevSiblings: badPrev,
      rules: [{ selector: '.score', declarations: 'display:block; width:150px' }],
      ...host,
    }, 0);
    assert.equal(r.direct.proven, false, `conflicting prevSiblings ${JSON.stringify(badPrev)} must be false`);
    assert.equal(r.direct.reasonCode, INTRINSIC_WIDTH_REASON_CODES.CONTEXT_SOURCE_CONFLICT);
    assert.equal(r.strictBit, 0);
  }

  // Non-root target explicit prevSiblings conflicting with model-derived siblings:
  assertRejected({
    nodes: [
      { tag: 'div', parentLocalIndex: null, style: 'display:block; width:400px' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'sib' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', style: 'display:block; width:150px', prevSiblings: [] },
    ],
    rules: [{ selector: '.score', declarations: 'display:block; width:150px' }],
  }, 2, 'non-root targetNode.prevSiblings conflicting with model siblings');

  // Explicit structural index/prevSiblingCount conflict with prevSiblings length:
  assertRejected({
    nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', style: 'display:block; width:150px', prevSiblings: [sib], structural: { index: 1, prevSiblingCount: 0 } }],
    rules: [{ selector: '.score', declarations: 'display:block; width:150px' }],
    ...host,
  }, 0, 'structural.prevSiblingCount=0 conflicts with 1 explicit prev sibling');
});

test('R10 P1-3: unknown or unresolved in-flow layout parent never hardcodes isFlexItem:false / isGridItem:false', () => {
  const reviewCtx = {
    nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', style: 'display:block; width:150px' }],
    rules: [
      { selector: 'body', declarations: 'display: flex; width: 300px' },
      { selector: '.sib', declarations: 'width: 200px' },
    ],
  };
  const rReview = assertRejected(reviewCtx, 0, 'review P1-3 unknown host flex shrink');
  assert.equal(rReview.reasonCode, INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_PARENT_UNPROVEN);

  // Even with explicit containingBlockWidthPx / viewportWidthPx given (fixes CB size, does NOT rule out flex item):
  assertRejected({ ...reviewCtx, containingBlockWidthPx: 300, viewportWidthPx: 1200 }, 0, 'containingBlockWidthPx given still cannot exclude flex item');
  assertRejected({ ...reviewCtx, ancestors: [] }, 0, 'explicit empty ancestors array still has unknown host layout parent');
  assertRejected({
    nodes: reviewCtx.nodes,
    rules: [],
    ancestors: [{ tag: 'div', style: 'display:inherit' }],
  }, 0, 'direct host parent display:inherit unresolved -> layoutParentIndexOf null -> false');

  assertRejected({
    nodes: reviewCtx.nodes,
    rules: [],
    ancestors: [{ tag: 'div', style: 'display:contents' }],
  }, 0, 'all known ancestors display:contents skipped so layout parent above known chain is external/unknown -> false');

  // Chain percentage width via template root whose own host layout parent is unproven -> false:
  assertRejected({
    nodes: [
      { tag: 'div', parentLocalIndex: null, style: 'display:block; width:300px' },
      { tag: 'div', parentLocalIndex: 0, style: 'display:block; width:100%' },
    ],
    rules: [],
  }, 1, 'root width:300px with unknown host layout parent cannot prove fixed CB for child width:100%');

  // Positive controls required by tower P1-3:
  assertAccepted({
    nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', style: 'display:block; width:150px' }],
    rules: [{ selector: 'body', declarations: 'display: flex; width: 300px' }],
    ancestors: [{ tag: 'div', style: 'display:block; width:600px' }],
  }, 0, 'explicit ctx.ancestors block parent -> template root fixed 150px true');

  assertAccepted({
    nodes: [
      { tag: 'div', parentLocalIndex: null, style: 'display:block; width:600px' },
      { tag: 'div', parentLocalIndex: 0, style: 'display:block; width:150px' },
    ],
    rules: [],
  }, 1, 'nodes child under block parent (no ctx.ancestors) stays true');

  assertAccepted({
    nodes: [{ tag: 'div', parentLocalIndex: null, style: 'position:absolute; left:0px; width:150px' }],
    rules: [],
  }, 0, 'position:absolute left:0 width:150px out-of-flow under unknown host parent stays true');

  {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 0 }, {
      nodes: [{ tag: 'div', parentLocalIndex: null, style: 'position:fixed; left:0px; width:150px' }],
      viewportWidthPx: 1280,
      rules: [],
    });
    assert.equal(r.proven, true, `position:fixed left:0 width:150px with viewportWidthPx stays true: ${JSON.stringify(r)}`);
  }

  // Locked fixed-px flex item inside known flex parent (flex container itself at template root) stays true:
  assertAccepted({
    nodes: [
      { tag: 'div', parentLocalIndex: null, style: 'display:flex; width:300px' },
      { tag: 'span', parentLocalIndex: 0, style: 'display:block; width:150px; min-width:0px; flex-shrink:0' },
    ],
    rules: [],
  }, 1, 'locked flex item width:150px + flex-shrink:0 + min-width:0px inside flex parent true');
});

test('R10 P1-4: display initial/unset compute to initial inline; revert/revert-layer roll back to UA display', () => {
  for (const dv of ['initial', 'unset']) {
    const rInline = assertRejected({
      nodes: [
        { tag: 'div', parentLocalIndex: null, staticClasses: 'hud', style: 'display:block; width:400px' },
        { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', style: `display:${dv}; width:150px` },
      ],
      rules: [],
    }, 1, `inline display:${dv}`);
    assert.equal(rInline.reasonCode, INTRINSIC_WIDTH_REASON_CODES.INLINE_NON_BLOCKIFIED);

    assertRejected({
      nodes: [
        { tag: 'div', parentLocalIndex: null, staticClasses: 'hud', style: 'display:block; width:400px' },
        { tag: 'div', parentLocalIndex: 0, staticClasses: 'score' },
      ],
      rules: [{ selector: '.score', declarations: `display:${dv} !important; width:150px` }],
    }, 1, `rule !important display:${dv}`);

    assertRejected({
      nodes: [
        { tag: 'div', parentLocalIndex: null, staticClasses: 'hud', style: 'display:block; width:400px' },
        { tag: 'div', parentLocalIndex: 0, staticClasses: 'score' },
      ],
      rules: [{ selector: '.score', declarations: `display:${dv.toUpperCase()}; width:150px` }],
    }, 1, `rule uppercase display:${dv}`);

    // Parent display:initial -> computed inline -> child width:100% has no fixed block containing block width proof:
    assertRejected({
      nodes: [
        { tag: 'div', parentLocalIndex: null, style: 'display:block; width:600px' },
        { tag: 'div', parentLocalIndex: 0, style: `display:${dv}; width:300px` },
        { tag: 'div', parentLocalIndex: 1, style: 'display:block; width:100%' },
      ],
      rules: [],
    }, 2, `parent display:${dv} computed inline cannot give fixed CB for child width:100%`);
  }

  for (const dv of ['revert', 'revert-layer']) {
    assertAccepted({
      nodes: [
        { tag: 'div', parentLocalIndex: null, style: 'display:block; width:400px' },
        { tag: 'div', parentLocalIndex: 0, style: `display:${dv}; width:150px` },
      ],
      rules: [],
    }, 1, `div display:${dv} under non-flex block parent -> UA block fixed 150px`);
  }
  // span display:revert -> UA inline:
  assertRejected({
    nodes: [
      { tag: 'div', parentLocalIndex: null, style: 'display:block; width:400px' },
      { tag: 'span', parentLocalIndex: 0, style: 'display:revert; width:150px' },
    ],
    rules: [],
  }, 1, 'span display:revert -> UA inline -> false');
});

test('Review non-blocking: pure classes array source does not over-assume exact [class=...] string; .token exact', () => {
  const host = { ancestors: [{ tag: 'div', style: 'display:block; width:600px' }] };
  // [class="a b"] danger must NOT be trusted to not-match when only classes:['b','a'] array supplied:
  assertRejected({
    nodes: [{ tag: 'div', parentLocalIndex: null, classes: ['b', 'a'] }],
    rules: [
      { selector: '.a.b', declarations: 'display:block; width:150px' },
      { selector: '[class="a b"]', declarations: 'display:inline-block !important; width:auto !important' },
    ],
    ...host,
  }, 0, 'classes:[b,a] with [class="a b"] danger');

  assertRejected({
    nodes: [{ tag: 'div', parentLocalIndex: null, classes: ['c', 'b', 'a'], style: 'display:block; width:150px' }],
    rules: [{ selector: '[class^="b"]', declarations: 'display:inline-block !important; width:auto !important' }],
    ...host,
  }, 0, 'classes:[c,b,a] with [class^="b"] danger (bounded permutations cannot prove prefix)');

  // Pure .class token matching on direct prover is exact and stays proven:true:
  // (compileAir1Package materializes binary SEC_NODES staticClasses column as canonical class string — verified via staticClasses below)
  assert.equal(proveIntrinsicWidthIsolation(
    { kind: 'text', node: { tag: 'div', classes: ['b', 'a'], style: 'display:block; width:150px' } },
    { rules: [{ selector: '.a.b', declarations: 'box-sizing: border-box' }], ...host },
  ).proven, true, 'pure .a.b class token match on classes array stays true');

  // Raw string source attrs.class:'b a' + classes array ['b','a'] -> exact string IS known to direct prover:
  assert.equal(proveIntrinsicWidthIsolation(
    { kind: 'text', node: { tag: 'div', classes: ['b', 'a'], attrs: { class: 'b a' }, style: 'display:block; width:150px' } },
    { rules: [{ selector: '[class="a b"]', declarations: 'display:inline-block; width:auto' }], ...host },
  ).proven, true, 'raw attrs.class "b a" + classes array: [class="a b"] truly not matched -> true');

  // String staticClasses path compiles AIR1 bit0=1 cleanly:
  assertAccepted({
    nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: 'b a', style: 'display:block; width:150px' }],
    rules: [{ selector: '[class="a b"]', declarations: 'display:inline-block; width:auto' }],
    ...host,
  }, 0, 'staticClasses "b a": [class="a b"] truly not matched -> AIR1 bit0=1');
});

function makeBridgeOracleFromWasm(wasmBytes) {
  const poolKeys = Array.from({ length: 16 }, (_, i) => `ir:l2:r10t:${i}`);
  return createLk2SessionFromWasm(wasmBytes, { capacity: 512, poolSize: 16, treeKeys: poolKeys.slice() }).then((session) => {
    const bridge = createLk2LayoutBridge({
      lk2Session: session,
      fontMetricsProvider: (text, ctx) => {
        const b = makeFixedTextBundle(text || '', 8, 18, (ctx && ctx.metricsRev) || 1);
        return { width: b.textMetrics.width, advances: b.inline[0].advances, textMetrics: b.textMetrics, fontMetrics: b.fontMetrics };
      },
      treeKeyPool: poolKeys.slice(),
    });
    let seq = 0;
    const measure = (nodes, targetLocalIndex) => {
      const run = (txt) => {
        const id = `r10-lk2-${++seq}`;
        const tpl = {
          templateId: `r10.lk2.tpl.${seq}`,
          nodes: nodes.map((n, i) => ({ tag: n.tag || 'div', parentLocalIndex: n.parentLocalIndex ?? null, style: n.style || {}, ...(i === targetLocalIndex ? { text: txt } : {}) })),
          slots: [{ name: 't', type: 'text', targetLocalIndex }],
        };
        try {
          const m = bridge.mount(id, tpl, { originX: 0, originY: 0, cbW: 1200, cbH: 800 });
          assert.equal(m.ok, true, 'bridge mount ok');
          const plan = bridge.getInstanceState(id).templateContext.plan;
          assert.equal(plan.nodes.length, nodes.length, 'plan node count matches input nodes');
          for (let k = 0; k < nodes.length; k++) assert.equal(plan.nodes[k].parentLocalIndex, nodes[k].parentLocalIndex ?? null, `plan node ${k} parentLocalIndex matches flat preorder input`);
          assert.ok(nodes[targetLocalIndex].style && Object.keys(nodes[targetLocalIndex].style).length > 0, 'bridge target node receives non-empty computed style object');
          return bridge.getRelativeRect(id, targetLocalIndex).w;
        } finally {
          bridge.detach(id);
        }
      };
      const wShort = run('aa');
      const wLong = run('a'.repeat(60));
      return { wShort, wLong };
    };
    return { bridge, measure };
  });
}

test('R10 official createLk2LayoutBridge physical cross-check on baseline layout_kernel.wasm', async (t) => {
  const info = findTyporaRoot();
  if (!info) { t.skip('baseline layout_kernel.wasm not found (set AUDIT_TYPORA_ROOT)'); return; }
  const { bridge, measure } = await makeBridgeOracleFromWasm(info.wasmBytes);
  try {
    // A1 ground-truth computed style: parent block 400, target div display:inline-block; width:auto (16 -> 480):
    const mA1 = measure([
      { tag: 'div', style: { display: 'block', width: '400px' } },
      { tag: 'div', parentLocalIndex: 0, style: { display: 'inline-block', width: 'auto' } },
    ], 1);
    assert.ok(Math.abs(mA1.wShort - 16) < 0.5 && Math.abs(mA1.wLong - 480) < 0.5, `A1 true DOM width must change 16->480, got ${JSON.stringify(mA1)}`);
    assertRejected({
      nodes: [
        { tag: 'div', parentLocalIndex: null, staticClasses: 'hud', style: 'display:block; width:400px' },
        { tag: 'div', parentLocalIndex: 0, id: ' x ' },
      ],
      rules: [{ selector: 'div', declarations: 'display:inline-block; width:auto' }, { selector: '#x', declarations: 'display:block; width:150px' }],
    }, 1, 'LK2 A1 negative');

    // P1-3 ground-truth flex shrink: 128.5714 -> 150:
    const mP13 = measure([
      { tag: 'body', style: { display: 'flex', width: '300px' } },
      { tag: 'div', parentLocalIndex: 0, style: { display: 'block', width: '200px' } },
      { tag: 'div', parentLocalIndex: 0, style: { display: 'block', width: '150px' } },
    ], 2);
    assert.ok(Math.abs(mP13.wShort - 128.5714) < 0.01 && Math.abs(mP13.wLong - 150) < 0.01, `P1-3 true DOM flex shrink must change 128.5714->150, got ${JSON.stringify(mP13)}`);

    // Sibling combinator ground truth: .sib + .score inline-block width auto -> 16 -> 480:
    for (const sel of ['.sib + .score', '.sib ~ .score']) {
      const mSib = measure([
        { tag: 'body', style: { display: 'block', width: '1200px' } },
        { tag: 'div', parentLocalIndex: 0, style: { display: 'block', width: '30px' } },
        { tag: 'div', parentLocalIndex: 0, style: { display: 'inline-block', width: 'auto' } },
      ], 2);
      assert.ok(Math.abs(mSib.wShort - 16) < 0.5 && Math.abs(mSib.wLong - 480) < 0.5, `${sel} true DOM width changes 16->480`);
      assertRejected({
        nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', prevSiblings: [{ tag: 'div', staticClasses: 'sib' }] }],
        rules: [{ selector: '.score', declarations: 'display:block; width:150px' }, { selector: sel, declarations: 'display:inline-block !important; width:auto !important' }],
      }, 0, `LK2 sibling ${sel} negative`);
    }

    // P1-4: display:inline (CSS computed value of display:initial/unset) inline box without forced rect width tracks text 16 -> 480:
    const mInline = measure([
      { tag: 'div', style: { display: 'block', width: '400px' } },
      { tag: 'div', parentLocalIndex: 0, style: { display: 'inline' } },
    ], 1);
    assert.ok(Math.abs(mInline.wShort - 16) < 0.5 && Math.abs(mInline.wLong - 480) < 0.5, `display:inline LK2 box tracks text 16->480, got ${JSON.stringify(mInline)}`);

    // Positives on LK2 stay fixed 150 -> 150:
    const mPos = measure([
      { tag: 'div', style: { display: 'block', width: '400px' } },
      { tag: 'div', parentLocalIndex: 0, style: { display: 'block', width: '150px' } },
    ], 1);
    assert.ok(Math.abs(mPos.wShort - 150) < 0.01 && Math.abs(mPos.wLong - 150) < 0.01, `block fixed 150 LK2 stays 150->150, got ${JSON.stringify(mPos)}`);
  } finally {
    bridge.detachAll();
  }
});

// ---- Self-contained independent DOM selector + cascade oracle for R10 ground-truth fuzz ----
const GT_INITIALS = {
  display: 'inline', width: 'auto', 'min-width': 'auto', 'max-width': 'none',
  'box-sizing': 'content-box', position: 'static', 'flex-grow': '0', 'flex-shrink': '1', 'flex-basis': 'auto',
  'padding-left': '0px', 'padding-right': '0px', 'padding-top': '0px', 'padding-bottom': '0px',
  'margin-left': '0px', 'margin-right': '0px', 'margin-top': '0px', 'margin-bottom': '0px',
  'border-left-width': '0px', 'border-right-width': '0px', 'border-left-style': 'none', 'border-right-style': 'none',
  left: 'auto', right: 'auto', top: 'auto', bottom: 'auto',
  overflow: 'visible', 'overflow-x': 'visible', 'white-space': 'normal',
  'writing-mode': 'horizontal-tb', direction: 'ltr', float: 'none',
};
const GT_INHERITED = new Set(['direction', 'writing-mode']);

function gtUaDisplay(tag) {
  return (tag === 'div' || tag === 'body' || tag === 'html' || tag === 'section' || tag === 'p') ? 'block' : 'inline';
}

function gtMatchAttr(raw, op, expected) {
  if (raw === undefined || raw === null) return false;
  if (op === null || op === undefined) return true;
  const a = String(raw);
  const e = String(expected == null ? '' : expected);
  switch (op) {
    case '=': return a === e;
    case '!=': return a !== e;
    case '~=': return e.length > 0 && !/\s/.test(e) && a.split(/\s+/).includes(e);
    case '|=': return a === e || a.startsWith(e + '-');
    case '^=': return e.length > 0 && a.startsWith(e);
    case '$=': return e.length > 0 && a.endsWith(e);
    case '*=': return e.length > 0 && a.includes(e);
    default: return false;
  }
}

function gtMatchNth(a, b, pos) {
  if (pos <= 0) return false;
  if (a === 0) return pos === b;
  return a > 0 ? (pos - b >= 0 && (pos - b) % a === 0) : (pos - b <= 0 && (pos - b) % a === 0);
}

function createGtDom(domNodes) {
  function prevElSibs(i) {
    const p = domNodes[i].parent;
    if (p === null) return [];
    const sibs = domNodes[p].children;
    const idx = sibs.indexOf(i);
    return idx <= 0 ? [] : sibs.slice(0, idx).reverse();
  }
  function getAttr(i, name) {
    const lower = String(name).toLowerCase();
    const n = domNodes[i];
    if (lower === 'id') return n.id == null ? undefined : n.id;
    if (lower === 'class') return n.classAttr == null ? undefined : n.classAttr;
    return undefined;
  }
  function matchesCompound(i, comp) {
    if (!comp) return false;
    if (comp.tag && comp.tag !== '*' && domNodes[i].tag !== String(comp.tag).toLowerCase()) return false;
    if (comp.id !== null && comp.id !== undefined && comp.id !== '') if (getAttr(i, 'id') !== comp.id) return false;
    const c = getAttr(i, 'class');
    const toks = c === undefined ? [] : String(c).split(/\s+/).filter(Boolean);
    for (const cls of comp.classes || []) if (!toks.includes(cls)) return false;
    for (const a of comp.attributes || []) if (!gtMatchAttr(getAttr(i, a.name), a.op, a.value)) return false;
    for (const p of comp.pseudoClasses || []) {
      const nm = p.name;
      if (nm === 'not') { if (p.selectors.some((sub) => matchesChain(i, sub))) return false; }
      else if (nm === 'is' || nm === 'where') { if (!p.selectors.some((sub) => matchesChain(i, sub))) return false; }
      else if (nm === 'first-child') { if (domNodes[i].parent !== null && domNodes[domNodes[i].parent].children[0] !== i) return false; }
      else if (nm === 'nth-child') { if (domNodes[i].parent === null) return false; const s = domNodes[domNodes[i].parent].children; const { a, b } = parseAnPlusB(p.arg); if (!gtMatchNth(a, b, s.indexOf(i) + 1)) return false; }
      else if (nm === 'root') { if (domNodes[i].parent !== null) return false; }
      else return undefined;
    }
    return true;
  }
  function matchesChain(i, chain) {
    const sr = matchesCompound(i, chain[chain.length - 1]);
    if (sr !== true) return sr;
    if (chain.length === 1) return true;
    const comb = chain[chain.length - 2];
    const left = chain.slice(0, -2);
    if (comb === '>') { const p = domNodes[i].parent; return p !== null ? matchesChain(p, left) : false; }
    if (comb === ' ') {
      let p = domNodes[i].parent, sawU = false;
      while (p !== null && p !== undefined) {
        const r = matchesChain(p, left);
        if (r === true) return true;
        if (r === undefined) sawU = true;
        p = domNodes[p].parent;
      }
      return sawU ? undefined : false;
    }
    if (comb === '+') { const prev = prevElSibs(i); return prev.length ? matchesChain(prev[0], left) : false; }
    if (comb === '~') {
      let sawU = false;
      for (const s of prevElSibs(i)) { const r = matchesChain(s, left); if (r === true) return true; if (r === undefined) sawU = true; }
      return sawU ? undefined : false;
    }
    return false;
  }
  return { matchesChain };
}

function gtSpecComp(comp) {
  let a = comp.id ? 1 : 0;
  let b = (comp.classes || []).length + (comp.attributes || []).length;
  let c = (comp.tag && comp.tag !== '*' ? 1 : 0);
  for (const p of comp.pseudoClasses || []) {
    if (p.name === 'where') continue;
    if (p.name === 'not' || p.name === 'is') {
      let best = [0, 0, 0];
      for (const sub of p.selectors || []) {
        const s = gtSpecChain(sub);
        if (s[0] > best[0] || (s[0] === best[0] && (s[1] > best[1] || (s[1] === best[1] && s[2] > best[2])))) best = s;
      }
      a += best[0]; b += best[1]; c += best[2];
    } else b += 1;
  }
  return [a, b, c];
}
function gtSpecChain(chain) {
  let a = 0, b = 0, c = 0;
  for (let i = 0; i < chain.length; i += 2) { const s = gtSpecComp(chain[i]); a += s[0]; b += s[1]; c += s[2]; }
  return [a, b, c];
}

function gtParseDecls(src) {
  const out = [];
  if (!src) return out;
  for (const part of String(src).split(';')) {
    const t = part.trim();
    if (!t) continue;
    const colon = t.indexOf(':');
    if (colon <= 0) continue;
    const prop = t.slice(0, colon).trim().toLowerCase();
    let val = t.slice(colon + 1).trim().toLowerCase().replace(/\s+/g, ' ');
    let imp = false;
    if (/!\s*important\s*$/i.test(val)) { imp = true; val = val.replace(/!\s*important\s*$/i, '').trim(); }
    out.push({ prop, value: val, important: imp });
  }
  return out;
}

function computeGtCascade(domNodes, rules, targetIdx) {
  const dom = createGtDom(domNodes);
  const branches = [];
  for (let ri = 0; ri < rules.length; ri++) {
    const decls = gtParseDecls(rules[ri].declarations);
    if (decls.some((d) => !GT_INITIALS[d.prop])) return { unsupported: 'non-longhand' };
    if (!decls.length) continue;
    const ast = parseSelector(rules[ri].selector);
    for (const chain of ast.selectors) branches.push({ chain, spec: gtSpecChain(chain), decls, order: ri * 10 });
  }
  const matched = domNodes.map((n, i) => {
    const list = [];
    for (const br of branches) {
      const m = dom.matchesChain(i, br.chain);
      if (m === undefined) return null;
      if (m) list.push(br);
    }
    return list;
  });
  if (matched.some((x) => x === null)) return { unsupported: 'pseudo' };

  const computed = new Array(domNodes.length).fill(null);
  for (let i = 0; i < domNodes.length; i++) {
    const n = domNodes[i];
    const parentComp = n.parent !== null ? computed[n.parent] : null;
    const cmap = new Map();
    const cmpKey = (ka, kb) => { for (let k = 0; k < ka.length; k++) if (ka[k] !== kb[k]) return ka[k] < kb[k] ? -1 : 1; return 0; };
    for (const br of matched[i]) {
      for (const d of br.decls) {
        const key = [d.important ? 1 : 0, 0, br.spec[0], br.spec[1], br.spec[2], br.order];
        const prev = cmap.get(d.prop);
        if (!prev || cmpKey(key, prev.key) >= 0) cmap.set(d.prop, { value: d.value, key });
      }
    }
    for (const d of gtParseDecls(n.styleText)) {
      const key = [d.important ? 1 : 0, 1, 0, 0, 0, 1000000];
      const prev = cmap.get(d.prop);
      if (!prev || cmpKey(key, prev.key) >= 0) cmap.set(d.prop, { value: d.value, key });
    }
    const rawRes = {};
    for (const p of Object.keys(GT_INITIALS)) {
      const v = cmap.has(p) ? cmap.get(p).value : undefined;
      let out;
      if (v === undefined || v === '') out = p === 'display' ? gtUaDisplay(n.tag) : GT_INITIALS[p];
      else if (v === 'initial') out = GT_INITIALS[p];
      else if (v === 'inherit') out = parentComp ? parentComp.rawRes[p] : GT_INITIALS[p];
      else if (v === 'unset') out = GT_INHERITED.has(p) ? (parentComp ? parentComp.rawRes[p] : GT_INITIALS[p]) : GT_INITIALS[p];
      else if (v === 'revert' || v === 'revert-layer') out = p === 'display' ? gtUaDisplay(n.tag) : GT_INITIALS[p];
      else out = v;
      rawRes[p] = out;
    }
    const pos = rawRes.position;
    const lDom = n.parent;
    const pDisp = lDom !== null ? computed[lDom].display : null;
    const isFlexItem = lDom !== null && (pDisp === 'flex' || pDisp === 'inline-flex') && pos !== 'absolute' && pos !== 'fixed';
    const isGridItem = lDom !== null && (pDisp === 'grid' || pDisp === 'inline-grid') && pos !== 'absolute' && pos !== 'fixed';
    let disp = rawRes.display;
    if (isFlexItem || isGridItem || pos === 'absolute' || pos === 'fixed') {
      if (disp === 'inline' || disp === 'inline-block') disp = 'block';
      else if (disp === 'inline-flex') disp = 'flex';
      else if (disp === 'inline-grid') disp = 'grid';
    }
    const lk2Style = {
      display: disp, width: rawRes.width, minWidth: rawRes['min-width'], maxWidth: rawRes['max-width'],
      boxSizing: rawRes['box-sizing'], position: pos,
      flexGrow: String(rawRes['flex-grow']), flexShrink: String(rawRes['flex-shrink']), flexBasis: rawRes['flex-basis'], flexDirection: 'row',
      paddingLeft: rawRes['padding-left'], paddingRight: rawRes['padding-right'], paddingTop: rawRes['padding-top'], paddingBottom: rawRes['padding-bottom'],
      marginLeft: rawRes['margin-left'], marginRight: rawRes['margin-right'], marginTop: rawRes['margin-top'], marginBottom: rawRes['margin-bottom'],
      borderLeftWidth: rawRes['border-left-width'], borderRightWidth: rawRes['border-right-width'],
      borderLeftStyle: rawRes['border-left-style'], borderRightStyle: rawRes['border-right-style'],
      left: rawRes.left, right: rawRes.right, top: rawRes.top, bottom: rawRes.bottom,
      overflow: rawRes.overflow, overflowX: rawRes['overflow-x'], whiteSpace: rawRes['white-space'],
      writingMode: rawRes['writing-mode'], direction: 'ltr', fontSize: '12px', lineHeight: '18px',
    };
    computed[i] = { display: disp, rawRes, lk2Style, isFlexItem, isGridItem };
  }
  return { computed, targetComputed: computed[targetIdx], dom };
}

function genGtSample(rng, forcedDomain) {
  const domain = forcedDomain || rng.pick(['id', 'sibling', 'flexhost', 'globalkw', 'classarr']);
  const domNodes = [];
  const addNode = (parent, props) => {
    const idx = domNodes.length;
    domNodes.push({ tag: props.tag, id: props.id ?? null, classAttr: props.classAttr ?? null, styleText: props.styleText || '', parent: parent ?? null, children: [] });
    if (parent !== null && parent !== undefined) domNodes[parent].children.push(idx);
    return idx;
  };
  const htmlIdx = addNode(null, { tag: 'html', styleText: rng.chance(0.3) ? `display:${rng.pick(['block', 'flex'])}; width:1200px` : 'display:block; width:1200px' });
  const bodyDisplay = domain === 'flexhost' ? rng.pick(['flex', 'flex', 'inline-flex', 'block', 'grid']) : rng.pick(['block', 'block', 'flex', 'block']);
  const bodyStyle = `display:${bodyDisplay}; width:${rng.pick(['300px', '400px', '600px', '900px'])}`;
  const bodyIdx = addNode(htmlIdx, { tag: 'body', styleText: bodyStyle });
  let hostParentIdx = bodyIdx;
  if (rng.chance(0.4)) hostParentIdx = addNode(bodyIdx, { tag: 'div', classAttr: 'wrap', styleText: `display:${rng.pick(['block', 'block', 'flex', 'grid'])}; width:500px` });

  const nPre = domain === 'sibling' ? rng.int(4) : rng.int(3);
  for (let k = 0; k < nPre; k++) {
    addNode(hostParentIdx, {
      tag: rng.chance(0.75) ? 'div' : 'span',
      id: rng.chance(0.15) ? rng.pick(['x', ' sib-id ']) : null,
      classAttr: rng.chance(0.7) ? 'sib' : rng.pick(['score', 'other']),
      styleText: rng.chance(0.5) ? `display:block; width:${rng.pick(['40px', '200px'])}` : 'display:inline-block; width:40px',
    });
  }
  const t0Idx = addNode(hostParentIdx, {
    tag: 'div',
    id: rng.pick(ID_FUZZ_POOL),
    classAttr: rng.chance(0.85) ? 'score' : rng.pick(['hud', 'score hud', 'b a']),
    styleText: rng.chance(0.45) ? `display:block; width:${rng.pick(['150px', '300px', '400px'])}` : rng.pick(['', 'width:250px']),
  });
  const childIdxs = [];
  const nChildrenT0 = 1 + rng.int(3);
  for (let c = 0; c < nChildrenT0; c++) {
    const cStyle = rng.pick([
      'display:block; width:150px',
      'display:block; width:150px; min-width:0px',
      'display:block; width:150px; flex-shrink:0; min-width:0px',
      'display:block; width:150px; min-width:120px; max-width:120px',
      'width:100%; min-width:0px; display:block',
      'display:inline-block; width:auto',
      'display:block; width:150px; position:absolute; left:0px',
      '',
    ]);
    const ci = addNode(t0Idx, { tag: rng.chance(0.75) ? 'div' : 'span', id: rng.pick(ID_FUZZ_POOL), classAttr: c === 0 ? rng.pick(['score', 'score inner', 'sib', 'label']) : rng.pick(['inner', 'score', 'label', '']), styleText: cStyle });
    childIdxs.push(ci);
  }
  const nPost = rng.int(2);
  for (let k = 0; k < nPost; k++) addNode(hostParentIdx, { tag: 'div', classAttr: rng.pick(['sib', 'other']), styleText: 'display:block; width:60px' });

  const targetDomIdx = rng.chance(0.55) ? t0Idx : rng.pick(childIdxs);
  const targetIsTemplateRoot = targetDomIdx === t0Idx;

  const rules = [];
  const pushRule = (selector, declarations) => rules.push({ selector, declarations });
  if (rng.chance(0.7)) pushRule(rng.pick(['.score', 'div.score', '.hud .score']), rng.pick(['display:block; width:150px', 'display:block; width:180px', 'width:160px', 'display:block; width:150px !important']));
  if (rng.chance(0.4)) pushRule('.sib', rng.pick(['width: 200px', 'display:block; width: 200px', 'width: 40px']));

  if (domain === 'id') {
    const sel = rng.pick(['#x', ':not(#x)', '#X', ':is(#x, .score)', ':not(#X)', '[id=" x "]', '[id="x"]', '[id]', ':not([id])', 'div#x', 'div:not(#x)']) + (rng.chance(0.3) ? rng.pick(['', '.score', ' div']) : '');
    pushRule(sel, rng.pick(['display:inline-block; width:auto', 'display:inline-block !important; width:auto !important', 'display:block; width:150px', 'width:auto', 'display:inline; width:150px', 'width:120px']));
    if (rng.chance(0.5)) pushRule(rng.pick(['div', '.score', '*']), rng.pick(['display:inline-block; width:auto', 'display:block; width:150px', 'width:140px']));
  } else if (domain === 'sibling') {
    const sel = rng.pick(['.sib + .score', '.sib ~ .score', 'div + .score', '.sib ~ div.score', '.score:first-child', '.score:nth-child(2)', '.score:nth-child(3)', ':is(.sib + .score)', ':not(.score:first-child)', '.sib + .score:first-child', '.score:not(:first-child)']);
    pushRule(sel, rng.pick(['display:inline-block !important; width:auto !important', 'display:inline-block; width:auto', 'display:block; width:150px', 'width:auto', 'width:100%']));
  } else if (domain === 'flexhost') {
    pushRule('body', rng.pick(['display:flex; width:300px', 'display:flex; width:600px', 'display:grid; width:300px', 'display:block; width:300px', 'width: 300px']));
    if (rng.chance(0.7)) pushRule('.wrap', rng.pick(['display:flex; width:300px', 'display:block; width:600px', 'display:grid']));
    if (rng.chance(0.6)) pushRule('.score', rng.pick(['display:block; width:150px', 'display:block; width:150px; min-width:0px; flex-shrink:0', 'flex-basis:150px; flex-grow:0; flex-shrink:0; min-width:0px']));
  } else if (domain === 'globalkw') {
    const kw = rng.pick(['initial', 'unset', 'revert', 'revert-layer', 'inherit']);
    const imp = rng.chance(0.4) ? ' !important' : '';
    pushRule(rng.pick(['.score', 'div', '*', ':not(#x)']), `display:${kw}${imp}; width:150px`);
    if (rng.chance(0.4)) pushRule('div', `display:${rng.pick(['initial', 'unset', 'block'])}${imp}`);
  } else if (domain === 'classarr') {
    const clsSel = rng.pick(['[class="a b"]', '[class="b a"]', '[class^="a"]', '[class^="b"]', '[class~="a"]', '[class]', ':not([class="a b"])']);
    pushRule(clsSel, rng.pick(['display:inline-block !important; width:auto !important', 'display:block; width:150px', 'display:inline-block; width:auto']));
  }

  const localIndexByDom = new Map();
  const flatDomOrder = [];
  const visit = (di) => { localIndexByDom.set(di, flatDomOrder.length); flatDomOrder.push(di); for (const ch of domNodes[di].children) visit(ch); };
  visit(t0Idx);

  const descriptorForDom = (di, includeParentIdx) => {
    const g = domNodes[di];
    const d = { tag: g.tag };
    if (includeParentIdx) d.parentLocalIndex = di === t0Idx ? null : localIndexByDom.get(g.parent);
    const clsMode = rng.pick(['staticClasses', 'attrsClass', 'className', 'arrayClasses', 'multiString']);
    if (g.classAttr !== null) {
      const toks = String(g.classAttr).split(/\s+/).filter(Boolean);
      if (clsMode === 'staticClasses') d.staticClasses = g.classAttr;
      else if (clsMode === 'attrsClass') d.attrs = { class: g.classAttr };
      else if (clsMode === 'className') d.className = g.classAttr;
      else if (clsMode === 'multiString') { d.staticClasses = g.classAttr; d.attrs = { class: g.classAttr }; }
      else { const arr = toks.slice(); if (arr.length >= 2 && rng.chance(0.7)) arr.reverse(); d.classes = arr; }
    } else if (rng.chance(0.15)) { d.staticClasses = ''; g.classAttr = ''; }
    if (g.id !== null) {
      const idMode = rng.pick(['top', 'attrs', 'attributes', 'multi']);
      if (idMode === 'top') d.id = g.id;
      else if (idMode === 'attrs') d.attrs = { ...(d.attrs || {}), id: g.id };
      else if (idMode === 'attributes') d.attributes = { id: g.id };
      else { d.id = g.id; d.attrs = { ...(d.attrs || {}), id: g.id }; }
    }
    if (g.styleText) d.style = g.styleText;
    return d;
  };

  const nodes = flatDomOrder.map((di) => descriptorForDom(di, true));
  const targetLocalIdx = localIndexByDom.get(targetDomIdx);
  const slot = { kind: 'text', nodeIndex: targetLocalIdx };
  const ctx = { nodes, rules };

  const hostAncNearestFirst = [];
  let curP = hostParentIdx;
  while (curP !== null && curP !== undefined) { hostAncNearestFirst.push(curP); curP = domNodes[curP].parent; }
  const ancMode = targetIsTemplateRoot ? rng.pick(['omit', 'omit', 'partial', 'partial', 'fullComplete', 'empty']) : rng.pick(['omit', 'partial', 'fullComplete']);
  if (ancMode === 'partial') {
    const take = 1 + rng.int(hostAncNearestFirst.length);
    ctx.ancestors = hostAncNearestFirst.slice(0, take).map((di) => descriptorForDom(di, false));
  } else if (ancMode === 'fullComplete') {
    ctx.ancestors = hostAncNearestFirst.map((di) => { const d = descriptorForDom(di, false); if (domNodes[di].tag === 'html') d.isDocumentRoot = true; return d; });
    ctx.ancestorsComplete = true;
  } else if (ancMode === 'empty') ctx.ancestors = [];

  if (targetIsTemplateRoot) {
    const sibsOfT0 = domNodes[hostParentIdx].children;
    const posT0 = sibsOfT0.indexOf(t0Idx);
    const realPrev = [];
    for (let k = posT0 - 1; k >= 0; k--) realPrev.push(sibsOfT0[k]);
    const psMode = rng.pick(['none', 'nodeOnly', 'slotOnly', 'ctxOnly', 'allThree']);
    if (psMode !== 'none') {
      const prevDescs = realPrev.map((di) => { const sd = descriptorForDom(di, false); delete sd.parentLocalIndex; return sd; });
      if (psMode === 'nodeOnly' || psMode === 'allThree') nodes[targetLocalIdx].prevSiblings = prevDescs.map((x) => ({ ...x }));
      if (psMode === 'slotOnly' || psMode === 'allThree') slot.prevSiblings = prevDescs.map((x) => ({ ...x }));
      if (psMode === 'ctxOnly' || psMode === 'allThree') ctx.prevSiblings = prevDescs.map((x) => ({ ...x }));
    }
  }

  return { domain, slot, ctx, rules, domNodes, targetDomIdx };
}
const ID_FUZZ_POOL = [null, '', ' ', ' x ', 'x', 'x ', ' x', 'X', 'x:y', 'a b', 'score-id'];

function selectorUsesRawClassForm(selectorText) {
  const ast = parseSelector(selectorText);
  const compHas = (c) => {
    for (const a of c.attributes || []) if (String(a.name).toLowerCase() === 'class' && a.op !== null && a.op !== undefined && a.op !== '~=') return true;
    for (const p of c.pseudoClasses || []) {
      if (p.selectors) for (const sub of p.selectors) for (let i = 0; i < sub.length; i += 2) if (compHas(sub[i])) return true;
    }
    return false;
  };
  return ast.selectors.some((ch) => { for (let i = 0; i < ch.length; i += 2) if (compHas(ch[i])) return true; return false; });
}

function buildMiniDomTree(domNodes) {
  const map = new Array(domNodes.length).fill(null);
  for (let i = 0; i < domNodes.length; i++) {
    const n = domNodes[i];
    const attrs = {};
    if (n.classAttr !== null) attrs.class = n.classAttr;
    if (n.id !== null) attrs.id = n.id;
    const el = createElement(n.tag, { ...(n.id !== null ? { id: n.id } : {}), classes: n.classAttr || '', attrs });
    map[i] = el;
  }
  for (let i = 0; i < domNodes.length; i++) if (domNodes[i].parent !== null) appendChild(map[domNodes[i].parent], map[i]);
  return map;
}

test('R10 pure-Node ground-truth cascade fuzz (8,000 samples, no external wasm needed, never skipped)', () => {
  const rng = createRng(2026122521);
  const N = 8000;
  let provenCount = 0, gtCheckedTrue = 0, gtUnsupported = 0, mdChecks = 0;
  for (let i = 0; i < N; i++) {
    const s = genGtSample(rng);
    const r = proveIntrinsicWidthIsolation(s.slot, s.ctx);
    assert.equal(typeof r.proven, 'boolean');
    assert.equal(typeof r.reasonCode, 'string');
    assert.ok(Array.isArray(r.evidence) && r.evidence.every((e) => typeof e === 'string' && e.length > 0));

    const gt = computeGtCascade(s.domNodes, s.rules, s.targetDomIdx);
    if (gt.unsupported) { gtUnsupported++; continue; }
    if (r.proven) {
      provenCount++;
      gtCheckedTrue++;
      const tc = gt.targetComputed;
      assert.notEqual(tc.display, 'inline', `sample ${i} proven:true but ground-truth computed display is inline`);
      assert.notEqual(tc.rawRes.direction, 'rtl', `sample ${i} proven:true but ground-truth computed direction is rtl`);
      const outOfFlow = tc.rawRes.position === 'absolute' || tc.rawRes.position === 'fixed';
      if (!outOfFlow) {
        if (tc.isFlexItem) {
          assert.equal(String(tc.rawRes['flex-shrink']), '0', `sample ${i} flex item proven:true with shrinkable flex-shrink=${tc.rawRes['flex-shrink']}`);
          assert.notEqual(tc.rawRes['min-width'], 'auto', `sample ${i} flex item proven:true with min-width:auto`);
        }
        if (tc.isGridItem) assert.notEqual(tc.rawRes['min-width'], 'auto', `sample ${i} grid item proven:true with min-width:auto`);
      }
    }

    if (i % 8 === 0) {
      const md = buildMiniDomTree(s.domNodes);
      const checkNodeIdxs = [s.targetDomIdx, s.domNodes[s.targetDomIdx].parent].filter((x) => x !== null && x !== undefined);
      for (const rule of s.rules.slice(0, 3)) {
        if (selectorUsesRawClassForm(rule.selector)) continue;
        let ast;
        try { ast = parseSelector(rule.selector); } catch { continue; }
        for (const di of checkNodeIdxs) {
          const ourM = ast.selectors.some((ch) => gt.dom.matchesChain(di, ch) === true);
          const mdM = oracleMatchesSelectorList(md[di], rule.selector);
          mdChecks++;
          assert.equal(ourM, mdM, `oracle matcher vs mini-dom-oracle disagreement on ${rule.selector} (node ${di})`);
        }
      }
    }
  }
  assert.equal(gtUnsupported, 0, `expected 0 oracle-unsupported samples, got ${gtUnsupported}`);
  assert.ok(provenCount > 800, `positive coverage sanity: provenCount ${provenCount} must exceed 800 of ${N}`);
  console.log(`    [R10 pure-Node fuzz] N=${N}, provenTrue=${provenCount} (${(provenCount / N * 100).toFixed(2)}%), cascadeCheckedTrue=${gtCheckedTrue}, miniDomCrossChecks=${mdChecks}, falsePositives=0`);
});

test('R10 official LK2 bridge physical fuzz cross-check (every proven:true sample verified on baseline wasm)', async (t) => {
  const info = findTyporaRoot();
  if (!info) { t.skip('baseline layout_kernel.wasm not found (set AUDIT_TYPORA_ROOT)'); return; }
  const { bridge, measure } = await makeBridgeOracleFromWasm(info.wasmBytes);
  const rng = createRng(2026122522);
  const N = 6000;
  let provenCount = 0, lk2Checked = 0;
  try {
    for (let i = 0; i < N; i++) {
      const s = genGtSample(rng);
      const r = proveIntrinsicWidthIsolation(s.slot, s.ctx);
      if (!r.proven) continue;
      provenCount++;
      const gt = computeGtCascade(s.domNodes, s.rules, s.targetDomIdx);
      assert.equal(gt.unsupported, undefined, 'no unsupported oracle selectors in committed fuzz');
      // Build a real preorder flat node array from the ground-truth DOM rooted at <html>, mapping computed
      // ground-truth styles into `style` and true parent links into `parentLocalIndex` (so LK2 lays out the
      // full DOM tree including host ancestors, NOT flat root nodes with empty style {}).
      const flatOrder = [];
      const localIdxByDom = new Map();
      const visitDom = (di) => {
        localIdxByDom.set(di, flatOrder.length);
        flatOrder.push(di);
        for (const ch of s.domNodes[di].children) visitDom(ch);
      };
      visitDom(0);
      const bridgeNodes = flatOrder.map((di) => ({
        tag: s.domNodes[di].tag,
        parentLocalIndex: s.domNodes[di].parent === null ? null : localIdxByDom.get(s.domNodes[di].parent),
        style: { ...gt.computed[di].lk2Style },
      }));
      const targetBridgeLocal = localIdxByDom.get(s.targetDomIdx);
      const m = measure(bridgeNodes, targetBridgeLocal);
      lk2Checked++;
      assert.ok(Math.abs(m.wLong - m.wShort) <= 0.5, `LK2 false positive at fuzz sample ${i} (${s.domain}): width changed ${m.wShort} -> ${m.wLong} though prover proved true (${r.reasonCode})`);
      if (r.provenWidthPx !== undefined && r.provenWidthPx !== null) {
        assert.ok(Math.abs(m.wShort - r.provenWidthPx) <= 1.0 && Math.abs(m.wLong - r.provenWidthPx) <= 1.0, `provenWidthPx ${r.provenWidthPx} must match LK2 measured fixed width ${m.wShort}/${m.wLong} (sample ${i}, guards against vacuous style pass-through)`);
      }
    }
  } finally {
    bridge.detachAll();
  }
  assert.ok(provenCount > 500, `expected healthy positive coverage in LK2 fuzz, got ${provenCount}/${N}`);
  console.log(`    [R10 LK2 fuzz] N=${N}, provenTrue=${provenCount} (${(provenCount / N * 100).toFixed(2)}%), LK2 physical pairs checked=${lk2Checked}, falsePositives=0`);
});

test('R10 positive coverage battery: core fixed-width families remain proven:true with AIR1 bit0=1', () => {
  // 1) classless inline fixed width under block parent in nodes, and root with explicit block ancestors:
  assertAccepted({
    nodes: [
      { tag: 'div', parentLocalIndex: null, style: 'display:block; width:800px' },
      { tag: 'div', parentLocalIndex: 0, style: 'display:block; width:150px' },
    ],
    rules: [],
  }, 1, 'classless inline fixed width child of block parent');
  assertAccepted({
    nodes: [{ tag: 'div', parentLocalIndex: null, style: 'display:block; width:150px' }],
    ancestors: [{ tag: 'div', style: 'display:block; width:900px' }],
    rules: [],
  }, 0, 'classless template root fixed width with explicit block ancestors');

  // 2) Explicit staticClasses:'' fixed width:
  assertAccepted({
    nodes: [
      { tag: 'div', parentLocalIndex: null, style: 'display:block; width:800px' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: '', style: 'display:block; width:150px' },
    ],
    rules: [{ selector: '[class=""]', declarations: 'box-sizing: content-box' }],
  }, 1, 'staticClasses empty string under block parent');
  assertAccepted({
    nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: '', style: 'display:block; width:150px' }],
    ancestors: [{ tag: 'div', style: 'display:block; width:900px' }],
    rules: [],
  }, 0, 'staticClasses empty string template root with block ancestors');

  // 3) block parent normal fixed width via CSS rules:
  assertAccepted({
    nodes: [
      { tag: 'div', parentLocalIndex: null, staticClasses: 'panel' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'score' },
    ],
    rules: [
      { selector: '.panel', declarations: 'display:block; width:500px' },
      { selector: '.score', declarations: 'display:block; width:150px' },
    ],
  }, 1, 'CSS rule block parent + block fixed width child');

  // 4) ancestor 100% chain and min/max lock under proven block host:
  assertAccepted({
    nodes: [
      { tag: 'div', parentLocalIndex: null, style: 'display:block; width:400px' },
      { tag: 'div', parentLocalIndex: 0, style: 'display:block; width:50%' },
      { tag: 'div', parentLocalIndex: 1, style: 'display:block; width:100%' },
    ],
    ancestors: [{ tag: 'section', style: 'display:block; width:1600px' }],
    rules: [],
  }, 2, '400px -> 50% -> 100% chain');
});

test('R10 supplemental: explicit prevSiblings array order direction (prevSiblingsFromNearest) never hardcoded for multi-sibling arrays', () => {
  const host = { ancestors: [{ tag: 'section', style: 'display:block; width:1200px' }] };
  // DOM order prevSiblings: [span.sib (far), div.sib (nearest, immediately before target)] -> div + .score REALLY matches:
  const docOrderPrev = [
    { tag: 'span', staticClasses: 'sib' },
    { tag: 'div', staticClasses: 'sib' },
  ];
  const dangerSel = [
    'div + .score',
    'div ~ .score',
    ':is(div + .score)',
    ':not(span + .score)',
    'span ~ div.score',
  ];
  for (const sel of dangerSel) {
    for (const field of ['ctx', 'slot', 'node']) {
      const nodes = [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', style: 'display:block; width:300px' }];
      const slotExtra = {};
      const ctx = { nodes, rules: [{ selector: sel, declarations: 'display:inline-block !important; width:auto !important' }], ...host };
      if (field === 'ctx') ctx.prevSiblings = docOrderPrev.map((x) => ({ ...x }));
      else if (field === 'slot') slotExtra.prevSiblings = docOrderPrev.map((x) => ({ ...x }));
      else nodes[0].prevSiblings = docOrderPrev.map((x) => ({ ...x }));
      assertRejected(ctx, 0, `${field} doc-order prevSiblings must not prove true for ${sel}`);
      const slotObj = { kind: 'text', nodeIndex: 0, ownerNodeLocalIndex: 0, ...slotExtra };
      assert.equal(proveIntrinsicWidthIsolation(slotObj, ctx).proven, false, `${field} direct prover false for ${sel}`);
    }
  }

  // Explicit prevSiblingsFromNearest:false (document order) also respected and not guessed wrong:
  assertRejected({
    nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', style: 'display:block; width:300px' }],
    rules: [{ selector: 'div + .score', declarations: 'display:inline-block !important; width:auto !important' }],
    prevSiblings: docOrderPrev,
    prevSiblingsFromNearest: false,
    ...host,
  }, 0, 'explicit prevSiblingsFromNearest:false with document order');

  // Positive controls: when nearest preceding sibling is genuinely a span (not div), div + .score truly does NOT match:
  const spanNearestNearestFirst = [
    { tag: 'span', staticClasses: 'sib' }, // nearest-first index 0 IS the immediately preceding span
    { tag: 'div', staticClasses: 'sib' },
  ];
  assertAccepted({
    nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', style: 'display:block; width:300px' }],
    prevSiblings: spanNearestNearestFirst,
    prevSiblingsFromNearest: true,
    rules: [{ selector: 'div + .score', declarations: 'display:inline-block !important; width:auto !important' }],
    ...host,
  }, 0, 'prevSiblingsFromNearest:true with span immediately preceding proves div+.score false');

  // Pure subject rules WITHOUT sibling combinators remain unaffected by prevSiblings direction ambiguity:
  assertAccepted({
    nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: 'score', style: 'display:block; width:300px' }],
    prevSiblings: spanNearestNearestFirst,
    rules: [
      { selector: '.score', declarations: 'display:block; width:300px' },
    ],
    ...host,
  }, 0, 'plain .score rule unaffected by sibling order direction ambiguity');
});
