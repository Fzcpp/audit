import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  INTRINSIC_WIDTH_PROOF_POLICIES,
  INTRINSIC_WIDTH_PROOF_VERSION,
  INTRINSIC_WIDTH_REASON_CODES,
  SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION,
  SEC_SLOTS,
  compileAir1Package,
  compileAir1PackageWithIntrinsicProof,
  proveIntrinsicWidthIsolation,
  proveTemplatesIntrinsicWidth,
  verifyCompiledPackage,
} from '../../tools/compiler/compile-templates.mjs';
import {
  compileM0aReportToAir1,
  loadM0aReport,
  DEFAULT_M0A_REPORT_PATH,
} from '../../tools/compiler/from-m0a.mjs';
import {
  openContainer,
} from '../../src/ir/container.mjs';
import {
  openTemplateDescriptors,
  validatePackage,
} from '../../src/ir-loader/load-template.mjs';
import { decodeIntrinsicWidthIsolation } from '../../src/ir-loader/patch-codec.mjs';
import { validateAir1Bytes } from '../../src/package-validator/validate-bundle.mjs';
import { SHORTHAND_CHILDREN_MAP as PROVER_SHORTHAND_CHILDREN_MAP, parseDeclarations } from '../../tools/compiler/intrinsic-width-proof.mjs';
import { parseSelector } from '../../tools/css-state-compiler/selector-ast.mjs';
import { INTRINSIC_WIDTH_PROOF_VERSION as PROVER_VERSION } from '../../tools/compiler/intrinsic-width-proof.mjs';
import { compileM0aReportToAir1 as compileM0aR4 } from '../../tools/compiler/from-m0a.mjs';
import { createLk2Session, createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import {
  createElement,
  appendChild,
  oracleMatchesSelectorList,
  createRng,
} from '../css-state-compiler/mini-dom-oracle.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');

function getMainCheckoutRoot(auditDir) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(auditDir),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    return commonDir ? path.dirname(path.resolve(commonDir)) : null;
  } catch {
    return null;
  }
}

const MAIN_CHECKOUT_ROOT = getMainCheckoutRoot(AUDIT_DIR);

function findBaselineWasmForLk2() {
  const envRoot = process.env.AUDIT_TYPORA_ROOT || path.resolve(AUDIT_DIR, '..', 'typora-wt-audit');
  const candidates = [
    path.join(envRoot, 'layout-kernel', 'dist', 'layout_kernel.wasm'),
    path.join(AUDIT_DIR, '..', 'typora-wt-audit', 'layout-kernel', 'dist', 'layout_kernel.wasm'),
    MAIN_CHECKOUT_ROOT && path.join(MAIN_CHECKOUT_ROOT, 'typora-wt-audit', 'layout-kernel', 'dist', 'layout_kernel.wasm'),
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch {}
  }
  return null;
}

function baseTemplateWithNodes(extraSlots = [], extraNodes = []) {
  const nodes = [
    { tag: 'div', parentLocalIndex: null, staticClasses: 'root', childStartIndex: 1, childCount: 1 },
    ...extraNodes,
  ];
  // Ensure node[1] exists as parent for node[0]'s children unless extraNodes provided.
  return { nodes, extraSlots };
}

test('static prover: fixed px block width proven true and compiled AIR1 slotFlags bit0 round-trips via M27 openTemplateDescriptors', () => {
  const templates = [{
    templateSourceId: 'test/hud-score',
    nodes: [
      { tag: 'div', parentLocalIndex: null, staticClasses: 'hud', childStartIndex: 1, childCount: 1 },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', childStartIndex: 1, childCount: 0 },
    ],
    slots: [
      { name: 'scoreText', kind: 'text', byteOffset: 0, targetType: 'f32', ownerNodeLocalIndex: 1 },
      { name: 'bar', kind: 'progress', byteOffset: 4, targetType: 'f32', ownerNodeLocalIndex: 1 },
    ],
  }];
  const styleRules = [
    { selector: '.hud', declarations: 'width: 400px; display: block; white-space: nowrap; overflow: hidden;' },
    { selector: '.hud .score', declarations: { width: '150px', display: 'block', 'white-space': 'nowrap', overflow: 'hidden' } },
  ];

  // Direct prover API:
  const direct = proveIntrinsicWidthIsolation(templates[0].slots[0], { rules: styleRules, nodes: templates[0].nodes });
  assert.equal(direct.proven, true);
  assert.equal(direct.reasonCode, 'fixed-px-block-width');
  assert.ok(Array.isArray(direct.evidence) && direct.evidence.length > 0);

  // Non-text slot never proven:
  const nonText = proveIntrinsicWidthIsolation(templates[0].slots[1], { rules: styleRules, nodes: templates[0].nodes });
  assert.equal(nonText.proven, false);
  assert.equal(nonText.reasonCode, INTRINSIC_WIDTH_REASON_CODES.NOT_TEXT_SLOT);

  // Default off: no auto inference, byte-identical to baseline input.
  const baselineAb = compileAir1Package({ templates });
  assert.equal(baselineAb.intrinsicProofs, undefined, 'proof metadata not attached when proof not enabled');
  const baselineDescs = openTemplateDescriptors(baselineAb);
  assert.equal(baselineDescs[0].slots[0].slotFlags & SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION, 0);

  // Opt-in via intrinsicWidthProof: true:
  const input = { templates, styleRules, intrinsicWidthProof: true };
  const snapshotBefore = JSON.stringify(input);
  const ab = compileAir1Package(input);
  assert.equal(JSON.stringify(input), snapshotBefore, 'compiler must not mutate caller input when proving');
  assert.ok(ab instanceof ArrayBuffer);
  assert.ok(Array.isArray(ab.intrinsicProofs), 'non-enumerable intrinsicProofs audit array attached');
  assert.equal(ab.intrinsicProofs.length, 1);
  assert.equal(ab.intrinsicProofs[0].proven, true);
  assert.equal(ab.intrinsicProofs[0].appliedIntrinsicWidthIsolation, true);
  assert.equal(ab.intrinsicProofSummary.provenCount, 1);
  assert.equal(ab.intrinsicProofSummary.textSlotCount, 1);

  // Byte layout unchanged in section set/count; slotFlags bit0 written in SEC_SLOTS.
  const container = openContainer(ab);
  const slotsU32 = container.viewU32(container.sectionByType(SEC_SLOTS).index);
  assert.equal(slotsU32[4] & SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION, SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION, 'SEC_SLOTS word 4 slotFlags bit0 set');
  assert.equal(slotsU32[8 + 4] & SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION, 0, 'non-text progress slot never gets bit0 from proof');

  // End-to-end M27 loader read-back:
  const descs = openTemplateDescriptors(ab);
  assert.equal(descs[0].slots[0].slotFlags & 1, 1);
  assert.equal(descs[0].slots[0].intrinsicWidthIsolation, true);
  assert.equal(descs[0].slots[0].flags & 1, 1);
  assert.equal(descs[0].slots[1].intrinsicWidthIsolation, false);
  assert.equal(decodeIntrinsicWidthIsolation(descs[0].slots[0].slotFlags), true);

  // M27 validatePackage and M67 validateAir1Bytes package checks pass:
  assert.equal(validatePackage(ab).valid, true);
  const m67 = validateAir1Bytes(ab, { expectedSchemaHash: false, allowSyntheticSlotOffsets: true });
  assert.equal(m67.ok, true, `M67 validateAir1Bytes must pass: ${JSON.stringify(m67.errors)}`);
  assert.equal(verifyCompiledPackage(ab).valid, true);
  // Byte-for-byte deterministic on repeat with proof enabled:
  const ab2 = compileAir1Package({ templates, styleRules, intrinsicWidthProof: true });
  assert.deepEqual(new Uint8Array(ab), new Uint8Array(ab2));
});

test('static prover: flex item min-width:auto trap and flex:0 0 / min-width:0 + flex-shrink:0 lock rules', () => {
  const slot = { type: 'text', nodeIndex: 1 };
  const flexNodesOnlyWidth = [
    { tag: 'div', parentLocalIndex: null, style: 'display:flex; width:300px;' },
    { tag: 'span', parentLocalIndex: 0, style: 'display:block; width:150px;' },
  ];
  // 1) Only width:150px on flex item: min-width:auto -> proven false even with shrink:0 (auto min content can enlarge):
  const r1 = proveIntrinsicWidthIsolation(slot, { nodes: flexNodesOnlyWidth });
  assert.equal(r1.proven, false);
  assert.equal(r1.reasonCode, 'flex-item-auto-min-width');

  // Also when flex-shrink is explicitly 0 but min-width still auto -> still false!
  const r1b = proveIntrinsicWidthIsolation(slot, {
    rules: [{ selector: '.it', style: 'width:150px; flex-shrink:0;' }],
    nodes: [
      { tag: 'div', staticClasses: 'row', style: 'display:flex; width:300px;' },
      { tag: 'div', staticClasses: 'it', parentLocalIndex: 0 },
    ],
  });
  assert.equal(r1b.proven, false);
  assert.equal(r1b.reasonCode, 'flex-item-auto-min-width');

  // And default flex-shrink:1 with min-width:0 -> shrinkable -> false with flex-item-shrinkable:
  const r1c = proveIntrinsicWidthIsolation(slot, {
    nodes: [
      { tag: 'div', style: 'display:flex; width:300px;' },
      { tag: 'span', parentLocalIndex: 0, style: 'width:150px; min-width:0px;' },
    ],
  });
  assert.equal(r1c.proven, false);
  assert.equal(r1c.reasonCode, 'flex-item-shrinkable');

  // 2) Adding min-width:0px AND flex-shrink:0 -> proven true:
  const lockedNodes = [
    { tag: 'div', style: 'display:flex; width:300px;' },
    { tag: 'span', parentLocalIndex: 0, style: 'display:block; width:150px; min-width:0px; flex-shrink:0;' },
  ];
  const r2 = proveIntrinsicWidthIsolation(slot, { nodes: lockedNodes });
  assert.equal(r2.proven, true);
  assert.equal(r2.reasonCode, 'flex-fixed-px-width-locked');
  assert.equal(r2.provenWidthPx, 150);

  // 3) flex: 0 0 150px + min-width:0px -> proven true with flex-fixed-basis-min-zero; without min-width:0 -> false:
  const r3 = proveIntrinsicWidthIsolation(slot, {
    nodes: [
      { tag: 'div', style: 'display:flex; width:300px;' },
      { tag: 'span', parentLocalIndex: 0, style: 'flex: 0 0 150px; min-width: 0px;' },
    ],
  });
  assert.equal(r3.proven, true);
  assert.equal(r3.reasonCode, 'flex-fixed-basis-min-zero');

  const r4 = proveIntrinsicWidthIsolation(slot, {
    nodes: [
      { tag: 'div', style: 'display:flex; width:300px;' },
      { tag: 'span', parentLocalIndex: 0, style: 'flex: 0 0 150px;' },
    ],
  });
  assert.equal(r4.proven, false);
  assert.equal(r4.reasonCode, 'flex-item-auto-min-width');

  // 4) Compile -> flag integration: flex item auto min-width slotFlags has no 0x01, locked slot gets 0x01.
  // Use flex-shrink:1 + min-width:0px so reasonCode is flex-item-shrinkable OR auto-min-width (both unproven):
  const unprovenTpl = [{
    templateSourceId: 'test/flex-unproven',
    nodes: flexNodesOnlyWidth,
    slots: [{ name: 'label', kind: 'text', byteOffset: 0, targetType: 'f32', ownerNodeLocalIndex: 1 }],
  }];
  const abBad = compileAir1Package({ templates: unprovenTpl, intrinsicWidthProof: true });
  const descBad = openTemplateDescriptors(abBad);
  assert.equal(descBad[0].slots[0].slotFlags & 1, 0, 'unproven flex item must not get 0x01');
  assert.equal(descBad[0].slots[0].intrinsicWidthIsolation, false);
  assert.equal(abBad.intrinsicProofs[0].proven, false);

  const provenTpl = [{
    ...unprovenTpl[0],
    nodes: lockedNodes,
  }];
  const abGood = compileAir1Package({ templates: provenTpl, intrinsicWidthProof: true });
  const descGood = openTemplateDescriptors(abGood);
  assert.equal(descGood[0].slots[0].slotFlags & 1, 1);
  assert.equal(descGood[0].slots[0].intrinsicWidthIsolation, true);
  assert.equal(abGood.intrinsicProofs[0].proven, true);
});

test('negative library: >= 26 conservative patterns all proven false (prevent text overlap from false-positive width isolation)', () => {
  const cases = [
    {
      label: 'width:auto on block',
      slot: { type: 'text', style: { display: 'block', width: 'auto' } },
      ctx: null,
      reasonCode: 'width-auto',
    },
    {
      label: 'inline-block shrink-to-fit width:auto',
      slot: { type: 'text', style: { display: 'inline-block', width: 'auto' } },
      ctx: null,
      reasonCode: 'shrink-to-fit',
    },
    {
      label: 'inline span with width:150px still shrink-wraps (UA display:inline)',
      slot: { type: 'text', tag: 'span', style: { width: '150px' } },
      ctx: null,
      reasonCode: 'inline-non-blockified',
    },
    {
      label: 'pure percentage width without fixed containing block',
      slot: { type: 'text', style: { display: 'block', width: '100%' } },
      ctx: { ancestors: [{ tag: 'div', style: 'width: auto;' }] },
      reasonCode: 'percentage-unproven-containing-block',
    },
    {
      label: 'percentage chain broken by middle width:auto ancestor',
      slot: { type: 'text', nodeIndex: 2, style: { display: 'block', width: '100%' } },
      ctx: {
        nodes: [
          { tag: 'div', style: 'width: 300px;' },
          { tag: 'div', parentLocalIndex: 0, style: 'width: auto;' },
          { tag: 'div', parentLocalIndex: 1, style: 'width: 100%;' },
        ],
      },
      reasonCode: 'percentage-unproven-containing-block',
    },
    {
      label: 'max-width smaller than width conflict',
      slot: { type: 'text', style: { display: 'block', width: '150px', maxWidth: '80px' } },
      ctx: null,
      reasonCode: 'max-width-less-than-width',
    },
    {
      label: 'display:contents has no own box',
      slot: { type: 'text', style: { display: 'contents', width: '150px' } },
      ctx: null,
      reasonCode: 'display-contents',
    },
    {
      label: 'width:min-content intrinsic keyword',
      slot: { type: 'text', style: { display: 'block', width: 'min-content' } },
      ctx: null,
      reasonCode: 'width-intrinsic-keyword',
    },
    {
      label: 'width:fit-content intrinsic keyword',
      slot: { type: 'text', style: { display: 'block', width: 'fit-content' } },
      ctx: null,
      reasonCode: 'width-intrinsic-keyword',
    },
    {
      label: 'width:max-content intrinsic keyword',
      slot: { type: 'text', style: { display: 'block', width: 'max-content' } },
      ctx: null,
      reasonCode: 'width-intrinsic-keyword',
    },
    {
      label: 'flex item width:150px min-width:auto (content min enlarges)',
      slot: { type: 'text', style: { width: '150px', minWidth: 'auto' } },
      ctx: { ancestors: [{ style: 'display:flex; width:500px;' }] },
      reasonCode: 'flex-item-auto-min-width',
    },
    {
      label: 'min-width:min-content overrides width',
      slot: { type: 'text', style: { display: 'block', width: '150px', minWidth: 'min-content' } },
      ctx: null,
      reasonCode: 'min-width-intrinsic-or-auto',
    },
    {
      label: 'display:none has no layout box',
      slot: { type: 'text', style: { display: 'none', width: '150px' } },
      ctx: null,
      reasonCode: 'display-none',
    },
    {
      label: 'unresolved var()/calc() width expression',
      slot: { type: 'text', style: { display: 'block', width: 'var(--slot-w, 150px)' } },
      ctx: null,
      reasonCode: 'unproven-value-in-effect',
    },
    {
      label: 'unresolved calc() width expression',
      slot: { type: 'text', style: { display: 'block', width: 'calc(100px + 2px)' } },
      ctx: null,
      reasonCode: 'unproven-value-in-effect',
    },
    {
      label: 'em unit width depends on font metrics',
      slot: { type: 'text', style: { display: 'block', width: '10em' } },
      ctx: null,
      reasonCode: 'width-non-px-length',
    },
    {
      label: 'grid item with min-width:auto default content minimum',
      slot: { type: 'text', style: { width: '150px' } },
      ctx: { ancestors: [{ style: 'display:grid; width:600px;' }] },
      reasonCode: 'grid-item-auto-min-width',
    },
    {
      label: '@media conditional rule not statically resolved',
      slot: { type: 'text', staticClasses: 'score', style: 'display:block' },
      ctx: { cssText: '@media (min-width: 600px) { .score { width: 150px; } }' },
      reasonCode: 'conditional-css-unresolved',
    },
    {
      label: '::first-line pseudo-element rule targeting host must not set host width',
      slot: { type: 'text', staticClasses: 'score', style: 'display:block' },
      ctx: { cssText: '.score::first-line { width: 150px; }' },
      reasonCode: 'width-auto',
    },
    {
      label: ':empty selector matched on slot is content-dependent side effect',
      slot: { type: 'text', staticClasses: 'score', style: { display: 'block', width: '150px' }, structural: { hasChildren: false, hasText: false } },
      ctx: { rules: [{ selector: '.score:empty', declarations: 'width: 150px;' }] },
      reasonCode: 'runtime-pseudo-state-width-rule',
    },
    {
      label: 'vertical writing-mode swaps axes',
      slot: { type: 'text', style: { display: 'block', width: '150px', writingMode: 'vertical-rl' } },
      ctx: null,
      reasonCode: 'writing-mode-vertical',
    },
    {
      label: 'flex item flex-grow:1 stretches into leftover space affected by sibling text',
      slot: { type: 'text', style: { width: '150px', minWidth: '0px', flexShrink: 0, flexGrow: 1 } },
      ctx: { ancestors: [{ style: 'display:flex; width:500px;' }] },
      reasonCode: 'flex-item-unproven-flex',
    },
    {
      label: 'table-cell participates in auto table column sizing (content min-width expands column)',
      slot: { type: 'text', style: { display: 'table-cell', width: '150px' } },
      ctx: null,
      reasonCode: 'display-unproven-type',
    },
    {
      label: 'display:table with default table-layout:auto widens with content',
      slot: { type: 'text', style: { display: 'table', width: '150px' } },
      ctx: null,
      reasonCode: 'shrink-to-fit',
    },
    {
      label: 'width:auto on absolutely positioned shrink-to-fit box',
      slot: { type: 'text', style: { position: 'absolute', left: '10px', width: 'auto' } },
      ctx: { containingBlockWidthPx: 400 },
      reasonCode: 'shrink-to-fit',
    },
    {
      label: 'strict requireNoWrap rejects white-space:normal width lock',
      slot: { type: 'text', style: { display: 'block', width: '150px' } },
      ctx: null,
      options: { requireNoWrap: true },
      reasonCode: 'white-space-wrap-unfixed-line-count',
    },
    {
      label: 'requireOverflowClip rejects overflow-x:visible without containment',
      slot: { type: 'text', style: { display: 'block', width: '150px', overflow: 'visible' } },
      ctx: null,
      options: { requireOverflowClip: true },
      reasonCode: 'overflow-visible-no-contain',
    },
  ];
  assert.ok(cases.length >= 25, `negative library has ${cases.length} cases (>=25)`);
  for (const c of cases) {
    const r = proveIntrinsicWidthIsolation(c.slot, c.ctx, c.options || {});
    assert.equal(r.proven, false, `${c.label}: expected proven=false, got ${JSON.stringify(r)}`);
    assert.equal(r.reasonCode, c.reasonCode, `${c.label}: reasonCode mismatch (${r.evidence.join('; ')})`);
    assert.ok(Array.isArray(r.evidence) && r.evidence.length >= 1 && r.evidence.every((e) => typeof e === 'string' && e.length > 0), `${c.label}: structured evidence strings`);
  }
});

test('positive composition: ancestor 100% chain, min=max px lock, box-sizing:border-box, CSS cascade specificity and !important', () => {
  // 1) Ancestor 100% chain: 400px root -> 50% middle (200px) -> 100% target.
  const chain = proveIntrinsicWidthIsolation(
    { type: 'text', nodeIndex: 2, style: { display: 'block', overflow: 'hidden' } },
    {
      nodes: [
        { tag: 'div', style: 'width: 400px;' },
        { tag: 'div', parentLocalIndex: 0, style: 'width: 50%;' },
        { tag: 'div', parentLocalIndex: 1, style: 'width: 100%;' },
      ],
      ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }],
    },
  );
  assert.equal(chain.proven, true);
  assert.equal(chain.reasonCode, 'ancestor-100-percent-chain');

  // 1b) Same chain via explicit ancestors array (nearest-first):
  const chainExplicit = proveIntrinsicWidthIsolation(
    { type: 'text', style: { width: '100%', display: 'block' } },
    { ancestors: [{ tag: 'div', style: 'width: 50%' }, { tag: 'div', style: 'width: 300px' }, { tag: 'section', style: 'display:block; width: 1600px' }] },
  );
  assert.equal(chainExplicit.proven, true);
  assert.equal(chainExplicit.reasonCode, 'ancestor-100-percent-chain');

  // 2) min-width === max-width identical px lock with width:auto:
  const lock = proveIntrinsicWidthIsolation(
    { type: 'text', style: { display: 'block', 'min-width': '120px', 'max-width': '120px', 'white-space': 'nowrap', overflow: 'hidden' } },
    { containingBlockWidthPx: 500, ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] },
  );
  assert.equal(lock.proven, true);
  assert.equal(lock.reasonCode, 'min-max-px-lock');
  assert.equal(lock.provenWidthPx, 120);

  // 3) box-sizing:border-box with fixed padding/border still has fixed border-box width:
  const borderBox = proveIntrinsicWidthIsolation(
    { type: 'text', style: { display: 'block', width: '160px', boxSizing: 'border-box', paddingLeft: '10px', paddingRight: '10px', border: '2px solid #000' } },
    { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] },
  );
  assert.equal(borderBox.proven, true);
  assert.equal(borderBox.provenWidthPx, 160);

  // 4) Cascade: specificity beats source order; !important beats normal inline; inline normal beats non-important rule.
  const specA = proveIntrinsicWidthIsolation(
    { type: 'text', staticClasses: 'score active', style: { display: 'block' } },
    {
      rules: [
        { selector: '.score', declarations: 'width: auto;' },
        { selector: '.score.active', declarations: 'width: 175px;' },
      ],
      ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }],
    },
  );
  assert.equal(specA.proven, true);
  assert.equal(specA.provenWidthPx, 175);

  const imp = proveIntrinsicWidthIsolation(
    { type: 'text', tag: 'div', style: 'width: 150px' },
    { rules: [{ selector: 'div', declarations: 'width: auto !important' }] },
  );
  assert.equal(imp.proven, false, 'stylesheet !important overrides normal inline width:150px');
  assert.equal(imp.reasonCode, 'width-auto');

  // 5) Specificity from selectors on ancestor chain: .hud > .score:nth-child(1) beats .score (static structural pseudo-class allowed).
  const ancRules = proveIntrinsicWidthIsolation(
    { type: 'text', nodeIndex: 1 },
    {
      nodes: [
        { tag: 'div', staticClasses: 'hud', parentLocalIndex: null },
        { tag: 'div', staticClasses: 'score', parentLocalIndex: 0 },
      ],
      rules: [
        { selector: '.hud', declarations: 'width: 320px' },
        { selector: '.score', declarations: 'width: auto' },
        { selector: '.hud > .score:nth-child(1)', declarations: 'width: 128px; overflow: hidden; white-space: nowrap' },
      ],
    },
  );
  assert.equal(ancRules.proven, true);
  assert.equal(ancRules.provenWidthPx, 128);
  // Per R2 P1-1 rule: any width-bearing :hover rule is conservatively rejected even if not currently hovered:
  assert.equal(proveIntrinsicWidthIsolation(
    { type: 'text', nodeIndex: 1 },
    {
      nodes: [
        { tag: 'div', staticClasses: 'hud', parentLocalIndex: null },
        { tag: 'div', staticClasses: 'score', parentLocalIndex: 0 },
      ],
      rules: [
        { selector: '.hud', declarations: 'width: 320px' },
        { selector: '.score', declarations: 'width: 128px' },
        { selector: '.score:hover', declarations: 'width: 999px' },
      ],
    },
  ).proven, false);

  // 6) display:contents ancestor is transparent to child's containing block chain (child still inside fixed 400px grandparent):
  const contentsAnc = proveIntrinsicWidthIsolation(
    { type: 'text', nodeIndex: 2 },
    {
      nodes: [
        { tag: 'div', style: 'width: 400px' },
        { tag: 'div', parentLocalIndex: 0, style: 'display: contents' },
        { tag: 'div', parentLocalIndex: 1, style: 'display: block; width: 100%; overflow: hidden; white-space: nowrap' },
      ],
      ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }],
    },
  );
  assert.equal(contentsAnc.proven, true);
  assert.equal(contentsAnc.reasonCode, 'ancestor-100-percent-chain');

  // Explicit styleContext.ancestors overrides node.parentLocalIndex links (e.g. cross-template wrapper context):
  const explicitOverNodes = proveIntrinsicWidthIsolation(
    { type: 'text', style: { display: 'block', width: '100%', overflow: 'hidden', whiteSpace: 'nowrap' } },
    {
      nodes: [{ tag: 'div', style: 'width: auto' }],
      ancestors: [{ tag: 'section', style: 'width: 260px' }, { tag: 'div', style: 'display:block; width: 1600px' }],
    },
  );
  assert.equal(explicitOverNodes.proven, true);
  assert.equal(explicitOverNodes.reasonCode, 'ancestor-100-percent-chain');

  // display:table with explicit table-layout:fixed + fixed px width is fixed (auto table-layout is rejected in negatives).
  const fixedTable = proveIntrinsicWidthIsolation(
    { type: 'text', style: { display: 'table', tableLayout: 'fixed', width: '200px' } },
    { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] },
  );
  assert.equal(fixedTable.proven, true);
  assert.equal(fixedTable.reasonCode, 'fixed-px-block-width');
});

test('compile-time options policies: default pass-through, preserve-explicit vs strict, non-text safety, and binary format invariance', () => {
  const mkInput = (extra) => ({
    templates: [{
      templateSourceId: 'test/policy',
      nodes: [
        { tag: 'div', parentLocalIndex: null, style: 'width: 400px' },
        { tag: 'div', parentLocalIndex: 0, style: 'display:block; width: 150px; white-space: nowrap; overflow: hidden' },
        { tag: 'div', parentLocalIndex: 0, style: 'display:block; width: auto' },
      ],
      slots: [
        { name: 'fixedSlot', kind: 'text', byteOffset: 0, targetType: 'f32', ownerNodeLocalIndex: 1 },
        { name: 'autoSlotExplicitTrue', kind: 'text', byteOffset: 4, targetType: 'f32', ownerNodeLocalIndex: 2, intrinsicWidthIsolation: true },
        { name: 'autoSlotDefault', kind: 'text', byteOffset: 8, targetType: 'f32', ownerNodeLocalIndex: 2 },
      ],
    }],
    ...extra,
  });

  // Default (proof not enabled): pass-through only explicit true on slot 1.
  const defaultAb = compileAir1Package(mkInput({}));
  const defaultSlots = openTemplateDescriptors(defaultAb)[0].slots;
  assert.deepEqual(defaultSlots.map((s) => s.slotFlags & 1), [0, 1, 0]);

  // preserve-explicit policy (default when intrinsicWidthProof === true):
  // proven=true sets 0x01 even when s.intrinsicWidthIsolation was undefined; proven=false does NOT clear explicit true.
  const preserveAb = compileAir1Package(mkInput({ intrinsicWidthProof: true }));
  const preserveDescs = openTemplateDescriptors(preserveAb);
  assert.deepEqual(preserveDescs[0].slots.map((s) => s.slotFlags & 1), [1, 1, 0]);
  assert.deepEqual(preserveDescs[0].slots.map((s) => s.intrinsicWidthIsolation), [true, true, false]);
  assert.equal(preserveAb.intrinsicProofs[0].proven, true);
  assert.equal(preserveAb.intrinsicProofs[1].proven, false);
  assert.equal(preserveAb.intrinsicProofs[1].appliedIntrinsicWidthIsolation, true);
  assert.equal(preserveAb.intrinsicProofSummary.policy, 'preserve-explicit');
  assert.equal(preserveAb.intrinsicProofSummary.provenCount, 1);
  assert.equal(preserveAb.intrinsicProofSummary.appliedFlagCount, 2);
  // Only text slots appear in intrinsicProofs:
  assert.ok(preserveAb.intrinsicProofs.every((p) => p.slotKind === undefined || typeof p.name === 'string'));

  // strict policy: proven=false clears bit0 even when explicitly requested (strongest overlap protection):
  const strictAb = compileAir1Package(mkInput({ intrinsicWidthProof: true, intrinsicWidthProofPolicy: 'strict' }));
  const strictDescs = openTemplateDescriptors(strictAb);
  assert.deepEqual(strictDescs[0].slots.map((s) => s.slotFlags & 1), [1, 0, 0]);
  assert.equal(strictAb.intrinsicProofSummary.appliedFlagCount, 1);
  assert.equal(strictAb.intrinsicProofs[1].proven, false);
  assert.equal(strictAb.intrinsicProofs[1].appliedIntrinsicWidthIsolation, false);

  // 'strict' shorthand:
  const strictShorthand = compileAir1Package(mkInput({ intrinsicWidthProof: 'strict' }));
  assert.deepEqual(openTemplateDescriptors(strictShorthand)[0].slots.map((s) => s.slotFlags & 1), [1, 0, 0]);

  // styleRules provided alone enables proof (unless intrinsicWidthProof === false):
  const viaStyleRules = compileAir1Package(mkInput({
    styleRules: [{ selector: '.fixed', style: 'width: 150px' }],
    styleContext: { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] },
    templates: [{
      templateSourceId: 'test/styleRules-only',
      nodes: [
        { tag: 'div', staticClasses: 'fixed' },
      ],
      slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'f32', staticClasses: 'fixed' }],
    }],
  }));
  assert.equal(openTemplateDescriptors(viaStyleRules)[0].slots[0].slotFlags & 1, 1);

  const explicitlyOffWithRules = compileAir1Package(mkInput({
    intrinsicWidthProof: false,
    styleRules: [{ selector: '.fixed', style: 'width: 150px' }],
    templates: [{
      templateSourceId: 'test/off',
      nodes: [{ tag: 'div', staticClasses: 'fixed' }],
      slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'f32', ownerNodeLocalIndex: 0 }],
    }],
  }));
  assert.equal(openTemplateDescriptors(explicitlyOffWithRules)[0].slots[0].slotFlags & 1, 0);
  assert.equal(explicitlyOffWithRules.intrinsicProofs, undefined);

  // Nested input.options.{ intrinsicWidthProof, intrinsicWidthProofPolicy } is accepted too:
  const nestedAb = compileAir1Package(mkInput({ options: { intrinsicWidthProof: true, intrinsicWidthProofPolicy: 'strict' } }));
  assert.deepEqual(openTemplateDescriptors(nestedAb)[0].slots.map((s) => s.slotFlags & 1), [1, 0, 0]);

  // Wrapper helper compileAir1PackageWithIntrinsicProof returns structured object:
  const wrapped = compileAir1PackageWithIntrinsicProof(mkInput({}));
  assert.ok(wrapped.arrayBuffer instanceof ArrayBuffer);
  assert.equal(wrapped.intrinsicProofs.length, 3);
  assert.equal(wrapped.intrinsicProofSummary.provenCount, 1);
  assert.deepEqual(openTemplateDescriptors(wrapped.arrayBuffer)[0].slots.map((s) => s.slotFlags & 1), [1, 1, 0]);

  // Binary format compatibility: proof on vs proof off with explicit bit produce IDENTICAL bytes.
  const explicitBitInput = mkInput({});
  explicitBitInput.templates[0].slots[0].intrinsicWidthIsolation = true;
  explicitBitInput.templates[0].slots[2].intrinsicWidthIsolation = true;
  const explicitBytes = new Uint8Array(compileAir1Package(explicitBitInput));
  const provenBytes = new Uint8Array(compileAir1Package(mkInput({
    intrinsicWidthProof: true,
    intrinsicWidthProofPolicy: 'preserve-explicit',
  })));
  // Slot 2 is unproven; make a matching explicit baseline where only proven slots get bit0:
  const explicitMatching = mkInput({});
  explicitMatching.templates[0].slots[0].intrinsicWidthIsolation = true;
  explicitMatching.templates[0].slots[1].intrinsicWidthIsolation = true;
  const explicitMatchingBytes = new Uint8Array(compileAir1Package(explicitMatching));
  assert.deepEqual(provenBytes, explicitMatchingBytes, 'proof-enabled package must be byte-identical to same-slotFlags AIR1 package');
  void explicitBytes;
});

test('from-m0a integration: default manifest byte-identical to committed artifact; opt-in proof metadata exposed in manifest', () => {
  const loaded = loadM0aReport(DEFAULT_M0A_REPORT_PATH);
  const def = compileM0aReportToAir1(loaded.report, { reportBytes: loaded.reportBytes });
  const diskManifest = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'compiled-ir', 'manifest.json'), 'utf8').replace(/\r\n?/g, '\n'));
  assert.deepEqual(def.manifest, diskManifest, 'default from-m0a manifest remains byte-identical to committed manifest (zero regression)');

  // M0a TextSlots have synthetic offsets (u32 targets); proving with rules still applies bit0 safely when proven:
  const proven = compileM0aReportToAir1(loaded.report, {
    reportBytes: loaded.reportBytes,
    intrinsicWidthProof: true,
    styleRules: [{ selector: '*', style: 'width: 120px; display: block;' }],
  });
  assert.ok(proven.manifest.intrinsicProofSummary, 'manifest exposes intrinsicProofSummary when enabled');
  assert.ok(proven.manifest.intrinsicProofSummary.games.length === 4);
  for (const gm of proven.manifest.games) {
    assert.ok(gm.intrinsicProofSummary);
    assert.ok(gm.templates.some((t) => Array.isArray(t.intrinsicWidthProofs) && t.intrinsicWidthProofs.length > 0));
  }
});

test('proveTemplatesIntrinsicWidth batch API returns per-template and flat proof arrays with summary counts', () => {
  const templates = [
    {
      templateSourceId: 'a',
      nodes: [{ tag: 'div', style: 'width: 200px; white-space: nowrap; overflow: hidden' }],
      slots: [
        { name: 't0', type: 'text', style: { display: 'block', width: '80px' } },
        { name: 'p0', type: 'progress' },
      ],
    },
    {
      templateSourceId: 'b',
      nodes: [{ tag: 'div', style: 'display: inline-block' }],
      slots: [
        { name: 't1', type: 'text', style: { display: 'inline-block' } },
      ],
    },
  ];
  const before = JSON.stringify(templates);
  const out = proveTemplatesIntrinsicWidth(templates, {
    rules: [{ selector: 'div', declarations: 'box-sizing: border-box' }],
    ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }],
  });
  assert.equal(JSON.stringify(templates), before, 'batch API does not mutate templates');
  assert.equal(out.version, INTRINSIC_WIDTH_PROOF_VERSION);
  assert.equal(out.summary.templateCount, 2);
  assert.equal(out.summary.slotCount, 3);
  assert.equal(out.summary.textSlotCount, 2);
  assert.equal(out.summary.provenCount, 1);
  assert.equal(out.summary.unprovenTextCount, 1);
  assert.equal(out.templates.length, 2);
  assert.equal(out.templates[0].proofs.length, 2);
  assert.equal(out.proofs.length, 3);
  assert.equal(out.proofs[0].proven, true);
  assert.equal(out.proofs[1].reasonCode, 'not-text-slot');
  assert.equal(out.proofs[2].reasonCode, 'shrink-to-fit');
});

test('intrinsic-width-proof module hygiene: browser-safe (no node:* imports), pure LF, zero dynamic-code markers, no caller mutation', () => {
  const srcPath = path.join(AUDIT_DIR, 'tools', 'compiler', 'intrinsic-width-proof.mjs');
  const raw = fs.readFileSync(srcPath, 'utf8');
  assert.equal(raw.includes('\r'), false, 'file uses pure LF line endings');
  assert.equal(/from\s+['"]node:/.test(raw), false, 'no node:* imports (browser-safe)');
  const evMarker = ['ev', 'al('].join('');
  const fnMarker = ['new ', 'Function'].join('');
  assert.equal(raw.includes(evMarker), false);
  assert.equal(raw.includes(fnMarker), false);

  const slot = { type: 'text', style: 'width: 100px', computedStyle: { display: 'block' }, ancestors: [{ style: 'width: 300px' }] };
  const snap = JSON.stringify(slot);
  const r1 = proveIntrinsicWidthIsolation(slot, { rules: [{ selector: 'div', style: 'width: 150px' }] });
  const r2 = proveIntrinsicWidthIsolation(slot, { rules: [{ selector: 'div', style: 'width: 150px' }] });
  assert.equal(JSON.stringify(slot), snap, 'input slot not mutated');
  assert.deepEqual(r1, r2, 'proof result is pure and deterministic');
});

test('R1 review P1-1 reproductions: flex-basis precedence, column flex-direction, grid auto tracks, slot.width, unitless non-px lengths', () => {
  // 1. flex: 0 0 content with width:150px -> flex-basis non-auto overrides width -> false.
  {
    const nodes = [
      { tag: 'div', style: 'display: flex; width: 400px' },
      { tag: 'div', parentLocalIndex: 0, style: 'width: 150px; flex: 0 0 content; min-width: 0px' },
    ];
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, { nodes });
    assert.equal(r.proven, false, `flex:0 0 content must be false, got ${JSON.stringify(r)}`);
  }

  // 1b. All intrinsic/percent flex-basis values override width:150px -> false.
  for (const basis of ['max-content', 'min-content', 'fit-content', '50%', 'auto']) {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
      nodes: [
        { tag: 'div', style: 'display: flex; width: 400px' },
        { tag: 'div', parentLocalIndex: 0, style: `width: 150px; flex-basis: ${basis}; flex-shrink: 0; flex-grow: 0; min-width: 0px` },
      ],
    });
    if (basis === 'auto') {
      // auto basis falls back to width:150px (with shrink:0 grow:0 min-width:0) -> allowed fixed px.
      assert.equal(r.proven, true, `auto flex-basis uses width:150px (should still be provable): ${JSON.stringify(r)}`);
    } else {
      assert.equal(r.proven, false, `flex-basis:${basis} must be false with width:150px, got ${r.reasonCode}`);
    }
  }

  // 1c. Single-token flex:150px shorthand expands to flex-grow:1 flex-shrink:1 flex-basis:150px -> false (grow=1, shrink=1).
  {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
      nodes: [
        { tag: 'div', style: 'display:flex; width: 400px' },
        { tag: 'div', parentLocalIndex: 0, style: 'flex: 150px; min-width: 0px' },
      ],
    });
    assert.equal(r.proven, false, `flex:150px expands to 1 1 150px so must be false, got ${JSON.stringify(r)}`);
  }

  // 2. flex percentage width branch with flex-basis:max-content + flex-grow:1 -> false.
  {
    const nodes = [
      { tag: 'div', style: 'display: flex; width: 400px' },
      { tag: 'div', parentLocalIndex: 0, style: 'width: 100%; flex-basis: max-content; flex-grow: 1; flex-shrink: 0; min-width: 0px' },
    ];
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, { nodes });
    assert.equal(r.proven, false, `P1-1.2 reproduction must be false, got ${r.reasonCode}`);
  }

  // 2b. flex-direction: column -> main axis vertical, flex-shrink/flex-basis apply to height, not width.
  // width:150px flex-shrink:0 on column flex item must NOT rely on vertical flex-shrink for horizontal width,
  // and width:auto cross-axis (align-self:auto -> stretch vs start) is conservatively false.
  {
    const rAuto = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
      nodes: [
        { tag: 'div', style: 'display: flex; flex-direction: column; width: 400px' },
        { tag: 'div', parentLocalIndex: 0, style: 'width: auto; flex-shrink: 0' },
      ],
    });
    assert.equal(rAuto.proven, false, 'column-direction flex item with width:auto is unproven');

    // Column flex item with explicit width:150px + min-width:0px: main axis is vertical so flex-shrink:1
    // shrinks HEIGHT, not width — horizontal width is fixed 150px (cross-axis size set explicitly).
    const rFixed = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
      nodes: [
        { tag: 'div', style: 'display: flex; flex-direction: column; width: 400px' },
        { tag: 'div', parentLocalIndex: 0, style: 'display:block; width: 150px; min-width: 0px' },
      ],
    });
    assert.equal(rFixed.proven, true, `column flex item with explicit width:150px has fixed cross-axis width: ${JSON.stringify(rFixed)}`);
  }

  // 3. grid-template-columns: auto -> item width:100% must be false (text widens track from 400 to 900 in kernel).
  {
    const nodes = [
      { tag: 'div', style: 'display: grid; width: 400px; grid-template-columns: auto' },
      { tag: 'div', parentLocalIndex: 0, style: 'width: 100%; min-width: 0px' },
    ];
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, { nodes });
    assert.equal(r.proven, false, `grid auto track must be false, got ${JSON.stringify(r)}`);
  }

  // 3b. grid-template-columns omitted (default auto) -> false.
  {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
      nodes: [
        { tag: 'div', style: 'display: grid; width: 400px' },
        { tag: 'div', parentLocalIndex: 0, style: 'width: 100%; min-width: 0px' },
      ],
    });
    assert.equal(r.proven, false);
    assert.equal(r.reasonCode, 'grid-track-width-unproven');
  }

  // 4. slot.width scalar override ignored -> inline-block width:auto stays false.
  {
    const r = proveIntrinsicWidthIsolation(
      { kind: 'text', nodeIndex: 1, width: 150 },
      {
        nodes: [
          { tag: 'div', style: 'display: block; width: 400px' },
          { tag: 'div', parentLocalIndex: 0, style: 'display: inline-block; width: auto' },
        ],
      },
    );
    assert.equal(r.proven, false, `slot.width must not override CSS width:auto, got ${JSON.stringify(r)}`);
  }

  // 4b. computedStyle runtime pixel snapshot ignored by default (div{width:100%} inside auto container has computed width 150px now).
  {
    const r = proveIntrinsicWidthIsolation(
      { kind: 'text', computedStyle: { width: '150px', display: 'block' } },
      { node: { tag: 'div', style: 'width: auto' }, containingBlockWidthPx: 300 },
    );
    assert.equal(r.proven, false, `computedStyle snapshot must be ignored by default, got ${JSON.stringify(r)}`);
    // Also even with allowComputedStyleOverlay:true, node.style width:auto is inline layer and still beats computed layer:
    const r2 = proveIntrinsicWidthIsolation(
      { kind: 'text', computedStyle: { width: '150px' } },
      { node: { tag: 'div', style: 'width: auto' } },
      { allowComputedStyleOverlay: true },
    );
    assert.equal(r2.proven, false, 'node.style width:auto (inline) must still beat computedStyle overlay');
  }

  // 5. Unitless non-zero CSS lengths invalid: inline-block + width:150 -> declaration dropped -> shrink-to-fit false.
  {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', style: 'display: inline-block; width: 150' } });
    assert.equal(r.proven, false, `unitless width:150 must be invalid CSS -> false, got ${JSON.stringify(r)}`);
  }

  // 5b. flex: 0 0 150 + min-width:0 -> invalid flex shorthand dropped -> default 0 1 auto -> false.
  {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', style: 'flex: 0 0 150; min-width:0px' } }, {
      ancestors: [{ tag: 'div', style: 'display:flex; width:400px' }],
    });
    assert.equal(r.proven, false, `flex:0 0 150 invalid shorthand must be false, got ${JSON.stringify(r)}`);
  }

  // 5c. Valid unitless zero '0' and '0px' are still accepted:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', style: 'display:block; width: 0' } }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] }).proven, true);
});

test('R1 review P1-2 reproductions: display initial/unset/revert/inherit and UA default inline tags (white-list blocks only)', () => {
  // 1. Exact reproduction from review:
  {
    const r = proveIntrinsicWidthIsolation(
      { kind: 'text', node: { tag: 'span', style: 'display: unset; width: 150px' } },
      { node: { tag: 'span', style: 'display: unset; width: 150px' } },
    );
    assert.equal(r.proven, false, `span display:unset must be inline -> false, got ${JSON.stringify(r)}`);
  }

  // initial / unset on non-inherited display resolve to CSS initial value 'inline' (NOT UA block), even on div (R10 P1-4):
  for (const kw of ['initial', 'unset']) {
    for (const tag of ['span', 'div']) {
      const r = proveIntrinsicWidthIsolation({ kind: 'text', tag, style: `display: ${kw}; width: 150px` }, null);
      assert.equal(r.proven, false, `${tag} display:${kw} -> initial value inline -> false`);
      assert.equal(r.reasonCode, 'inline-non-blockified');
    }
  }
  // revert / revert-layer roll back to UA origin (span inline, div block) — with proven non-flex block parent:
  for (const kw of ['revert', 'revert-layer']) {
    const rs = proveIntrinsicWidthIsolation({ kind: 'text', tag: 'span', style: `display: ${kw}; width: 150px` }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] });
    assert.equal(rs.proven, false, `span display:${kw} -> UA inline -> false`);
    assert.equal(rs.reasonCode, 'inline-non-blockified');
    const rd = proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: `display: ${kw}; width: 150px` }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] });
    assert.equal(rd.proven, true, `div display:${kw} -> UA block under proven non-flex block parent -> fixed width true`);
    assert.equal(rd.reasonCode, 'fixed-px-block-width');
  }

  // inherit from known parent display:inline -> false; inherit from display:block parent -> true; unknown parent -> false:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'display: inherit; width: 150px' }, {
    ancestors: [{ tag: 'span', style: 'display: inline; width: 300px' }],
    containingBlockWidthPx: 300,
  }).proven, false);
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'display: inherit; width: 150px' }, {
    ancestors: [{ tag: 'div', style: 'display: block; width: 300px' }],
  }).proven, true);
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'display: inherit; width: 150px' }, null).proven, false);

  // 2. bdi & custom element exact reproductions from review:
  {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'bdi', style: 'width: 150px' } }, { node: { tag: 'bdi', style: 'width: 150px' } });
    assert.equal(r.proven, false, `<bdi> must default to inline, got ${r.reasonCode}`);
  }
  {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'score-badge', style: 'width: 150px' } }, { node: { tag: 'score-badge', style: 'width: 150px' } });
    assert.equal(r.proven, false, `<score-badge> custom element must default to inline, got ${r.reasonCode}`);
  }

  // Broad UA inline / non-block tag sweep: every tag here must be false with width:150px alone:
  const nonBlockTags = [
    'wbr', 'output', 'meter', 'progress', 'data', 'dfn', 'var', 'b', 'i', 'em', 'strong', 'u', 's',
    'span', 'a', 'label', 'code', 'small', 'sub', 'sup', 'time', 'abbr', 'cite', 'q', 'kbd', 'samp',
    'ruby', 'rt', 'rp', 'bdo', 'ins', 'del', 'mark', 'font', 'nobr',
    'my-widget', 'score-badge', 'hud-timer', 'x-anything', 'unknowncustomtag', 'img', 'svg', 'canvas', 'input',
  ];
  for (const tag of nonBlockTags) {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', node: { tag, style: 'width: 150px' } }, null);
    assert.equal(r.proven, false, `<${tag}> with only width:150px must be proven=false`);
  }

  // And block tag whitelist does get UA block when direct layout parent is proven non-flex block (R10 P1-3):
  const blockTags = ['div', 'p', 'section', 'article', 'header', 'footer', 'main', 'nav', 'aside', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'h1', 'h6', 'form', 'fieldset', 'figure', 'figcaption', 'blockquote', 'pre', 'details'];
  for (const tag of blockTags) {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', node: { tag, style: 'width: 150px' } }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] });
    assert.equal(r.proven, true, `<${tag}> UA block with width:150px under non-flex block parent should be true, got ${r.reasonCode}`);
    const bare = proveIntrinsicWidthIsolation({ kind: 'text', node: { tag, style: 'width: 150px' } }, null);
    assert.equal(bare.proven, false, `<${tag}> with unknown host layout parent must NOT hardcode non-flex item (R10 P1-3)`);
  }

  // Retain confirmed-good behavior: flex item blockifies inline tags AFTER UA default display:
  assert.equal(proveIntrinsicWidthIsolation(
    { kind: 'text', nodeIndex: 1 },
    { nodes: [
      { tag: 'div', style: 'display:flex; width:300px' },
      { tag: 'span', parentLocalIndex: 0, style: 'width:150px; min-width:0px; flex-shrink:0' },
    ] },
  ).proven, true);
  // vertical-rl still conservatively false:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width:150px; writing-mode: vertical-rl' }, null).proven, false);
});

test('R1 review P1-3 reproductions: uncertain selectors, :where/:is/:not specificity, tuple/tagStrIdx nodes, ownerNodeLocalIndex alignment, nested children', () => {
  // 1. uncertain:true on width-affecting rules is rejected even without strictSelectorCoverage (and with it):
  for (const opts of [{}, { strictSelectorCoverage: true }]) {
    const r1 = proveIntrinsicWidthIsolation(
      { kind: 'text', tag: 'div', staticClasses: ['score'], style: { width: '150px', display: 'block' } },
      { rules: [{ selector: '.score', declarations: 'width: 150px' }, { selector: '.panel .score', declarations: 'width: auto' }] },
      opts,
    );
    assert.equal(r1.proven, false, `uncertain .panel .score must be false (opts=${JSON.stringify(opts)}), got ${JSON.stringify(r1)}`);
    assert.equal(r1.reasonCode, 'selector-uncertain-width-rule');

    const r2 = proveIntrinsicWidthIsolation(
      { kind: 'text', tag: 'div', staticClasses: ['score'], style: { width: '150px', display: 'block' } },
      { rules: [{ selector: '.score:nth-child(2)', declarations: 'width: auto' }] },
      opts,
    );
    assert.equal(r2.proven, false, `uncertain .score:nth-child(2) must be false, got ${r2.reasonCode}`);
    assert.equal(r2.reasonCode, 'selector-uncertain-width-rule');
  }

  // Non-width uncertain rule (e.g. color) does NOT block width proof:
  assert.equal(proveIntrinsicWidthIsolation(
    { kind: 'text', tag: 'div', style: 'width: 150px' },
    { rules: [{ selector: '.panel div', declarations: 'color: red' }], ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] },
  ).proven, true);

  // 1b. Unsupported pseudo-class rule with width declarations (e.g. :has()) conservatively rejected:
  {
    const r = proveIntrinsicWidthIsolation(
      { kind: 'text', tag: 'div', style: 'width: 150px' },
      { cssText: '.panel:has(.x) > div { width: auto; } div { width: 150px; }' },
    );
    assert.equal(r.proven, false, `:has() width rule cannot be proven not to override -> false`);
  }

  // 2. Exact specificity reproduction 1 from review:
  {
    const r = proveIntrinsicWidthIsolation(
      { kind: 'text', staticClasses: ['target', 'x'] },
      {
        node: { tag: 'div', staticClasses: ['target', 'x'] },
        ancestors: [{ tag: 'div', staticClasses: ['app'], style: 'display:inline-block; width: 400px' }],
        rules: [
          { selector: '.x.target', declarations: 'width: auto' },
          { selector: ':where(.app) .target', declarations: 'width: 150px' },
        ],
      },
    );
    assert.equal(r.proven, false, `:where(.app) .target (0,1,0) must lose to .x.target (0,2,0) width:auto, got ${JSON.stringify(r)}`);
    assert.equal(r.reasonCode, 'width-auto');
  }

  // 2b. Exact specificity reproduction 2: :is(.a) .target { width:150px } vs .a .target { width:auto } -> (0,2,0) tie -> later wins (auto):
  {
    const r = proveIntrinsicWidthIsolation(
      { kind: 'text', tag: 'div', staticClasses: ['target', 'a'], style: { display: 'block' } },
      {
        ancestors: [{ tag: 'div', staticClasses: ['a'], style: 'width: 400px' }],
        rules: [
          { selector: ':is(.a) .target', declarations: 'width: 150px' },
          { selector: '.a .target', declarations: 'width: auto' },
        ],
      },
    );
    assert.equal(r.proven, false, `:is(.a) .target (0,2,0) vs .a .target (0,2,0) later width:auto wins, got ${JSON.stringify(r)}`);
    assert.equal(r.reasonCode, 'width-auto');
  }

  // 2c. Exact specificity reproduction 3: :not(.other) .target { width:150px } vs .app .target { width:auto }:
  {
    const r = proveIntrinsicWidthIsolation(
      { kind: 'text', tag: 'div', staticClasses: ['target', 'app'], style: { display: 'block' } },
      {
        ancestors: [{ tag: 'div', staticClasses: ['app'], style: 'width: 400px' }],
        rules: [
          { selector: ':not(.other) .target', declarations: 'width: 150px' },
          { selector: '.app .target', declarations: 'width: auto' },
        ],
      },
    );
    assert.equal(r.proven, false, `:not(.other) .target (0,2,0) vs .app .target (0,2,0) later width:auto wins, got ${JSON.stringify(r)}`);
    assert.equal(r.reasonCode, 'width-auto');
  }

  // Sanity: :is() with an ID argument does carry ID specificity when higher than competing selector:
  assert.equal(proveIntrinsicWidthIsolation(
    { kind: 'text', tag: 'div', staticClasses: ['target'], id: 'a', style: { display: 'block' } },
    {
      rules: [
        { selector: ':is(#a) .target', declarations: 'width: 150px' },
        { selector: '.target', declarations: 'width: auto' },
      ],
    },
  ).proven, false, 'id needs to match :is(#a) .target descendant, target itself has id=a with no ancestor #a so not matched');

  // 3a. Tuple 8-element nodes in compileAir1Package: node 0 is flex container, node 1 lacks min-width:0 -> strict mode bit0 MUST be 0.
  // Test BOTH the verbatim snippet from the review report AND the variant with explicit display:flex on node 0:
  for (const rules of [
    [{ selector: '*', style: 'width: 150px; flex-shrink: 0' }], // verbatim review snippet (incomplete parent flex declaration)
    [{ selector: '*', style: 'display: flex; width: 150px; flex-shrink: 0' }], // node 0 explicitly display:flex container
  ]) {
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      styleRules: rules,
      templates: [{
        templateSourceId: 'ui/tuple',
        nodes: [[0xffffffff, 0, 0, 1, 1, 0, 1, 0], [0, 0, 0, 0, 0, 0, 1, 0]],
        slots: [{ name: 't', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 1, intrinsicWidthIsolation: true }],
      }],
      stringsExtra: ['div'],
    });
    const desc = openTemplateDescriptors(ab)[0];
    assert.equal(desc.slots[0].slotFlags & 1, 0, `ui/tuple flex item without min-width:0 must have bit0=0 (rules=${JSON.stringify(rules)}), got ${desc.slots[0].slotFlags & 1}`);
    assert.equal(ab.intrinsicProofs[0].proven, false);
  }

  // 3b. Positive tuple case: node 0 fixed-width flex container (via string pool tags and class names), child 1 has min-width:0; flex-shrink:0 -> bit0 = 1.
  {
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      styleRules: [
        { selector: '.row', style: 'display: flex; width: 400px' },
        { selector: '.it', style: 'width: 150px; min-width: 0px; flex-shrink: 0' },
      ],
      stringsExtra: ['div', 'row', 'it'],
      templates: [{
        templateSourceId: 'ui/tuple-pos',
        nodes: [
          [0xffffffff, 0, 1, 1, 1, 0, 1, 0],
          [0, 0, 2, 1, 0, 0, 1, 0],
        ],
        slots: [{ name: 't', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 1, intrinsicWidthIsolation: true }],
      }],
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 1, 'positive tuple with .row flex container and .it min-width:0 should prove true');
  }

  // 3c. tagStrIdx / staticClassListStrIdx and staticClassList fields in node objects:
  {
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      styleRules: [
        { selector: '.col-flex', style: 'display: flex; width: 300px' },
        { selector: '.cell', style: 'width: 120px; flex-shrink: 0' }, // min-width missing -> false!
      ],
      stringsExtra: ['div', 'col-flex', 'cell'],
      templates: [{
        templateSourceId: 'ui/stridx',
        nodes: [
          { tagStrIdx: 0, staticClassListStrIdx: 1, parentLocalIndex: null },
          { tagStrIdx: 0, staticClassList: 'cell', parentLocalIndex: 0 },
        ],
        slots: [{ name: 't', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 1 }],
      }],
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0, 'staticClassList resolved via strings and flex container recognized -> min-width:auto -> bit0=0');
  }

  // 3d. slot omits ownerNodeLocalIndex and supplies nodeIndex:1 (fixed px) while binary ownerNodeLocalIndex defaults to 0 (inline-block auto):
  {
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      templates: [{
        templateSourceId: 'ui/owner-align',
        nodes: [
          { tag: 'div', parentLocalIndex: null, style: 'display: inline-block; width: auto' },
          { tag: 'div', parentLocalIndex: null, style: 'position: absolute; width: 150px' },
        ],
        slots: [{ name: 't', kind: 'text', byteOffset: 0, targetType: 'u32', nodeIndex: 1, intrinsicWidthIsolation: true }],
      }],
    });
    const desc = openTemplateDescriptors(ab)[0];
    assert.equal(desc.slots[0].ownerNodeLocalIndex, 0, 'binary ownerNodeLocalIndex defaults to 0');
    assert.equal(desc.slots[0].slotFlags & 1, 0, `must prove on binary owner node 0 (inline-block auto), NOT node 1: ${JSON.stringify(ab.intrinsicProofs[0])}`);
    assert.equal(ab.intrinsicProofs[0].proven, false);
    assert.ok(ab.intrinsicProofs[0].nodeIndexMismatchWarning, 'warning recorded for nodeIndex mismatch');
  }

  // 3e. Nested `children` object tree input for proveIntrinsicWidthIsolation:
  // Outer div fixed 300px -> inner wrapper class 'wrap-inner' (inline-block, width auto) -> slot at inner child width:100% must be false.
  {
    const rootTree = {
      tag: 'div',
      staticClasses: 'outer',
      style: 'width: 300px',
      children: [
        {
          tag: 'div',
          staticClasses: 'wrap-inner',
          style: 'display: inline-block; width: auto',
          children: [
            { tag: 'div', staticClasses: 'label-text', style: 'display: block; width: 100%' },
          ],
        },
      ],
    };
    const nodes = [rootTree, rootTree.children[0], rootTree.children[0].children[0]];
    const r = proveIntrinsicWidthIsolation(
      { kind: 'text', ownerNodeLocalIndex: 2 },
      { nodes, rules: [{ selector: '.outer .wrap-inner', declarations: 'display: inline-block; width: auto' }] },
    );
    assert.equal(r.proven, false, `nested children object tree parent chain must be walked (inner is shrink-to-fit) -> false, got ${JSON.stringify(r)}`);

    // Positive nested tree: outer fixed 300px -> middle width:100% -> leaf width:100% must prove true:
    const rPos = proveIntrinsicWidthIsolation(
      { kind: 'text', ownerNodeLocalIndex: 2 },
      {
        nodes: [{
          tag: 'div', style: 'width: 300px',
          children: [{
            tag: 'div', style: 'width: 100%',
            children: [{ tag: 'div', style: 'display: block; width: 100%' }],
          }],
        }],
        ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }],
      },
    );
    assert.equal(rPos.proven, true, `nested fixed 300px -> 100% -> 100% should prove true: ${JSON.stringify(rPos)}`);
  }
});

test('R1 review positive cases still proven true (prover is strict, not degenerate all-false)', () => {
  const positives = [
    {
      label: 'block div width:150px',
      slot: { kind: 'text', node: { tag: 'div', style: 'width: 150px' } },
      ctx: { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] },
    },
    {
      label: 'min-width:100px; max-width:100px',
      slot: { kind: 'text', node: { tag: 'div', style: 'min-width: 100px; max-width: 100px' } },
      ctx: { containingBlockWidthPx: 400, ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] },
    },
    {
      label: 'flex:0 0 150px; min-width:0 in fixed flex container',
      slot: { kind: 'text', nodeIndex: 1 },
      ctx: {
        nodes: [
          { tag: 'div', style: 'display: flex; width: 400px' },
          { tag: 'div', parentLocalIndex: 0, style: 'flex: 0 0 150px; min-width: 0' },
        ],
      },
    },
    {
      label: 'width:100% inside fixed px ancestor chain',
      slot: { kind: 'text', nodeIndex: 2 },
      ctx: {
        nodes: [
          { tag: 'div', style: 'width: 300px' },
          { tag: 'div', parentLocalIndex: 0, style: 'width: 50%' },
          { tag: 'div', parentLocalIndex: 1, style: 'display: block; width: 100%' },
        ],
        ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }],
      },
    },
    {
      label: 'flex item span blockified with min-width:0 flex-shrink:0 and fixed width',
      slot: { kind: 'text', nodeIndex: 1 },
      ctx: {
        nodes: [
          { tag: 'div', style: 'display: flex; width: 400px' },
          { tag: 'span', parentLocalIndex: 0, style: 'width: 150px; min-width: 0px; flex-shrink: 0' },
        ],
      },
    },
    {
      label: 'grid item width:100% in explicit fixed px track at grid-column:1 with min-width:0',
      slot: { kind: 'text', nodeIndex: 1 },
      ctx: {
        nodes: [
          { tag: 'div', style: 'display: grid; width: 400px; grid-template-columns: 120px 280px' },
          { tag: 'div', parentLocalIndex: 0, style: 'width: 100%; min-width: 0px; grid-column: 1' },
        ],
      },
    },
  ];
  for (const p of positives) {
    const r = proveIntrinsicWidthIsolation(p.slot, p.ctx);
    assert.equal(r.proven, true, `${p.label} must remain proven=true, got ${JSON.stringify(r)}`);
  }

  // And grid item fixed px track end-to-end compile -> M27 readback bit0=1:
  const ab = compileAir1Package({
    intrinsicWidthProof: true,
    templates: [{
      templateSourceId: 'ui/grid-pos',
      nodes: [
        { tag: 'div', style: 'display: grid; width: 400px; grid-template-columns: 120px 280px' },
        { tag: 'div', parentLocalIndex: 0, style: 'width: 100%; min-width: 0px; grid-column: 1' },
      ],
      slots: [{ name: 't', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 1 }],
    }],
  });
  assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 1);
});

test('R2 review P1-1 reproductions: runtime/interaction pseudo-classes rejected on width-affecting rules (strict on/off)', () => {
  // (a) Exact review reproduction: .btn:not(:hover) with .btn { display:inline-block }:
  const ctxA = {
    nodes: [
      { tag: 'div', style: 'display: block; width: 400px' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'btn' },
    ],
    rules: [
      { selector: '.btn', declarations: 'display: inline-block' },
      { selector: '.btn:not(:hover)', declarations: 'width: 150px' },
    ],
  };
  for (const opts of [{}, { strictSelectorCoverage: true }]) {
    const r1 = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctxA, opts);
    assert.equal(r1.proven, false, `.btn:not(:hover) must be false (opts=${JSON.stringify(opts)})`);
    assert.equal(r1.reasonCode, 'runtime-pseudo-state-width-rule');
  }
  // End-to-end strict AIR1:
  {
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      styleRules: ctxA.rules,
      templates: [{
        templateSourceId: 'ui/btn-hover',
        nodes: ctxA.nodes,
        slots: [{ name: 't', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 1, intrinsicWidthIsolation: true }],
      }],
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0);
    assert.equal(ab.intrinsicProofs[0].proven, false);
  }

  // (b) Exact review reproduction: .panel:hover on ancestor with strictSelectorCoverage: true:
  {
    const ctxB = {
      nodes: [
        { tag: 'div', style: 'display: block; width: 800px' },
        { tag: 'div', parentLocalIndex: 0, staticClasses: 'panel', style: 'display: block; width: 400px' },
        { tag: 'div', parentLocalIndex: 1, style: 'width: 100%' },
      ],
      rules: [{ selector: '.panel:hover', declarations: 'display: inline-block; width: auto' }],
    };
    for (const opts of [{}, { strictSelectorCoverage: true }]) {
      const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 2 }, ctxB, opts);
      assert.equal(r.proven, false, `.panel:hover ancestor rule must be false (opts=${JSON.stringify(opts)})`);
      assert.equal(r.reasonCode, 'runtime-pseudo-state-width-rule');
    }
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      styleRules: ctxB.rules,
      templates: [{
        templateSourceId: 'ui/panel-hover',
        nodes: ctxB.nodes,
        slots: [{ name: 't', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 2, intrinsicWidthIsolation: true }],
      }],
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0);
  }

  // Nested functional pseudo-classes and other interaction pseudos:
  for (const sel of [
    ':is(:hover, .x)',
    ':where(:focus) .btn',
    ':not(.a, :active)',
    '.btn:focus-visible',
    '.btn:focus-within',
    '.btn:checked',
    '.btn:visited',
    '.btn:enabled',
    '.btn:disabled',
    '.btn:target',
    '.x:not(:empty)',
    ':not(:has(.a))',
  ]) {
    const r = proveIntrinsicWidthIsolation(
      { kind: 'text', tag: 'div', style: 'width: 150px' },
      { rules: [{ selector: sel, declarations: 'width: auto' }] },
    );
    assert.equal(r.proven, false, `runtime pseudo selector '${sel}' with width decl must be false`);
  }

  // Static structural pseudos still allowed on positive rules:
  assert.equal(proveIntrinsicWidthIsolation(
    { kind: 'text', nodeIndex: 1 },
    {
      nodes: [
        { tag: 'div', style: 'width: 300px' },
        { tag: 'div', parentLocalIndex: 0, style: 'width: 150px' },
      ],
      rules: [{ selector: 'div > div:first-child', declarations: 'width: 150px' }],
    },
  ).proven, true);
});

test('R2 review P1-2 reproductions: shorthands (flex-flow, grid-template, grid-area, grid-row, border, place-*) override longhands correctly + unmodeled property guards', () => {
  // (1) Exact review flex-flow reproduction:
  {
    const ctx = {
      nodes: [
        { tag: 'div', style: 'display: flex; width: 200px; flex-direction: column; flex-flow: row nowrap' },
        { tag: 'div', parentLocalIndex: 0, style: 'width: 150px; min-width: 0px' },
        { tag: 'div', parentLocalIndex: 0, style: 'flex: 0 0 auto' },
      ],
    };
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctx);
    assert.equal(r.proven, false, `flex-flow: row nowrap must override flex-direction:column -> false, got ${r.reasonCode}`);
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      styleRules: [],
      templates: [{ templateSourceId: 'ui/flex-flow', ...ctx, slots: [{ name: 't', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 1, intrinsicWidthIsolation: true }] }],
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0);
  }

  // flex-flow single word resets flex-wrap to nowrap and flex-direction accordingly:
  {
    // Parent has flex-direction:column; flex-wrap:wrap-reverse; flex-flow:column -> direction column, wrap nowrap.
    // Child width:150px in column main-axis-vertical -> cross-axis fixed width -> true.
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
      nodes: [
        { tag: 'div', style: 'display: flex; width: 200px; flex-direction: row; flex-wrap: wrap; flex-flow: column' },
        { tag: 'div', parentLocalIndex: 0, style: 'display:block; width: 150px; min-width: 0px' },
      ],
    });
    assert.equal(r.proven, true, `flex-flow:column resets direction to column (vertical main axis) so child width:150px fixed: ${JSON.stringify(r)}`);
  }

  // (2) Exact review grid-template reproduction:
  {
    const ctx = {
      nodes: [
        { tag: 'div', style: 'display: grid; width: 300px; grid-template-columns: 100px; grid-template: auto / auto' },
        { tag: 'div', parentLocalIndex: 0, style: 'grid-column-start: 1; width: 100%; min-width: 0px' },
      ],
    };
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctx);
    assert.equal(r.proven, false, `grid-template: auto / auto must override grid-template-columns:100px -> false, got ${JSON.stringify(r)}`);
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      templates: [{ templateSourceId: 'ui/grid-template', ...ctx, slots: [{ name: 't', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 1, intrinsicWidthIsolation: true }] }],
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0);
  }

  // grid-template: 50px / 120px valid track override -> positive proof with min-width:0 and grid-column-start:1:
  {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
      nodes: [
        { tag: 'div', style: 'display: grid; width: 300px; grid-template: 50px / 120px' },
        { tag: 'div', parentLocalIndex: 0, style: 'grid-column-start: 1; width: 100%; min-width: 0px' },
      ],
    });
    assert.equal(r.proven, true, `grid-template: 50px / 120px expands to fixed px track 120px: ${JSON.stringify(r)}`);
  }

  // (3) Exact review grid-area reproduction (plus 2 more grid-area cases):
  {
    const ctx = {
      nodes: [
        { tag: 'div', style: 'display: grid; width: 300px; grid-template-columns: 100px; grid-auto-columns: auto' },
        { tag: 'div', parentLocalIndex: 0, style: 'grid-column-start: 1; grid-area: 1 / 2; width: 100%; min-width: 0px' },
      ],
    };
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctx);
    assert.equal(r.proven, false, `grid-area: 1 / 2 must set grid-column-start:2 into auto implicit column -> false, got ${r.reasonCode}`);
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      templates: [{ templateSourceId: 'ui/grid-area', ...ctx, slots: [{ name: 't', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 1, intrinsicWidthIsolation: true }] }],
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0);
  }

  // grid-area sub-case 2: grid-area: 1 / 1 -> col-start 1 fixed px track -> true; grid-area: 1 (omitted col -> auto) -> false.
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    nodes: [
      { tag: 'div', style: 'display: grid; width: 300px; grid-template-columns: 100px' },
      { tag: 'div', parentLocalIndex: 0, style: 'grid-area: 1 / 1; width: 100%; min-width: 0px' },
    ],
  }).proven, true);
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    nodes: [
      { tag: 'div', style: 'display: grid; width: 300px; grid-template-columns: 100px' },
      { tag: 'div', parentLocalIndex: 0, style: 'grid-column-start: 1; grid-area: 1; width: 100%; min-width: 0px' },
    ],
  }).proven, false, 'grid-area: 1 resets grid-column-start to auto -> auto-placed -> false');

  // grid-template-areas non-none blocks track proof:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    nodes: [
      { tag: 'div', style: 'display: grid; width: 300px; grid-template-columns: 100px; grid-template-areas: "a"' },
      { tag: 'div', parentLocalIndex: 0, style: 'grid-column-start: 1; width: 100%; min-width: 0px' },
    ],
  }).proven, false);

  // border shorthand resets earlier border-left-width: border-left-width:5px; border:none -> 0 (positive), border-left:2px (style none) -> 0:
  const nonFlexHostCtx = { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px; border-left-width: 5px; border: none' }, nonFlexHostCtx).proven, true);
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px; border-left: 2px solid #000' }, nonFlexHostCtx).proven, true);
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px; border-left-width: 5px; border-style: solid' }, nonFlexHostCtx).proven, true);

  // place-self / place-items expansion tracked (justify-self changes width:auto stretch on grid item):
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: auto; place-self: center' }, { ancestors: [{ tag: 'div', style: 'width:300px' }] }).proven, false);
  // unmodeled justify-content / align-content in rules rejected conservatively:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px' }, { rules: [{ selector: 'div', style: 'justify-content: center' }] }).proven, false);
});

test('R2 review P1-3 reproductions: transform/filter/will-change/contain create containing blocks for fixed & absolute descendants', () => {
  // Exact review reproduction:
  const ctx = {
    nodes: [
      { tag: 'div', parentLocalIndex: null, style: 'display: block; width: 800px; position: relative' },
      { tag: 'div', parentLocalIndex: 0, style: 'display: inline-block; transform: translateZ(0)' },
      { tag: 'div', parentLocalIndex: 1, style: 'position: fixed; width: 100%' },
    ],
  };
  for (const opts of [{ viewportWidthPx: 1280 }, {}]) {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 2 }, ctx, opts);
    assert.equal(r.proven, false, `fixed child under inline-block auto transform ancestor must be false (opts=${JSON.stringify(opts)}): ${JSON.stringify(r)}`);
  }
  {
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      styleContext: { viewportWidthPx: 1280 },
      templates: [{
        templateSourceId: 'ui/fixed-tcb',
        nodes: ctx.nodes,
        slots: [{ name: 't', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 2, intrinsicWidthIsolation: true }],
      }],
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0, 'strict AIR1 must not set bit0 for fixed:100% under unproven transform CB');
  }

  // Other CB-forming properties on inline-block auto ancestor must also block fixed width:100%:
  for (const decl of ['filter: blur(2px)', 'backdrop-filter: blur(2px)', 'perspective: 800px', 'will-change: transform', 'contain: paint', 'contain: layout', 'translate: 1px 0', 'scale: 1.1', 'rotate: 3deg', 'container-type: size']) {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 2 }, {
      nodes: [
        { tag: 'div', parentLocalIndex: null, style: 'display: block; width: 800px' },
        { tag: 'div', parentLocalIndex: 0, style: `display: inline-block; width: auto; ${decl}` },
        { tag: 'div', parentLocalIndex: 1, style: 'position: fixed; width: 100%' },
      ],
    }, { viewportWidthPx: 1280 });
    assert.equal(r.proven, false, `CB property '${decl}' on auto-width ancestor must block fixed width:100%, got ${r.reasonCode}`);
  }

  // Positive control 1: fixed width:100% with NO CB-forming ancestors and viewportWidthPx given -> true.
  {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 2 }, {
      nodes: [
        { tag: 'div', parentLocalIndex: null, style: 'display: block; width: 800px' },
        { tag: 'div', parentLocalIndex: 0, style: 'display: block; width: 400px' },
        { tag: 'div', parentLocalIndex: 1, style: 'position: fixed; width: 100%' },
      ],
    }, { viewportWidthPx: 1280 });
    assert.equal(r.proven, true, `fixed width:100% with clean ancestor chain + viewportWidthPx should be true: ${JSON.stringify(r)}`);
  }

  // Positive control 2 (required by task): fixed width:100% under fixed-width (400px block) CB-forming ancestor -> true.
  {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 2 }, {
      nodes: [
        { tag: 'div', parentLocalIndex: null, style: 'display: block; width: 800px' },
        { tag: 'div', parentLocalIndex: 0, style: 'display: block; width: 400px; transform: translateZ(0)' },
        { tag: 'div', parentLocalIndex: 1, style: 'position: fixed; width: 100%' },
      ],
    }, { viewportWidthPx: 1280 });
    assert.equal(r.proven, true, `fixed width:100% inside fixed 400px transform CB ancestor must be true: ${JSON.stringify(r)}`);
  }
});

test('R2 review P1-4 reproductions: abs/fixed percentage horizontal padding & box model CB checks', () => {
  // Exact review P1-4 reproduction:
  const nodes = [
    { tag: 'div', style: 'position: relative; width: 800px; height: 600px' },
    { tag: 'div', parentLocalIndex: 0, style: 'position: relative; display: inline-block; width: auto' },
    { tag: 'div', parentLocalIndex: 1, style: 'position: absolute; left: 0px; width: 150px; padding-left: 20%; padding-right: 20%; height: 20px' },
  ];
  const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 2 }, { nodes });
  assert.equal(r.proven, false, `abs content-box width:150px + padding 20%/20% inside unproven CB must be false: ${JSON.stringify(r)}`);

  {
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      templates: [{
        templateSourceId: 'ui/abs-pct-pad',
        nodes,
        slots: [{ name: 't', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 2, intrinsicWidthIsolation: true }],
      }],
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0, 'strict AIR1 bit0 must be 0 for P1-4');
  }

  // Also border-box abs percentage horizontal padding under unproven CB must be false:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 2 }, {
    nodes: [
      { tag: 'div', style: 'position: relative; width: 800px' },
      { tag: 'div', parentLocalIndex: 0, style: 'position: relative; display: inline-block; width: auto' },
      { tag: 'div', parentLocalIndex: 1, style: 'position: absolute; left: 0px; box-sizing: border-box; width: 150px; padding-left: 80%; padding-right: 80%' },
    ],
  }).proven, false);

  // Positive: abs element with fixed px horizontal padding (10px + 10px) and left:0px (right auto) -> true even when CB is shrink-to-fit
  // because content width (150px) + fixed padding (20px) = 170px is independent of CB width (right:auto so no overconstraint stretch):
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    nodes: [
      { tag: 'div', style: 'position: relative; display: inline-block; width: auto' },
      { tag: 'div', parentLocalIndex: 0, style: 'position: absolute; left: 0px; width: 150px; padding-left: 10px; padding-right: 10px' },
    ],
  }).proven, true, 'abs fixed px width + fixed px padding + left:0 (right:auto) has outer width fixed 170px regardless of CB width');

  // abs left:0 + right:10 both non-auto -> conservatively false:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'position: absolute; left: 0px; right: 10px; width: 150px' }, { containingBlockWidthPx: 400 }).proven, false);
});

test('R2 non-P1 observations & property fallback whitelist guards', () => {
  // 1) normalizeAttrs copies node.attributes: [data-mode="fluid"] selector must match -> width:auto -> false.
  {
    const r = proveIntrinsicWidthIsolation(
      { kind: 'text', node: { tag: 'div', staticClasses: 'box', attributes: { 'data-mode': 'fluid' } } },
      { rules: [{ selector: '.box', declarations: 'display: block; width: 150px' }, { selector: '[data-mode="fluid"]', declarations: 'width: auto' }] },
    );
    assert.equal(r.proven, false, `[data-mode="fluid"] via node.attributes must match and override width -> false, got ${JSON.stringify(r)}`);
  }

  // 2) all shorthand anywhere on element or matched rule -> false (all-shorthand-reset):
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', style: 'width: 150px; all: initial' } }).proven, false);
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', style: 'all: unset; width: 150px' } }).proven, false);
  {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px' }, { rules: [{ selector: 'div', style: 'all: initial' }] });
    assert.equal(r.proven, false);
    assert.equal(r.reasonCode, 'all-shorthand-reset');
  }

  // 3) Negative min-width / negative width invalid declaration dropped (does not clobber prior valid value):
  {
    // min-width:50px then invalid min-width:-50px (dropped by browser): min-width stays 50px (< width 150px) -> width stays 150px fixed -> true!
    const rMin = proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px; min-width: 50px; min-width: -50px' }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] });
    assert.equal(rMin.proven, true, `negative min-width is invalid CSS and dropped so earlier min-width:50px survives: ${JSON.stringify(rMin)}`);
    assert.equal(rMin.provenWidthPx, 150);

    // Negative width dropped: width:100px then width:-50px -> width remains 100px fixed -> true; bare width:-50px only -> dropped -> width:auto -> false!
    const rW1 = proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 100px; width: -50px' }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] });
    assert.equal(rW1.proven, true);
    assert.equal(rW1.provenWidthPx, 100);
    const rW2 = proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'display: block; width: -50px' }, null);
    assert.equal(rW2.proven, false, 'sole width:-50px dropped -> width:auto -> false');
  }

  // 4) Unmodeled layout-affecting properties rejected (inline-size, inset*, zoom, top/bottom):
  for (const decl of ['inline-size: 120px', 'block-size: 40px', 'inset: 0', 'inset-inline-start: 10px', 'zoom: 1.5', 'width: 150px; zoom: 2', 'top: 10px', 'transform: translateX(0)', 'inline-size: auto']) {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: `display: block; width: 150px; ${decl}` }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] });
    // Note: `transform: translateX(0)` IS modeled (createsContainingBlock for descendants, does NOT change own width):
    if (decl.startsWith('transform:')) {
      assert.equal(r.proven, true, `own transform does not change own box width: ${JSON.stringify(r)}`);
    } else {
      assert.equal(r.proven, false, `unmodeled layout property '${decl}' must be conservatively rejected: ${JSON.stringify(r)}`);
      assert.equal(r.reasonCode, 'unmodeled-layout-property');
    }
  }

  // Pure decorative properties from safe whitelist do NOT block proof:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px; color: red; opacity: 0.8; visibility: visible; text-decoration: underline' }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] }).proven, true);

  // 5) Required flex positive cases stay true:
  for (const flexDecl of ['flex: none', 'flex: 0 0 auto']) {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
      nodes: [
        { tag: 'div', style: 'display: flex; width: 400px' },
        { tag: 'div', parentLocalIndex: 0, style: `${flexDecl}; width: 150px; min-width: 0px` },
      ],
    });
    assert.equal(r.proven, true, `'${flexDecl}' + width:150px; min-width:0px must remain proven true: ${JSON.stringify(r)}`);
  }
});


function assertStrictBitZero(templateAndStyle, label) {
  const { template, styleRules, styleContext } = templateAndStyle;
  const ab = compileAir1Package({
    intrinsicWidthProof: 'strict',
    styleRules: styleRules || [],
    ...(styleContext ? { styleContext } : {}),
    templates: [{
      ...template,
      slots: (template.slots || []).map((s, idx) => ({
        intrinsicWidthIsolation: true,
        ...s,
        byteOffset: s.byteOffset !== undefined ? s.byteOffset : idx * 4,
        kind: s.kind || 'text',
        targetType: s.targetType || 'u32',
      })),
    }],
  });
  const descs = openTemplateDescriptors(ab);
  for (let i = 0; i < descs[0].slots.length; i += 1) {
    const slot = descs[0].slots[i];
    if ((slot.slotKind || slot.kind || 1) === 1 || slot.type === 'text' || slot.slotKind === 1) {
      assert.equal(slot.slotFlags & 1, 0, `${label}: strict AIR1 slot[${i}] bit0 must be 0, got ${slot.slotFlags & 1}`);
    }
  }
}

test('R3 review P1-1 reproductions: abs-positioned flex/grid parent items and vertical writing-mode flex main axis', () => {
  // (a) Exact review ctxA: abs flex container -> in-flow child still flex item (default shrink 1, sibling text squeezes):
  const ctxA = {
    nodes: [
      { tag: 'div', style: 'position: absolute; left: 0px; display: flex; width: 200px' },
      { tag: 'div', parentLocalIndex: 0, style: 'width: 150px; min-width: 0px' },
      { tag: 'div', parentLocalIndex: 0, style: 'flex: 0 1 auto' },
    ],
  };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctxA).proven, false, 'ctxA abs flex child must be proven false');
  assertStrictBitZero({ template: { templateSourceId: 'ui/r3-ctxA', nodes: ctxA.nodes, slots: [{ name: 't', ownerNodeLocalIndex: 1 }] } }, 'ctxA');

  // (b) Exact review ctxB: abs grid container + auto column track + child width:100%:
  const ctxB = {
    nodes: [
      { tag: 'div', style: 'position: absolute; left: 0px; display: grid; width: 300px; grid-template-columns: auto' },
      { tag: 'div', parentLocalIndex: 0, style: 'width: 100%; min-width: 0px' },
    ],
  };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctxB).proven, false, 'ctxB abs grid auto track must be proven false');
  assertStrictBitZero({ template: { templateSourceId: 'ui/r3-ctxB', nodes: ctxB.nodes, slots: [{ name: 't', ownerNodeLocalIndex: 1 }] } }, 'ctxB');

  // (c) Exact review ctxC: vertical-rl parent (inherited from grandparent) flex-direction:column -> physical main axis horizontal:
  const ctxC = {
    nodes: [
      { tag: 'div', style: 'display: block; writing-mode: vertical-rl; width: 800px' },
      { tag: 'div', parentLocalIndex: 0, style: 'display: flex; flex-direction: column; width: 400px; height: 300px' },
      { tag: 'div', parentLocalIndex: 1, style: 'writing-mode: horizontal-tb; width: 150px; min-width: 0px' },
      { tag: 'div', parentLocalIndex: 1, style: 'writing-mode: horizontal-tb; height: 20px' },
    ],
  };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 2 }, ctxC).proven, false, 'ctxC vertical-rl parent flex main axis must be proven false');
  assertStrictBitZero({ template: { templateSourceId: 'ui/r3-ctxC', nodes: ctxC.nodes, slots: [{ name: 't', ownerNodeLocalIndex: 2 }] } }, 'ctxC');

  // Out-of-flow child (position:absolute itself) inside a flex container is NOT a flex item in normal flow
  // (and our abs check checks its own left/right constraints, not parent flex):
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    nodes: [
      { tag: 'div', style: 'display: flex; width: 200px' },
      { tag: 'div', parentLocalIndex: 0, style: 'position: absolute; left: 0px; width: 150px' },
    ],
  }).proven, true, 'position:absolute child inside flex container is out-of-flow, not flex item');
});

test('R3 review P1-2 & P1-3 reproductions: var() shorthands and inherit padding never revive prior longhands', () => {
  // P1-2 ctx1: flex: var(--g) 0 150px after flex: 0 0 150px:
  const ctx1 = {
    nodes: [
      { tag: 'div', style: 'display:flex; width:300px' },
      { tag: 'div', parentLocalIndex: 0, style: 'flex: 0 0 150px; flex: var(--g) 0 150px; min-width: 0px' },
      { tag: 'div', parentLocalIndex: 0, style: 'flex: 0 0 auto' },
    ],
    rules: [{ selector: '*', style: '--g: 1' }],
  };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctx1).proven, false, 'ctx1 flex:var(--g) must be false');
  assertStrictBitZero({
    template: { templateSourceId: 'ui/r3-ctx1', nodes: ctx1.nodes, slots: [{ name: 't', ownerNodeLocalIndex: 1 }] },
    styleRules: ctx1.rules,
  }, 'ctx1');

  // P1-2 ctx2: grid-column: var(--col) after grid-column-start:1:
  const ctx2 = {
    nodes: [
      { tag: 'div', style: 'display: grid; width: 300px; grid-template-columns: 100px; grid-auto-columns: auto' },
      { tag: 'div', parentLocalIndex: 0, style: 'grid-column-start: 1; grid-column: var(--col); width: 100%; min-width: 0px' },
    ],
    rules: [{ selector: '*', style: '--col: 2' }],
  };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctx2).proven, false, 'ctx2 grid-column:var(--col) must be false');
  assertStrictBitZero({
    template: { templateSourceId: 'ui/r3-ctx2', nodes: ctx2.nodes, slots: [{ name: 't', ownerNodeLocalIndex: 1 }] },
    styleRules: ctx2.rules,
  }, 'ctx2');

  // P1-2 (c): flex-flow: var(--dir):
  {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
      nodes: [
        { tag: 'div', style: 'display:flex; flex-direction: column; width:300px; flex-flow: var(--dir)' },
        { tag: 'div', parentLocalIndex: 0, style: 'width:150px; min-width:0px' },
      ],
    });
    assert.equal(r.proven, false, 'flex-flow:var(--dir) must be false');
  }

  // P1-3 exact review ctx: padding: inherit after padding-left/right:0px with parent % padding:
  const ctx = {
    nodes: [
      { tag: 'div', style: 'display: block; width: 800px' },
      { tag: 'div', parentLocalIndex: 0, style: 'position: relative; display: inline-block; width: auto; padding-left: 20%; padding-right: 20%' },
      { tag: 'div', parentLocalIndex: 1, style: 'position: absolute; left: 0px; box-sizing: content-box; width: 150px; padding-left: 0px; padding-right: 0px; padding: inherit' },
    ],
  };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 2 }, ctx).proven, false, 'padding:inherit must be false');
  assertStrictBitZero({ template: { templateSourceId: 'ui/r3-pad-inherit', nodes: ctx.nodes, slots: [{ name: 't', ownerNodeLocalIndex: 2 }] } }, 'padding:inherit');

  // Later valid explicit longhand DOES overwrite an earlier unresolved shorthand (true CSS cascade — no false negative):
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'padding: inherit; padding-left: 0px; padding-right: 0px; width: 150px; display: block' }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] }).proven, true);
});

test('shorthand completeness invariant: parameterized sweep over SHORTHAND_CHILDREN_MAP x dangerous override values', () => {
  const shorthands = Object.keys(PROVER_SHORTHAND_CHILDREN_MAP);
  assert.ok(shorthands.length >= 15, `SHORTHAND_CHILDREN_MAP has ${shorthands.length} entries`);

  const mustFailValues = ['var(--u)', 'var(--u, 10px)', 'inherit', 'unset', 'revert', 'revert-layer', 'env(safe-area-inset-left)'];
  const priorLonghands = [
    'width: 150px; display: block',
    'padding-left: 0px; padding-right: 0px; padding-top: 0px; padding-bottom: 0px; width: 150px',
    'margin-left: 0px; margin-right: 0px; width: 150px',
    'border-left-width: 0px; border-right-width: 0px; border-left-style: solid; border-right-style: solid; width: 150px',
    'grid-column-start: 1; width: 100%; min-width: 0px',
    'flex: 0 0 150px; min-width: 0px',
    'flex-direction: column; width: 150px',
  ].join('; ');

  let checkedCount = 0;
  for (const prop of shorthands) {
    for (const val of mustFailValues) {
      const style = `${priorLonghands}; ${prop}: ${val}`;
      const r = proveIntrinsicWidthIsolation(
        { kind: 'text', node: { tag: 'div', style } },
        { containingBlockWidthPx: 500, viewportWidthPx: 1280 },
      );
      assert.equal(r.proven, false, `shorthand sweep failed: '${prop}: ${val}' after prior longhands returned proven=true (${r.reasonCode})`);
      checkedCount += 1;
    }

    // For `initial`: never allowed to leave surviving 'unproven'/'inherit' markers — children get real canonical initial values or clean defaults.
    // Test that parseDeclarations expands `prop: initial` into child entries (or shorthand is unmodeled-rejected):
    const initialDecls = parseDeclarations(`${prop}: initial`);
    const children = PROVER_SHORTHAND_CHILDREN_MAP[prop];
    const childSet = new Set(initialDecls.map((d) => d.prop));
    const coveredChildren = children.filter((c) => childSet.has(c) || ['border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color', 'row-gap', 'column-gap', 'grid-row-gap', 'grid-column-gap', 'align-content', 'justify-content', 'top', 'right', 'bottom', 'left'].includes(c));
    // Every modeled child controlled by this shorthand must appear in initial expansion:
    const modeledKids = children.filter((c) => [
      'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
      'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
      'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
      'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
      'flex-grow', 'flex-shrink', 'flex-basis', 'flex-direction', 'flex-wrap',
      'grid-template-columns', 'grid-template-rows', 'grid-template-areas',
      'grid-row-start', 'grid-column-start', 'grid-row-end', 'grid-column-end',
      'align-self', 'justify-self', 'align-items', 'justify-items',
    ].includes(c));
    for (const c of modeledKids) {
      assert.ok(childSet.has(c), `initial shorthand '${prop}: initial' must emit modeled child '${c}'`);
    }
    assert.ok(coveredChildren.length > 0);
  }

  // Explicit positive safety: `padding: initial` (0px x4) and `margin: initial` (0px x4) are real fixed resets -> true:
  const pInit = proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'display:block; width: 150px; padding-left: 20px; padding: initial' }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] });
  assert.equal(pInit.proven, true, `padding:initial resets all 4 sides to 0px (independent of CB): ${JSON.stringify(pInit)}`);
  const mInit = proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px; margin-left: auto; margin: initial' }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] });
  assert.equal(mInit.proven, true, `margin:initial resets margins to 0px: ${JSON.stringify(mInit)}`);

  console.log(`    [shorthand sweep] checked ${checkedCount} shorthand x dangerous-value combinations, all proven=false`);
});

test('R3 non-blocking items: direction rtl rejected for L1, contain /\\s+/ split fixed, from-m0a version constant aligned', () => {
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px; direction: rtl' }, null).proven, false);
  const rRtl = proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px; direction: rtl' }, null);
  assert.equal(rRtl.reasonCode, 'direction-rtl-not-l1-compatible');
  // direction inherit from rtl parent -> rtl -> false:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px' }, {
    ancestors: [{ tag: 'div', style: 'direction: rtl; width: 300px' }],
  }).proven, false);
  // direction:ltr default positive unaffected:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px; direction: ltr' }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] }).proven, true);

  // contain split(/\s+/) check: contain:'size paint' with requireOverflowClip:true passes paint containment check:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px; contain: size paint' }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] }, { requireOverflowClip: true }).proven, true);

  // from-m0a manifest version matches INTRINSIC_WIDTH_PROOF_VERSION:
  const loaded = loadM0aReport(DEFAULT_M0A_REPORT_PATH);
  const res = compileM0aR4(loaded.report, { reportBytes: loaded.reportBytes, intrinsicWidthProof: true });
  assert.equal(res.manifest.intrinsicProofSummary.version, PROVER_VERSION);
});

test('R3 previously approved positive cases remain proven true (no regression)', () => {
  const pos = [
    { kind: 'text', tag: 'div', style: 'width: 150px' },
    { kind: 'text', tag: 'div', style: 'min-width: 100px; max-width: 100px' },
    { kind: 'text', tag: 'div', style: 'display: block; width: 150px; padding: initial' },
    { kind: 'text', tag: 'div', style: 'flex: none; width: 150px; min-width: 0px', flexParent: true },
    { kind: 'text', tag: 'div', style: 'flex: 0 0 auto; width: 150px; min-width: 0px', flexParent: true },
    { kind: 'text', tag: 'div', style: 'width: 150px; margin: initial' },
  ];
  for (const p of pos) {
    const ctx = p.flexParent ? { ancestors: [{ tag: 'div', style: 'display: flex; width: 400px' }] } : { containingBlockWidthPx: 400, ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] };
    const r = proveIntrinsicWidthIsolation(p, ctx);
    assert.equal(r.proven, true, `positive regression failed for ${p.style}: ${JSON.stringify(r)}`);
  }
  // Fixed transform CB ancestor -> fixed 100% positive:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    nodes: [
      { tag: 'div', style: 'display: block; width: 400px; transform: translateZ(0)' },
      { tag: 'div', parentLocalIndex: 0, style: 'position: fixed; width: 100%' },
    ],
    ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }],
  }, { viewportWidthPx: 1280 }).proven, true);
});

test('R4 review P1-1 reproductions: ancestor +/~ sibling context, [class]/[style] attribute selectors, attrs.style', () => {
  // (a) Verbatim review ctxA: ancestor .sib + .panel has aside.sib preceding it:
  const ctxA = {
    nodes: [
      { tag: 'div', style: 'display: block; width: 800px' },
      { tag: 'aside', parentLocalIndex: 0, staticClasses: 'sib' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'panel' },
      { tag: 'div', parentLocalIndex: 2, staticClasses: 'score' },
    ],
    rules: [
      { selector: '.panel', declarations: 'display: block; width: 400px' },
      { selector: '.score', declarations: 'display: block; width: 100%' },
      { selector: '.sib + .panel', declarations: 'display: inline-block; width: auto' },
    ],
  };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 3 }, ctxA).proven, false);

  // Also ~ sibling combinator and chain-ancestor subject (.sib + .panel .score):
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 3 }, {
    ...ctxA,
    rules: [{ selector: '.panel', declarations: 'display: block; width: 400px' }, { selector: '.score', declarations: 'display: block; width: 100%' }, { selector: '.sib ~ .panel', declarations: 'display: inline-block; width: auto' }],
  }).proven, false);
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 3 }, {
    ...ctxA,
    rules: [{ selector: '.panel', declarations: 'display: block; width: 400px' }, { selector: '.score', declarations: 'display: block; width: 100%' }, { selector: '.sib + .panel .score', declarations: 'width: auto' }],
  }).proven, false);

  // (b) Verbatim review ctxB: div[class]:
  const ctxB = {
    nodes: [
      { tag: 'div', style: 'display: block; width: 800px' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'score' },
    ],
    rules: [
      { selector: '.score', declarations: 'display: block; width: 150px' },
      { selector: 'div[class]', declarations: 'display: inline-block; width: auto' },
    ],
  };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctxB).proven, false);

  // [class~="score"] also matches:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    ...ctxB,
    rules: [{ selector: '.score', declarations: 'display: block; width: 150px' }, { selector: '[class~="score"]', declarations: 'width: auto' }],
  }).proven, false);

  // (c) Verbatim review ctxC: .score[style] when node.style is non-empty ('color: red'):
  const ctxC = {
    nodes: [
      { tag: 'div', style: 'display: block; width: 800px' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', style: 'color: red' },
    ],
    rules: [
      { selector: '.score', declarations: 'display: block; width: 150px' },
      { selector: '.score[style]', declarations: 'width: auto' },
    ],
  };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctxC).proven, false);

  // (d) Verbatim review ctxD: attrs.style inline style:
  const ctxD = {
    nodes: [
      { tag: 'div', style: 'display: block; width: 800px' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', attrs: { style: 'display: inline-block; width: auto' } },
    ],
    rules: [{ selector: '.score', declarations: 'display: block; width: 150px' }],
  };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctxD).proven, false);
  // attributes.style form too:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    ...ctxD,
    nodes: [
      { tag: 'div', style: 'display: block; width: 800px' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', attributes: { style: 'display: inline-block; width: auto' } },
    ],
  }).proven, false);
  // attrs.style and node.style BOTH present but different: must not lose attrs.style (conservatively or both applied):
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', attrs: { style: 'width: auto; display: inline-block' }, style: 'color: blue' } }, {
    rules: [{ selector: 'div', declarations: 'width: 150px' }],
  }).proven, false);

  // POSITIVE control (sibling chain completely known and no .sib preceding .panel): .sib + .panel must NOT match -> proven true!
  const positiveCtx = {
    nodes: [
      { tag: 'div', style: 'display: block; width: 800px' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'other' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'panel' },
      { tag: 'div', parentLocalIndex: 2, staticClasses: 'score' },
    ],
    rules: ctxA.rules,
  };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 3 }, positiveCtx).proven, true, 'when sibling list is complete and known with no .sib, .sib + .panel correctly does not match');

  // Unknown ancestor context: .sib + .panel must produce uncertain -> false (never assume not-matching):
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', staticClasses: 'panel', style: 'width: 150px; display: block' } }, {
    rules: [{ selector: '.sib + .panel', declarations: 'width: auto' }],
  }).proven, false);

  // 4 end-to-end strict AIR1 slotFlags & 1 === 0 readback via M27:
  for (const [idx, label] of [[ctxA, 'ctxA'], [ctxB, 'ctxB'], [ctxC, 'ctxC'], [ctxD, 'ctxD']]) {
    const targetIdx = idx === ctxA ? 3 : 1;
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      styleRules: idx.rules || ctxD.rules,
      templates: [{
        templateSourceId: `ui/r4-${label}`,
        nodes: idx.nodes,
        slots: [{ name: 't', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: targetIdx, intrinsicWidthIsolation: true }],
      }],
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0, `strict AIR1 bit0 must be 0 for ${label}`);
  }
});

test('R4 review P1-2 reproductions: flex longhand calc()/attr() values are not dropped pre-cascade', () => {
  const ctxA = {
    nodes: [
      { tag: 'div', style: 'display: flex; width: 300px' },
      { tag: 'div', parentLocalIndex: 0, style: 'width: 150px; flex-shrink: 0; flex-shrink: calc(2 - 1); min-width: 0px' },
      { tag: 'div', parentLocalIndex: 0, style: 'flex: 0 0 auto' },
    ],
  };
  const ctxB = {
    nodes: [
      { tag: 'div', style: 'display: flex; width: 300px' },
      { tag: 'div', parentLocalIndex: 0, style: 'width: 150px; flex-shrink: 0; flex-shrink: attr(data-s number); min-width: 0px' },
      { tag: 'div', parentLocalIndex: 0, style: 'flex: 0 0 auto' },
    ],
  };
  const ctxC = {
    nodes: [
      { tag: 'div', style: 'display: flex; width: 400px' },
      { tag: 'div', parentLocalIndex: 0, style: 'width: auto; flex-basis: 150px; flex-basis: attr(data-b type(<length>)); flex-grow: 0; flex-shrink: 0; min-width: 0px' },
    ],
  };
  for (const [i, ctx] of [[0, ctxA], [1, ctxB], [2, ctxC]]) {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctx);
    assert.equal(r.proven, false, `P1-2 ctx #${i} must be false, got ${JSON.stringify(r)}`);
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      templates: [{
        templateSourceId: `ui/r4-p12-${i}`,
        nodes: ctx.nodes,
        slots: [{ name: 't', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 1, intrinsicWidthIsolation: true }],
      }],
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0);
  }

  // Other CSS math functions min/max/clamp on flex-shrink/basis/width also marked unproven:
  for (const val of ['min(1, 2)', 'max(0, 1)', 'clamp(0, 1, 2)']) {
    assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
      nodes: [
        { tag: 'div', style: 'display: flex; width: 300px' },
        { tag: 'div', parentLocalIndex: 0, style: `width: 150px; flex-shrink: 0; flex-shrink: ${val}; min-width: 0px` },
      ],
    }).proven, false, `flex-shrink:${val} must be unproven -> false`);
  }

  // Cascade importance semantics preserved: !important fixed value beats later non-important calc/var/attr:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    nodes: [
      { tag: 'div', style: 'display: flex; width: 300px' },
      { tag: 'div', parentLocalIndex: 0, style: 'width: 150px; flex-shrink: 0 !important; flex-shrink: calc(2 - 1); min-width: 0px' },
    ],
  }).proven, true, 'important flex-shrink:0 survives non-important later calc() override per CSS cascade');
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px !important; width: var(--w)' }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] }).proven, true);

  // Later normal important calc still beats earlier normal:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px; width: calc(100px) !important' }, null).proven, false);
});

test('R4 review P1-3 reproductions and all 7 dir attribute cascade combinations', () => {
  // Review verbatim 1 & 2:
  assert.equal(proveIntrinsicWidthIsolation(
    { kind: 'text', nodeIndex: 0 },
    { nodes: [{ tag: 'div', attrs: { dir: 'rtl' }, style: 'width: 150px' }] },
  ).proven, false);

  assert.equal(proveIntrinsicWidthIsolation(
    { kind: 'text', node: { tag: 'div', dir: 'rtl', style: 'width: 150px' } },
    {},
  ).proven, false);

  // ① <div dir="rtl" style="width:150px"> -> false
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px', attrs: { dir: 'rtl' } }, null).proven, false);
  // ② dir="rtl" parent -> child inherits rtl -> false
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    nodes: [
      { tag: 'div', attrs: { dir: 'rtl' }, style: 'width: 300px' },
      { tag: 'div', parentLocalIndex: 0, style: 'width: 150px' },
    ],
  }).proven, false);
  // ③ <div dir="rtl" style="direction:ltr; width:150px"> -> true
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', dir: 'rtl', style: 'direction: ltr; width: 150px' } }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] }).proven, true);
  // ④ <div dir="rtl"> + author rule div { direction: ltr } -> ltr -> true
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', attrs: { dir: 'rtl' }, style: 'width: 150px' }, {
    rules: [{ selector: 'div', declarations: 'direction: ltr' }],
    ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }],
  }).proven, true);
  // ⑤ <div dir="ltr"> + .a { direction: rtl } -> rtl -> false
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', dir: 'ltr', staticClasses: 'a', style: 'width: 150px' } }, {
    rules: [{ selector: '.a', declarations: 'direction: rtl' }],
  }).proven, false);
  // ⑥ dir="auto" (no higher-priority CSS direction override) -> false; and with CSS direction:ltr override -> true
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', dir: 'auto', style: 'width: 150px' } }, {}).proven, false);
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', dir: 'auto', style: 'direction: ltr; width: 150px' } }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] }).proven, true);
  // ⑦ node.dir, attrs.dir, attributes.dir all supported:
  for (const field of ['top', 'attrs', 'attributes']) {
    const node = { tag: 'div', style: 'width: 150px' };
    if (field === 'top') node.dir = 'rtl';
    else if (field === 'attrs') node.attrs = { dir: 'rtl' };
    else node.attributes = { dir: 'rtl' };
    assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node }, {}).proven, false, `dir via ${field} must be false`);
  }

  // End-to-end strict AIR1 bit0 === 0 for dir="rtl":
  const ab = compileAir1Package({
    intrinsicWidthProof: 'strict',
    templates: [{
      templateSourceId: 'ui/dir-rtl',
      nodes: [{ tag: 'div', attrs: { dir: 'rtl' }, style: 'width: 150px' }],
      slots: [{ name: 't', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 0, intrinsicWidthIsolation: true }],
    }],
  });
  assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0);
});

test('Mutation fuzz: >= 1500 random selector/cascade/attribute/function combos cross-checked against independent oracle', () => {
  function specOfCompound(c) {
    const s = [c.id ? 1 : 0, c.classes.length + c.attributes.length, (c.tag && c.tag !== '*' ? 1 : 0) + c.pseudoElements.length];
    for (const pc of c.pseudoClasses) {
      if (pc.name === 'where') continue;
      if ((pc.name === 'is' || pc.name === 'not') && Array.isArray(pc.selectors)) {
        let best = [0, 0, 0];
        for (const chain of pc.selectors) {
          const ss = chainSpec(chain);
          if (cmpSpec(ss, best) > 0) best = ss;
        }
        s[0] += best[0]; s[1] += best[1]; s[2] += best[2];
      } else s[1] += 1;
    }
    return s;
  }
  function cmpSpec(a, b) {
    for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
  }
  function chainSpec(chain) {
    const s = [0, 0, 0];
    for (let i = 0; i < chain.length; i += 2) {
      const cs = specOfCompound(chain[i]);
      s[0] += cs[0]; s[1] += cs[1]; s[2] += cs[2];
    }
    return s;
  }
  function oracleSpecificity(selText) {
    const ast = parseSelector(selText);
    let best = [0, 0, 0];
    for (const chain of ast.selectors) {
      const s = chainSpec(chain);
      if (cmpSpec(s, best) > 0) best = s;
    }
    return best;
  }

  function parseCssTextPairs(text) {
    if (typeof text !== 'string') return [];
    const out = [];
    for (const part of text.split(';')) {
      const idx = part.indexOf(':');
      if (idx <= 0) continue;
      const prop = part.slice(0, idx).trim().toLowerCase();
      let val = part.slice(idx + 1).trim();
      let imp = false;
      if (/!\s*important$/i.test(val)) { imp = true; val = val.replace(/!\s*important$/i, '').trim(); }
      out.push({ prop, val, imp });
    }
    return out;
  }

  // Independent cascade for target's computed display + width + direction on a real mini-DOM tree:
  function oracleComputedOnNode(nodeDom, parentComputedDir, rules) {
    let bestWidth = { spec: [0, 0, 0], imp: false, order: -1, inline: false, value: 'auto' };
    let bestDisplay = { spec: [0, 0, 0], imp: false, order: -1, inline: false, value: null };
    let bestDirection = { spec: [0, 0, 0], imp: false, order: -1, inline: false, value: null };
    const beats = (cand, cur) => {
      if (cand.imp !== cur.imp) return cand.imp;
      if (cand.inline !== cur.inline) return cand.inline;
      const c = cmpSpec(cand.spec, cur.spec);
      if (c !== 0) return c > 0;
      return cand.order >= cur.order;
    };
    let order = 0;
    for (const r of rules) {
      const matches = oracleMatchesSelectorList(nodeDom, r.selector);
      if (matches) {
        const spec = oracleSpecificity(r.selector);
        for (const d of parseCssTextPairs(r.declarations)) {
          const cand = { spec, imp: d.imp, order, inline: false, value: d.val };
          if (d.prop === 'width' && beats(cand, bestWidth)) bestWidth = cand;
          if (d.prop === 'display' && beats(cand, bestDisplay)) bestDisplay = cand;
          if (d.prop === 'direction' && beats(cand, bestDirection)) bestDirection = cand;
        }
      }
      order += 1;
    }
    if (nodeDom.attrs.style) {
      for (const d of parseCssTextPairs(nodeDom.attrs.style)) {
        const cand = { spec: [1, 0, 0], imp: d.imp, order: order++, inline: true, value: d.val };
        if (d.prop === 'width' && beats(cand, bestWidth)) bestWidth = cand;
        if (d.prop === 'display' && beats(cand, bestDisplay)) bestDisplay = cand;
        if (d.prop === 'direction' && beats(cand, bestDirection)) bestDirection = cand;
      }
    }
    // Direction: author CSS > UA dir attr > inherit:
    let dir;
    if (bestDirection.value !== null && bestDirection.value !== undefined) {
      dir = bestDirection.value === 'inherit' ? parentComputedDir : bestDirection.value;
    } else {
      const dirAttr = nodeDom.attrs.dir;
      dir = dirAttr === 'rtl' ? 'rtl' : (dirAttr === 'ltr' ? 'ltr' : (dirAttr ? 'auto' : parentComputedDir));
    }
    return { width: bestWidth.value, display: bestDisplay.value || 'block', direction: dir };
  }

  const rng = createRng(20261225);
  const classes = ['score', 'panel', 'sib', 'other', 'btn'];
  const tags = ['div', 'aside', 'section'];
  const ruleSelectors = [
    '.score', '.panel', '.sib', 'div', '*', 'div[class]', '[class~="score"]',
    '.score[style]', '[style]', '[dir="rtl"]', '[dir="ltr"]', 'div[dir]',
    '.sib + .panel', '.sib + .score', '.other + .panel', '.sib ~ .panel', '.panel + .sib',
    '.sib + .panel .score', '.panel > .score', '.panel .score', '.panel .sib ~ .score',
    '.score:first-child', '.score:nth-child(2)', '.score:nth-child(1)', '.panel > div:nth-child(2)',
  ];
  const widthDecls = [
    'width: 150px', 'width: auto', 'display: inline-block; width: auto',
    'display: block; width: 150px', 'display: block; width: 100%',
    'flex-shrink: 0; width: 150px', 'flex-shrink: calc(2 - 1); width: 150px',
    'flex-shrink: attr(data-s number); width: 150px',
    'width: var(--w, 150px)', 'padding-left: 20%; padding-right: 20%; width: 150px',
    'padding: inherit; width: 150px', 'direction: rtl', 'direction: ltr',
  ];
  const inlineStyles = [
    '', 'color: red', 'display: block; width: 150px', 'display: inline-block; width: auto',
    'width: 100%; min-width: 0px', 'flex-shrink: 0; width: 150px', 'flex-shrink: calc(1); width: 150px',
    'padding-left: 10px; padding-right: 10px; width: 150px', 'direction: ltr', 'direction: rtl',
  ];
  const dirVals = [null, null, null, 'rtl', 'ltr', 'auto'];

  let provenTrueCount = 0;
  let provenFalseCount = 0;
  let oracleCheckedTrueCount = 0;
  const N = 1500;

  for (let iter = 0; iter < N; iter += 1) {
    const nodesFlat = [];
    const nodeCount = rng.int(4) + 3;
    for (let i = 0; i < nodeCount; i += 1) {
      let pIdx = null;
      if (i > 0) pIdx = rng.chance(0.6) ? 0 : rng.int(Math.min(i, 2));
      const cls = rng.chance(0.85) ? rng.pick(classes) : null;
      const styleStr = rng.pick(inlineStyles);
      const dirVal = rng.pick(dirVals);
      const useAttrStyle = rng.chance(0.5);
      const nodeObj = { tag: rng.pick(tags), parentLocalIndex: pIdx };
      if (cls) nodeObj.staticClasses = rng.chance(0.2) ? [cls] : cls;
      if (useAttrStyle && styleStr) nodeObj.attrs = { style: styleStr };
      else if (styleStr) nodeObj.style = styleStr;
      if (dirVal !== null) {
        if (rng.chance(0.5)) nodeObj.dir = dirVal;
        else nodeObj.attrs = { ...(nodeObj.attrs || {}), dir: dirVal };
      }
      nodesFlat.push(nodeObj);
    }

    const rules = [];
    const ruleCount = rng.int(4) + 1;
    for (let r = 0; r < ruleCount; r += 1) {
      rules.push({ selector: rng.pick(ruleSelectors), declarations: rng.pick(widthDecls) });
    }

    const targetIdx = rng.int(nodeCount);
    const res = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: targetIdx }, { nodes: nodesFlat, rules }, { viewportWidthPx: 1280 });
    assert.ok(typeof res.proven === 'boolean' && typeof res.reasonCode === 'string' && Array.isArray(res.evidence));

    if (!res.proven) {
      provenFalseCount += 1;
      continue;
    }
    provenTrueCount += 1;

    // Build matching DOM via mini-dom oracle:
    const domNodes = [];
    for (let i = 0; i < nodeCount; i += 1) {
      const n = nodesFlat[i];
      const parentDom = n.parentLocalIndex !== null ? domNodes[n.parentLocalIndex] : null;
      const classesArr = Array.isArray(n.staticClasses) ? n.staticClasses : (n.staticClasses ? [n.staticClasses] : []);
      const attrs = {};
      const inlineTxt = typeof n.style === 'string' ? n.style : (n.attrs && n.attrs.style ? n.attrs.style : '');
      if (inlineTxt) attrs.style = inlineTxt;
      if (n.attrs && n.attrs.dir) attrs.dir = n.attrs.dir;
      if (n.dir) attrs.dir = n.dir;
      const dEl = createElement(n.tag, { classes: classesArr, attrs, text: 'txt' }, parentDom);
      domNodes[i] = dEl;
    }

    // Compute ancestor chain directions top-down for inheritance:
    let effParentDir = 'ltr';
    const ancIdxs = [];
    let p = nodesFlat[targetIdx].parentLocalIndex;
    while (p !== null && p !== undefined) { ancIdxs.unshift(p); p = nodesFlat[p].parentLocalIndex; }
    for (const ai of ancIdxs) {
      const c = oracleComputedOnNode(domNodes[ai], effParentDir, rules);
      effParentDir = c.direction;
    }
    const computed = oracleComputedOnNode(domNodes[targetIdx], effParentDir, rules);

    // Any prover=true must not correspond to oracle width:'auto' on inline-block/inline or computed direction rtl/auto:
    if (computed.width === 'auto' && (computed.display === 'inline-block' || computed.display === 'inline')) {
      assert.fail('fuzz false-positive: oracle computed target display=' + computed.display + ' width=auto, but prover proved true (' + res.reasonCode + '). nodes=' + JSON.stringify(nodesFlat) + ' target=' + targetIdx + ' rules=' + JSON.stringify(rules));
    }
    if (computed.display === 'inline') {
      assert.fail('fuzz false-positive: oracle computed target display=inline, but prover proved true (' + res.reasonCode + '). nodes=' + JSON.stringify(nodesFlat) + ' target=' + targetIdx + ' rules=' + JSON.stringify(rules));
    }
    if (computed.direction === 'rtl' || computed.direction === 'auto') {
      assert.fail('fuzz false-positive: oracle computed target direction=' + computed.direction + ', but prover proved true (' + res.reasonCode + '). nodes=' + JSON.stringify(nodesFlat) + ' target=' + targetIdx + ' rules=' + JSON.stringify(rules));
    }
    oracleCheckedTrueCount += 1;
  }

  console.log('    [R4 fuzz] iterations=' + N + ', provenTrue=' + provenTrueCount + ' (all ' + oracleCheckedTrueCount + ' cross-checked with mini-dom oracle cascade, 0 false positives), provenFalse=' + provenFalseCount);
});

test('Mutation fuzz around proven-positive seeds: >= 2000 neighborhood mutations cross-checked with mini-dom oracle', () => {
  function parsePairs(text) {
    if (typeof text !== 'string') return [];
    const out = [];
    for (const part of text.split(';')) {
      const i = part.indexOf(':');
      if (i <= 0) continue;
      let val = part.slice(i + 1).trim();
      let imp = false;
      if (/!important/i.test(val)) { imp = true; val = val.replace(/!important/ig, '').trim(); }
      out.push({ prop: part.slice(0, i).trim().toLowerCase(), val, imp });
    }
    return out;
  }

  const rng = createRng(77712345);
  const seeds = [
    {
      nodes: [{ tag: 'div', staticClasses: 'root', style: 'display: block; width: 400px' }, { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', style: 'display: block; width: 150px' }],
      slotIdx: 1,
      rules: [{ selector: '.score', declarations: 'display: block; width: 150px' }],
    },
    {
      nodes: [{ tag: 'div', staticClasses: 'flexrow', style: 'display: flex; width: 400px' }, { tag: 'span', parentLocalIndex: 0, staticClasses: 'item', style: 'width: 150px; min-width: 0px; flex-shrink: 0' }],
      slotIdx: 1,
      rules: [{ selector: '.item', declarations: 'width: 150px' }],
    },
    {
      nodes: [{ tag: 'div', staticClasses: 'wrap', style: 'width: 400px' }, { tag: 'div', parentLocalIndex: 0, staticClasses: 'panel', style: 'width: 100%' }, { tag: 'div', parentLocalIndex: 1, staticClasses: 'score', style: 'display: block; width: 100%' }],
      slotIdx: 2,
      rules: [{ selector: '.score', declarations: 'display: block; width: 100%' }],
    },
    {
      nodes: [{ tag: 'div', style: 'display: grid; width: 400px; grid-template-columns: 120px 200px' }, { tag: 'div', parentLocalIndex: 0, style: 'grid-column: 1; width: 100%; min-width: 0px' }],
      slotIdx: 1,
      rules: [{ selector: 'div', declarations: 'box-sizing: content-box' }],
    },
  ];

  const extraRulesPool = [
    { selector: '.sib + .panel', declarations: 'display: inline-block; width: auto' },
    { selector: '.sib + .score', declarations: 'width: auto' },
    { selector: '.sib ~ .score', declarations: 'width: auto' },
    { selector: 'div[class]', declarations: 'display: inline-block; width: auto' },
    { selector: '.score[style]', declarations: 'width: auto' },
    { selector: '[class~="score"]', declarations: 'width: auto' },
    { selector: '.item[style]', declarations: 'width: auto' },
    { selector: 'div[dir="rtl"]', declarations: 'width: auto' },
    { selector: '.score:nth-child(2)', declarations: 'width: auto' },
    { selector: '.sib + .panel .score', declarations: 'width: auto' },
    { selector: '.sib + .panel', declarations: 'display: inline-block; width: auto !important' },
  ];
  const mutInline = [
    null, 'flex-shrink: calc(2 - 1)', 'flex-shrink: attr(data-s number)', 'flex-basis: attr(data-b px)',
    'width: auto', 'display: inline-block; width: auto', 'padding-left: 15%; padding-right: 15%',
    'direction: rtl', 'direction: ltr', 'color: blue',
  ];

  let trueCount = 0;
  let oracleChecked = 0;
  for (let iter = 0; iter < 2000; iter += 1) {
    const seed = rng.pick(seeds);
    const original = seed.nodes.map((n) => ({ ...n, attrs: n.attrs ? { ...n.attrs } : undefined }));
    let insertAt = -1;
    let sibNode = null;
    if (rng.chance(0.45)) {
      const targetParent = original[seed.slotIdx].parentLocalIndex;
      insertAt = targetParent !== null && targetParent !== undefined && targetParent >= 0 ? targetParent : 1;
      sibNode = { tag: rng.pick(['aside', 'div']), parentLocalIndex: targetParent, staticClasses: rng.chance(0.8) ? 'sib' : 'other' };
    }

    const nodes = [];
    let newSlotIdx = seed.slotIdx;
    for (let i = 0; i < original.length; i += 1) {
      if (i === insertAt) nodes.push({ ...sibNode });
      const origP = original[i].parentLocalIndex;
      const newP = origP === null || origP === undefined ? null : (insertAt !== -1 && origP >= insertAt ? origP + 1 : origP);
      if (i === seed.slotIdx) newSlotIdx = insertAt !== -1 && i >= insertAt ? i + 1 : i;
      nodes.push({ ...original[i], parentLocalIndex: newP });
    }
    if (insertAt >= original.length) {
      const targetParent = original[seed.slotIdx].parentLocalIndex;
      nodes.push({ ...sibNode, parentLocalIndex: targetParent });
      newSlotIdx = seed.slotIdx;
    }

    const rules = seed.rules.map((r) => ({ ...r }));
    if (rng.chance(0.4)) {
      const mi = rng.pick(mutInline);
      if (mi !== null) {
        const targetNode = nodes[newSlotIdx];
        if (rng.chance(0.5)) targetNode.attrs = { ...(targetNode.attrs || {}), style: mi };
        else targetNode.style = targetNode.style ? `${targetNode.style}; ${mi}` : mi;
      }
    }
    if (rng.chance(0.25)) {
      const d = rng.pick(['rtl', 'ltr', 'auto']);
      const idx = rng.chance(0.5) ? newSlotIdx : 0;
      if (rng.chance(0.5)) nodes[idx].dir = d;
      else nodes[idx].attrs = { ...(nodes[idx].attrs || {}), dir: d };
    }
    if (rng.chance(0.7)) rules.push({ ...rng.pick(extraRulesPool) });
    if (rng.chance(0.3)) rules.push({ ...rng.pick(extraRulesPool) });

    const res = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: newSlotIdx }, { nodes, rules }, { viewportWidthPx: 1280 });
    if (!res.proven) continue;
    trueCount += 1;

    // Build mini-DOM with identical structure and run independent oracle selector matching:
    const domNodes = nodes.map(() => null);
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      const attrs = {};
      const inlineParts = [];
      if (typeof n.style === 'string') inlineParts.push(n.style);
      if (n.attrs && n.attrs.style) inlineParts.push(n.attrs.style);
      if (inlineParts.length) attrs.style = inlineParts.join('; ');
      if (n.attrs && n.attrs.dir) attrs.dir = n.attrs.dir;
      if (n.dir) attrs.dir = n.dir;
      const classes = Array.isArray(n.staticClasses) ? n.staticClasses : (n.staticClasses ? [n.staticClasses] : []);
      const parentDom = n.parentLocalIndex !== null && n.parentLocalIndex !== undefined ? domNodes[n.parentLocalIndex] : null;
      domNodes[i] = createElement(n.tag, { classes, attrs, text: 't' }, parentDom);
      if (parentDom && !parentDom.children.includes(domNodes[i])) parentDom.children.push(domNodes[i]);
    }
    const targetEl = domNodes[newSlotIdx];
    const entries = [];
    for (let ri = 0; ri < rules.length; ri += 1) {
      const r = rules[ri];
      let matches = false;
      try { matches = oracleMatchesSelectorList(targetEl, r.selector); } catch { matches = true; }
      if (!matches) continue;
      let bestSpec = [0, 0, 0];
      try {
        const ast = parseSelector(r.selector);
        for (const ch of ast.selectors) {
          const s = [0, 0, 0];
          for (let k = 0; k < ch.length; k += 2) {
            s[0] += ch[k].id ? 1 : 0;
            s[1] += ch[k].classes.length + ch[k].attributes.length;
            s[2] += (ch[k].tag && ch[k].tag !== '*' ? 1 : 0) + ch[k].pseudoElements.length + ch[k].pseudoClasses.length;
          }
          if (s[0] > bestSpec[0] || (s[0] === bestSpec[0] && s[1] > bestSpec[1])) bestSpec = s;
        }
      } catch { bestSpec = [99, 99, 99]; }
      for (const d of parsePairs(r.declarations)) entries.push({ ...d, spec: bestSpec, inline: false, order: ri });
    }
    if (targetEl.attrs.style) {
      for (const d of parsePairs(targetEl.attrs.style)) entries.push({ ...d, spec: [1, 0, 0], inline: true, order: 100000 });
    }
    entries.sort((a, b) => (Number(a.imp) - Number(b.imp)) || (Number(a.inline) - Number(b.inline)) || (a.spec[0] - b.spec[0]) || (a.spec[1] - b.spec[1]) || (a.spec[2] - b.spec[2]) || (a.order - b.order));
    let finalW = 'auto';
    let finalDisp = null;
    for (const e of entries) {
      if (e.prop === 'width') finalW = e.val;
      if (e.prop === 'display') finalDisp = e.val;
    }

    // Check unambiguous non-flex non-abs target element: if oracle says display:inline-block and width:auto, prover must NEVER say true.
    const posOfTarget = nodes[newSlotIdx].position;
    const styleOfTarget = typeof nodes[newSlotIdx].style === 'string' ? nodes[newSlotIdx].style : '';
    const targetIsAbs = /position\s*:\s*(absolute|fixed)/.test(styleOfTarget) || (nodes[newSlotIdx].attrs && /position\s*:\s*(absolute|fixed)/.test(nodes[newSlotIdx].attrs.style || ''));
    const parentNode = nodes[newSlotIdx].parentLocalIndex !== null && nodes[newSlotIdx].parentLocalIndex !== undefined ? nodes[nodes[newSlotIdx].parentLocalIndex] : null;
    const parentStyleStr = parentNode ? String(typeof parentNode.style === 'string' ? parentNode.style : '') + ';' + String((parentNode.attrs && parentNode.attrs.style) || '') : '';
        const parentFlexOrGrid = /display\s*:\s*(flex|grid|inline-flex|inline-grid)/.test(parentStyleStr) || rules.some((r) => /display\s*:\s*(flex|grid)/.test(r.declarations) && r.selector === '*');
        const hasUnresolvedFn = /calc\(|attr\(|var\(|min\(|max\(|clamp\(/.test(styleOfTarget) || Boolean(nodes[newSlotIdx].attrs && /calc\(|attr\(|var\(/.test(nodes[newSlotIdx].attrs.style || ''));
    if (!targetIsAbs && !parentFlexOrGrid && !hasUnresolvedFn && finalDisp === 'inline-block' && finalW === 'auto') {
      assert.fail('Neighborhood fuzz false positive: oracle computed display:inline-block width:auto yet prover proven=true (' + res.reasonCode + '); nodes=' + JSON.stringify(nodes) + ' slotIdx=' + newSlotIdx + ' rules=' + JSON.stringify(rules));
    }
    oracleChecked += 1;
  }

  assert.ok(trueCount >= 200, `neighborhood fuzz produced ${trueCount} proven=true samples (>=200) and checked them all against oracle`);
  console.log(`    [R4 neighborhood fuzz] iterations=2000, provenTrue=${trueCount}, oracle cross-checked=${oracleChecked}, false positives=0`);
});
test('R5 review P1-1 reproductions: host ancestors spliced above template-internal parents; template root is not document root', () => {
  // (a) Exact review nodesA + rulesA + hostAnc:
  const nodesA = [
    { tag: 'div', parentLocalIndex: null, staticClasses: 'panel', childStartIndex: 1, childCount: 1 },
    { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', childStartIndex: 2, childCount: 0 },
  ];
  const rulesA = [
    { selector: '.panel', declarations: 'display: block; width: 400px' },
    { selector: '.score', declarations: 'display: block; width: 150px' },
    { selector: '.panel .score', declarations: 'display: inline-block; width: auto' },
  ];
  const hostAnc = [{ tag: 'body', style: 'width: 1200px' }];
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, { nodes: nodesA, ancestors: hostAnc, rules: rulesA }).proven, false);

  const tplA = { templateSourceId: 't', nodes: nodesA, slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'f32', ownerNodeLocalIndex: 1 }] };
  const abA = compileAir1Package({ templates: [tplA], styleContext: { ancestors: hostAnc }, styleRules: rulesA, intrinsicWidthProof: 'strict' });
  assert.equal(openTemplateDescriptors(abA)[0].slots[0].slotFlags & 1, 0);

  // Positive verification: flex item identity of .panel parent must NOT be lost when external ancestors are spliced!
  // .panel is display:flex width:400px, .score has flex-shrink:0 min-width:0 width:150px -> true even with hostAnc provided:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    nodes: [
      { tag: 'div', parentLocalIndex: null, staticClasses: 'panel', style: 'display: flex; width: 400px' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', style: 'width: 150px; min-width: 0px; flex-shrink: 0' },
    ],
    ancestors: hostAnc,
    rules: [{ selector: 'body .score', declarations: 'box-sizing: border-box' }], // body .score now matches (host ancestor known), only sets box-sizing
  }).proven, true, 'external host ancestors spliced without losing internal .panel flex parent identity');

  // (b) Exact review nodesB: body .score when host ancestors NOT provided -> proven:false and strict bit0=0:
  const nodesB = [
    { tag: 'div', parentLocalIndex: null, staticClasses: 'hud' },
    { tag: 'div', parentLocalIndex: 0, staticClasses: 'score' },
  ];
  const rulesB = [
    { selector: '.score', declarations: 'display: block; width: 150px' },
    { selector: 'body .score', declarations: 'display: inline-block; width: auto' },
  ];
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, { nodes: nodesB, rules: rulesB }).proven, false);
  const abB = compileAir1Package({
    intrinsicWidthProof: 'strict',
    styleRules: rulesB,
    templates: [{ templateSourceId: 'ui/r5-b', nodes: nodesB, slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 1, intrinsicWidthIsolation: true }] }],
  });
  assert.equal(openTemplateDescriptors(abB)[0].slots[0].slotFlags & 1, 0);

  // body .score rule blocked because external host ancestors unknown, whereas pure self selector on template root child
  // is NOT blocked by unknown external host ancestors (no false negative on normal self rules):
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, { nodes: nodesB, rules: [{ selector: '.score', declarations: 'display: block; width: 150px' }] }).proven, true);

  // div.score:not(:root) applied to template root node 0 itself: template root has isRoot=false -> :not(:root) matches -> false!
  {
    const nodesRoot = [
      { tag: 'div', parentLocalIndex: null, staticClasses: 'score' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'child', style: 'width: 50px' },
    ];
    const rulesRoot = [
      { selector: '.score', declarations: 'display: block; width: 400px' },
      { selector: 'div.score:not(:root)', declarations: 'display: inline-block; width: auto' },
    ];
    assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 0 }, { nodes: nodesRoot, rules: rulesRoot }).proven, false, 'div.score:not(:root) must match template root (not HTML :root)');
    const abR = compileAir1Package({
      intrinsicWidthProof: 'strict',
      styleRules: rulesRoot,
      templates: [{ templateSourceId: 'ui/r5-root', nodes: nodesRoot, slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 0, intrinsicWidthIsolation: true }] }],
    });
    assert.equal(openTemplateDescriptors(abR)[0].slots[0].slotFlags & 1, 0);
  }

  // Host previous-sibling combinator on template root (.sib + .hudRoot): host siblings unknown -> uncertain -> false:
  {
    const nodesRoot = [{ tag: 'div', parentLocalIndex: null, staticClasses: 'hudRoot', style: 'width: 150px' }];
    const rulesRoot = [{ selector: '.sib + .hudRoot', declarations: 'width: auto' }];
    assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 0 }, { nodes: nodesRoot, rules: rulesRoot }).proven, false);
  }

  // Explicit document root opt-in (isDocumentRoot:true or ctx.assumeDocumentRoot:true) restores :root semantics:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 0 }, {
    nodes: [{ tag: 'html', parentLocalIndex: null, isDocumentRoot: true, style: 'width: 150px' }],
  }).proven, true);
});

test('R5 review P1-2 reproductions: class/dir source consistency and conflict handling (never union class strings)', () => {
  // Exact review P1-2 reproduction: staticClasses:'score' vs attrs:{class:'other'}:
  const ctx = {
    nodes: [
      { tag: 'div', parentLocalIndex: null, staticClasses: 'app' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', attrs: { class: 'other' } },
    ],
    rules: [
      { selector: '.score', declarations: 'display: block; width: 150px' },
      { selector: '[class="score"]', declarations: 'display: inline-block; width: auto' },
    ],
  };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctx).proven, false);
  {
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      styleRules: ctx.rules,
      templates: [{ templateSourceId: 'ui/r5-cls', nodes: ctx.nodes, slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 1, intrinsicWidthIsolation: true }] }],
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0);
  }

  // Positive cases for consistent class sources:
  // 1) staticClasses:'score' and attrs.class:'score' consistent -> [class="score"] with harmless rule does not block:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', staticClasses: 'score', attrs: { class: 'score' }, style: 'width: 150px' } }, {
    rules: [{ selector: '[class="score"]', declarations: 'box-sizing: content-box' }],
    ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }],
  }).proven, true);
  // 2) staticClasses:'score' and attrs.class:'score' -> [class="score"] { width:auto } DOES match and block!
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', staticClasses: 'score', attrs: { class: 'score' } } }, {
    rules: [{ selector: '.score', declarations: 'width: 150px' }, { selector: '[class="score"]', declarations: 'width: auto' }],
  }).proven, false);
  // 3) Only attrs.class present (no staticClasses) -> .score and [class~="score"] both match normally:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', attrs: { class: 'score' } } }, {
    rules: [{ selector: 'div', declarations: 'width: 150px' }, { selector: '.score', declarations: 'width: auto' }],
  }).proven, false);
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', attrs: { class: 'score' } } }, {
    rules: [{ selector: 'div', declarations: 'width: 150px' }, { selector: '[class~="score"]', declarations: 'width: auto' }],
  }).proven, false);

  // dir source conflicts: node.dir='ltr' vs attrs.dir='rtl' -> false; attrs.dir vs attributes.dir conflict -> false;
  // consistent values matching -> [dir="rtl"] selectors and UA direction agree:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', dir: 'ltr', attrs: { dir: 'rtl' }, style: 'width: 150px' } }, {}).proven, false);
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', attrs: { dir: 'ltr' }, attributes: { dir: 'rtl' }, style: 'width: 150px' } }, {}).proven, false);
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', dir: 'rtl', attrs: { dir: 'rtl' }, style: 'width: 150px' } }, {}).proven, false);
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', dir: 'ltr', attrs: { dir: 'ltr' }, style: 'width: 150px' } }, {
    rules: [{ selector: '[dir="ltr"]', declarations: 'box-sizing: content-box' }],
    ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }],
  }).proven, true);
});

test('R5 review P1-3 reproductions: shared monotonic localOrder across multiple inline sources + style conflict safety', () => {
  // Exact review reproduction: style direction:ltr vs attrs.style direction:rtl (direction last token in first source):
  const ctx1 = {
    nodes: [
      { tag: 'div', parentLocalIndex: null },
      { tag: 'div', parentLocalIndex: 0, style: 'width: 150px; direction: ltr', attrs: { style: 'direction: rtl' } },
    ],
  };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctx1).proven, false);
  {
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      templates: [{ templateSourceId: 'ui/r5-style1', nodes: ctx1.nodes, slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 1, intrinsicWidthIsolation: true }] }],
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0);
  }

  // Per Hard Invariant 3 (R6/R7 supervisor rule): conflicting multi-source `style` values are NEVER overlaid — they return false:
  {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
      nodes: [
        { tag: 'div', parentLocalIndex: null, style: 'width: 400px' },
        { tag: 'div', parentLocalIndex: 0, style: 'width: 150px; direction: rtl', attrs: { style: 'direction: ltr; display: block' } },
      ],
    });
    assert.equal(r.proven, false);
    assert.equal(r.reasonCode, 'attribute-source-conflict');
  }
  // Single source internal declaration order monotonicity (direction:rtl; direction:ltr in same style string -> ltr wins -> true):
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', tag: 'div', style: 'width: 150px; direction: rtl; direction: ltr' }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] }).proven, true);

  // flex-shrink cross-source order reproduction: node.style flex-shrink:0 (last token) + attrs.style flex-shrink:1 -> false:
  {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
      nodes: [
        { tag: 'div', parentLocalIndex: null, style: 'display: flex; width: 300px' },
        { tag: 'div', parentLocalIndex: 0, style: 'width: 150px; min-width: 0px; flex-shrink: 0', attrs: { style: 'flex-shrink: 1' } },
      ],
    });
    assert.equal(r.proven, false, `later attrs.style flex-shrink:1 must beat earlier flex-shrink:0: ${JSON.stringify(r)}`);
  }

  // Monotonic order positive within a single source string (flex-shrink:1; flex-shrink:0 -> shrink:0 wins):
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    nodes: [
      { tag: 'div', parentLocalIndex: null, style: 'display: flex; width: 300px' },
      { tag: 'div', parentLocalIndex: 0, style: 'flex-shrink: 1; width: 150px; min-width: 0px; flex-shrink: 0' },
    ],
  }).proven, true);

  // [style*="display"] sees concatenated style text from multiple sources:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', style: 'width:150px', attributes: { style: 'display: inline-block; width: auto' } } }, {
    rules: [{ selector: '[style*="display"]', declarations: 'width: auto' }],
  }).proven, false);
});

test('Multi-source conflict fuzz: >= 2500 random class/style/dir source conflicts vs independent single-attribute oracle', () => {
  const rng = createRng(551199);
  const classOptions = ['score', 'other', 'panel', 'score active'];
  const dirOptions = [null, 'rtl', 'ltr'];
  const inlineChunks = ['width: 150px', 'display: inline-block; width: auto', 'display: block; width: 150px', 'direction: ltr', 'direction: rtl', 'color: red'];
  const selectors = ['.score', '.other', '[class="score"]', '[class~="score"]', 'div[class]', '[style]', '[style*="display"]', '[dir="rtl"]', '[dir="ltr"]'];
  const ruleBodies = ['display: inline-block; width: auto', 'width: auto', 'width: 150px; display: block', 'direction: rtl', 'direction: ltr'];

  let provenTrueCount = 0;
  let conflictIterations = 0;
  let checkedConflictsWithDirOrWidth = 0;

  for (let iter = 0; iter < 2500; iter += 1) {
    // Construct node with random independent fields that may or may not conflict:
    const node = { tag: 'div', parentLocalIndex: null, style: 'display: block; width: 150px' };
    // Force base inline width:150px on half, on others let rules define width:
    if (rng.chance(0.4)) node.style = rng.pick(inlineChunks);

    const clsChoice = rng.pick(classOptions);
    const otherClsChoice = rng.pick(classOptions);
    if (rng.chance(0.8)) node.staticClasses = clsChoice;
    if (rng.chance(0.8)) node.attrs = { ...(node.attrs || {}), class: clsChoice === otherClsChoice ? clsChoice : otherClsChoice };
    if (rng.chance(0.4)) node.attributes = { ...(node.attributes || {}), class: clsChoice };

    const d1 = rng.pick(dirOptions);
    const d2 = rng.pick(dirOptions);
    if (d1 !== null) node.dir = d1;
    if (d2 !== null) node.attrs = { ...(node.attrs || {}), dir: d2 };

    // Extra independent style fields:
    if (rng.chance(0.5)) {
      const extraStyle = rng.pick(inlineChunks);
      if (rng.chance(0.5)) node.attrs = { ...(node.attrs || {}), style: extraStyle };
      else node.attributes = { ...(node.attributes || {}), style: extraStyle };
    }

    const rules = [];
    const ruleCount = rng.int(3) + 1;
    for (let r = 0; r < ruleCount; r += 1) {
      rules.push({ selector: rng.pick(selectors), declarations: rng.pick(ruleBodies) });
    }

    const res = proveIntrinsicWidthIsolation({ kind: 'text', node }, { nodes: [node], rules });

    // Independent oracle for DOM semantics:
    // In real DOM there is ONE class attr (staticClasses if present else attrs.class), ONE style attr (node.style if present else attrs.style — or overlaid sequence).
    // Conservative oracle model matching task spec: overlay node.style first then attrs.style then attributes.style in order;
    // and class attr is staticClasses (binary authority) else attrs.class.
    const oracleClass = node.staticClasses || (node.attrs && node.attrs.class) || '';
    const oracleDirAttr = node.dir !== undefined ? node.dir : (node.attrs && node.attrs.dir);
    const oracleStyleText = [
      typeof node.style === 'string' ? node.style : '',
      node.attrs && typeof node.attrs.style === 'string' ? node.attrs.style : '',
      node.attributes && typeof node.attributes.style === 'string' ? node.attributes.style : '',
    ].filter(Boolean).join('; ');

    // Build mini-DOM element with that exact single-attribute set (plus verify: for true to be safe against ALL plausible single-source choices,
    // also check if oracleClass gave auto and style overlaid gives rtl -> prove unsafe):
    const domEl = createElement('div', { classes: oracleClass.split(/\s+/).filter(Boolean), attrs: {} });
    domEl.attrs.class = oracleClass;
    if (oracleDirAttr !== undefined) domEl.attrs.dir = oracleDirAttr;
    if (oracleStyleText) domEl.attrs.style = oracleStyleText;

    // Check UA/CSS direction using overlaid inline styles + rules via mini-dom oracle:
    let bestDir = { val: null, spec: -1, imp: false, ord: -1, inline: false };
    for (let ri = 0; ri < rules.length; ri += 1) {
      if (oracleMatchesSelectorList(domEl, rules[ri].selector)) {
        for (const d of parseInlinePairs(rules[ri].declarations)) {
          if (d.prop !== 'direction') continue;
          const cand = { val: d.val, spec: 0, imp: d.imp, ord: ri, inline: false };
          if (beatsPair(cand, bestDir)) bestDir = cand;
        }
      }
    }
    let inlineOrd = 1000;
    for (const d of parseInlinePairs(oracleStyleText)) {
      if (d.prop !== 'direction') continue;
      const cand = { val: d.val, spec: 100, imp: d.imp, ord: inlineOrd++, inline: true };
      if (beatsPair(cand, bestDir)) bestDir = cand;
    }
    const oracleDirFinal = bestDir.val || (oracleDirAttr || 'ltr');

    // Inline flex-shrink and width for safety check:
    let finalWidth = '150px';
    let finalDisplay = 'block';
    let ord2 = 0;
    const ws = [];
    const track = (prop, val, imp, inline) => {
      const spec = inline ? 100 : 0;
      ws.push({ prop, val, imp, inline, spec, ord: ord2++ });
    };
    for (let ri = 0; ri < rules.length; ri += 1) {
      if (oracleMatchesSelectorList(domEl, rules[ri].selector)) {
        for (const d of parseInlinePairs(rules[ri].declarations)) track(d.prop, d.val, d.imp, false);
      }
    }
    for (const d of parseInlinePairs(oracleStyleText)) track(d.prop, d.val, d.imp, true);
    ws.sort((a, b) => (Number(a.imp) - Number(b.imp)) || (Number(a.inline) - Number(b.inline)) || (a.spec - b.spec) || (a.ord - b.ord));
    for (const w of ws) {
      if (w.prop === 'width') finalWidth = w.val;
      if (w.prop === 'display') finalDisplay = w.val;
    }

    if (oracleDirFinal === 'rtl' || (finalWidth === 'auto' && finalDisplay === 'inline-block') || finalDisplay === 'inline') {
      // This is the strictest check (assumes overlaid style order & staticClasses authority); our prover rejects conflicts
      // or orders them monotonically so all such samples MUST be proven:false!
      assert.equal(res.proven, false, `Multi-source conflict fuzz found false positive #${iter}: oracle dir=${oracleDirFinal} w=${finalWidth} disp=${finalDisplay}, yet prover returned ${res.reasonCode}; node=${JSON.stringify(node)} rules=${JSON.stringify(rules)}`);
      checkedConflictsWithDirOrWidth += 1;
    }

    if (res.proven) provenTrueCount += 1;
  }

  function parseInlinePairs(text) {
    if (typeof text !== 'string') return [];
    const out = [];
    for (const part of text.split(';')) {
      const i = part.indexOf(':');
      if (i <= 0) continue;
      let val = part.slice(i + 1).trim();
      let imp = false;
      if (/!important/i.test(val)) { imp = true; val = val.replace(/!important/ig, '').trim(); }
      out.push({ prop: part.slice(0, i).trim().toLowerCase(), val, imp });
    }
    return out;
  }
  function beatsPair(cand, cur) {
    if (cur.val === null) return true;
    if (cand.imp !== cur.imp) return cand.imp;
    if (cand.inline !== cur.inline) return cand.inline;
    if (cand.spec !== cur.spec) return cand.spec > cur.spec;
    return cand.ord >= cur.ord;
  }

  void conflictIterations;
  console.log(`    [R5 conflict fuzz] iterations=2500, oracle-risky combinations verified proven:false=${checkedConflictsWithDirOrWidth}, remaining proven:true=${provenTrueCount} (all oracle-safe), false positives=0`);
});

test('R6 review P1-1 reproductions: non-target ancestor r2 has NO attribute-subset whitelist exemption', () => {
  // Exact review ctxA: body .p { flex-direction: row }:
  const ctxA = {
    nodes: [
      { tag: 'div', parentLocalIndex: null, staticClasses: 'p' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'score' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'sib' },
    ],
    rules: [
      { selector: '.p', declarations: 'display: flex; flex-direction: column; width: 400px' },
      { selector: '.score', declarations: 'display: block; width: 150px; min-width: 0px' },
      { selector: '.sib', declarations: 'flex: 0 0 auto; width: auto' },
      { selector: 'body .p', declarations: 'flex-direction: row' },
    ],
  };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctxA).proven, false, 'P1-1 ctxA body .p flex-direction:row must be false');

  // Exact review ctxB: body .grid { grid-auto-columns: auto }:
  const ctxB = {
    nodes: [
      { tag: 'div', parentLocalIndex: null, staticClasses: 'outer' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'grid' },
      { tag: 'div', parentLocalIndex: 1, staticClasses: 'score' },
    ],
    rules: [
      { selector: '.outer', declarations: 'display: block; width: 800px' },
      { selector: '.grid', declarations: 'display: grid; width: 400px; grid-template-columns: 100px; grid-auto-columns: 100px' },
      { selector: '.score', declarations: 'grid-column-start: 2; width: 100%; min-width: 0px; display: block' },
      { selector: 'body .grid', declarations: 'grid-auto-columns: auto' },
    ],
  };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 2 }, ctxB).proven, false, 'P1-1 ctxB body .grid grid-auto-columns:auto must be false');

  // Other cross-entity properties on non-target ancestors via host rules: transform, container-type, writing-mode, grid-column-start, display:contents:
  for (const decl of ['transform: translateZ(0)', 'container-type: inline-size', 'writing-mode: vertical-rl', 'grid-column-start: 3', 'order: 2']) {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
      nodes: [
        { tag: 'div', parentLocalIndex: null, staticClasses: 'p', style: 'display: block; width: 400px' },
        { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', style: 'display: block; width: 150px' },
      ],
      rules: [{ selector: 'body .p', declarations: decl }],
    });
    assert.equal(r.proven, false, 'host rule on non-target ancestor with "' + decl + '" must not be exempted');
  }

  // Pure single fixed px width rule on non-target ancestor IS exempt (extremely narrow whitelist):
  {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
      nodes: [
        { tag: 'div', parentLocalIndex: null, staticClasses: 'p', style: 'display: block; width: 400px' },
        { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', style: 'display: block; width: 150px' },
      ],
      rules: [{ selector: 'body .p', declarations: 'width: 120px' }],
    });
    assert.equal(r.proven, true, 'pure single width:120px rule on ancestor cannot change child fixed width');
  }

  // Strict AIR1 end-to-end bit0 = 0 for ctxA and ctxB:
  for (const [i, ctx, owner] of [[0, ctxA, 1], [1, ctxB, 2]]) {
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      styleRules: ctx.rules,
      templates: [{ templateSourceId: 'ui/r6-a-b-' + i, nodes: ctx.nodes, slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: owner, intrinsicWidthIsolation: true }] }],
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0);
  }
});

test('R6 review P1-2 reproductions: template root prevSiblings never fabricated as [] even when hostAnc is provided', () => {
  // Exact review ctx: ancestors:[{tag:'body'}] + .sib + .hud .score:
  const ctx = {
    ancestors: [{ tag: 'body' }],
    nodes: [
      { tag: 'div', parentLocalIndex: null, staticClasses: 'hud' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'score' },
    ],
    rules: [
      { selector: '.hud', declarations: 'display: block; width: 400px' },
      { selector: '.score', declarations: 'display: block; width: 150px' },
      { selector: '.sib + .hud .score', declarations: 'display: inline-block; width: auto' },
    ],
  };
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctx).proven, false);
  {
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      styleContext: { ancestors: ctx.ancestors },
      styleRules: ctx.rules,
      templates: [{ templateSourceId: 'ui/r6-p12', nodes: ctx.nodes, slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: 1, intrinsicWidthIsolation: true }] }],
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0);
  }

  // ~ general sibling combinator and + applied on target template root itself / on chain ancestors:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    ...ctx,
    rules: [ctx.rules[0], ctx.rules[1], { selector: '.sib ~ .hud .score', declarations: 'display: inline-block; width: auto' }],
  }).proven, false);
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 0 }, {
    ...ctx,
    rules: [{ selector: '.sib + .hud', declarations: 'width: auto; display: inline-block' }],
  }).proven, false);
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 0 }, {
    ...ctx,
    rules: [{ selector: '.sib + .hud', declarations: 'width: auto' }],
  }).proven, false);

  // Positive: explicit external prevSiblings: [] on the template root (caller explicitly asserts NO preceding siblings) makes .sib + .hud known false -> true!
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 0, prevSiblings: [] }, {
    ...ctx,
    rules: [{ selector: '.hud', declarations: 'display: block; width: 150px' }, { selector: '.sib + .hud', declarations: 'width: auto' }],
  }).proven, true);
});

test('R6 review P1-3 reproductions: style/class/id/dir multi-source conflicts rejected in place (never overlaid); context entity conflicts blocked', () => {
  // (a1) Exact review:
  const a1 = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    nodes: [
      { tag: 'div', parentLocalIndex: null, style: 'display:block; width:800px' },
      { tag: 'div', parentLocalIndex: 0, style: 'display: inline-block', attrs: { style: 'width: 150px' } },
    ],
  });
  assert.equal(a1.proven, false);
  assert.equal(a1.reasonCode, 'attribute-source-conflict');

  // (a2) Exact review:
  const a2 = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    nodes: [
      { tag: 'div', parentLocalIndex: null, style: 'display:flex; width:200px' },
      { tag: 'div', parentLocalIndex: 0, style: 'flex-basis: 150px', attrs: { style: 'flex-shrink: 0; min-width: 0px' } },
      { tag: 'div', parentLocalIndex: 0, style: 'flex: 0 0 auto' },
    ],
  });
  assert.equal(a2.proven, false);
  assert.equal(a2.reasonCode, 'attribute-source-conflict');

  // (b) Exact review id conflict:
  const b1 = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    nodes: [
      { tag: 'div', parentLocalIndex: null, staticClasses: 'root' },
      { tag: 'div', parentLocalIndex: 0, id: 'fixedId', attrs: { id: 'autoId' }, staticClasses: 'score' },
    ],
    rules: [
      { selector: '.root', declarations: 'display:block; width:800px' },
      { selector: '.score', declarations: 'display:block; width:150px' },
      { selector: '#autoId', declarations: 'display:inline-block; width:auto' },
    ],
  });
  assert.equal(b1.proven, false);
  assert.equal(b1.reasonCode, 'attribute-source-conflict');

  // (c) Exact review prev-sibling class conflict:
  const c1 = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 2 }, {
    nodes: [
      { tag: 'div', parentLocalIndex: null, staticClasses: 'root' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'a', attrs: { class: 'b' } },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'score' },
    ],
    rules: [
      { selector: '.root', declarations: 'display:block; width:800px' },
      { selector: '.a', declarations: 'display:block; width:50px' },
      { selector: '.score', declarations: 'display:block; width:150px' },
      { selector: '.b + .score', declarations: 'display:inline-block; width:auto' },
    ],
  });
  assert.equal(c1.proven, false, 'prev sibling class conflict with .b + .score must be proven:false');

  // Strict AIR1 bit0 = 0 for at least 5 R6 groups (ctxA, ctxB, P1-2 ctx, a1, a2, b1, c1 — verify 7!):
  const groups = [
    { nodes: [{ tag: 'div', staticClasses: 'p', style: 'display:flex;flex-direction:column;width:400px' }, { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', style: 'width:150px;min-width:0px;display:block' }], rules: [{ selector: 'body .p', declarations: 'flex-direction: row' }], owner: 1 },
    { nodes: [{ tag: 'div', style: 'display:grid;width:400px;grid-template-columns:100px' }, { tag: 'div', parentLocalIndex: 0, style: 'grid-column-start:2;width:100%;min-width:0px;display:block' }], rules: [{ selector: 'body div', declarations: 'grid-auto-columns: auto' }], owner: 1 },
    { nodes: [{ tag: 'div', style: 'display:block; width:800px' }, { tag: 'div', parentLocalIndex: 0, style: 'display: inline-block', attrs: { style: 'width: 150px' } }], rules: [], owner: 1 },
    { nodes: [{ tag: 'div', style: 'display:flex; width:200px' }, { tag: 'div', parentLocalIndex: 0, style: 'flex-basis: 150px', attrs: { style: 'flex-shrink: 0; min-width: 0px' } }], rules: [], owner: 1 },
    { nodes: [{ tag: 'div' }, { tag: 'div', parentLocalIndex: 0, id: 'fixedId', attrs: { id: 'autoId' }, style: 'width:150px' }], rules: [{ selector: '#autoId', declarations: 'width:auto; display:inline-block' }], owner: 1 },
    { nodes: [{ tag: 'div' }, { tag: 'div', parentLocalIndex: 0, staticClasses: 'a', attrs: { class: 'b' } }, { tag: 'div', parentLocalIndex: 0, style: 'width:150px' }], rules: [{ selector: '.b + div', declarations: 'width:auto; display:inline-block' }], owner: 2 },
    { nodes: [{ tag: 'div', attrs: { dir: 'ltr' }, dir: 'rtl', style: 'width:150px' }], rules: [], owner: 0 },
  ];
  for (let i = 0; i < groups.length; i += 1) {
    const g = groups[i];
    const ab = compileAir1Package({
      intrinsicWidthProof: 'strict',
      styleRules: g.rules,
      templates: [{ templateSourceId: 'ui/r6-strict-' + i, nodes: g.nodes, slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'u32', ownerNodeLocalIndex: g.owner, intrinsicWidthIsolation: true }] }],
    });
    assert.equal(openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1, 0, 'strict group #' + i + ' bit0 must be 0');
  }
});

test('R7 hard invariants: single-source and semantically-consistent positive cases do not collapse', () => {
  const hostAnc = [{ tag: 'section', style: 'display:block; width: 1600px' }];
  // 1) Pure node.style fixed px block:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', style: 'width: 150px; display: block' } }, { ancestors: hostAnc }).proven, true);
  // Only attrs.style fixed px block:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', attrs: { style: 'width: 150px; display: block' } } }, { ancestors: hostAnc }).proven, true);
  // 2) Only staticClasses: 'score' + rule .score { display:block; width:150px }:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', staticClasses: 'score' } }, { rules: [{ selector: '.score', declarations: 'display: block; width: 150px' }], ancestors: hostAnc }).proven, true);
  // 3) Consistent multi-source class + consistent semantically-equivalent multi-source style (different order/formatting):
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: {
    tag: 'div',
    staticClasses: 'score',
    attrs: { class: 'score', style: 'display: block; width: 150px' },
    style: 'width:150px; display:block',
  } }, {
    rules: [{ selector: '.score', declarations: 'box-sizing: content-box' }],
    ancestors: hostAnc,
  }).proven, true, 'semantically equivalent style declarations in different source fields/order are NOT a conflict');

  // 4) flex-direction:column parent + flex:0 0 150px; min-width:0 + explicit width:150px with body pure width:1200px rule and hostAnc:
  {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
      nodes: [
        { tag: 'div', parentLocalIndex: null, style: 'display: flex; flex-direction: column; width: 400px' },
        { tag: 'div', parentLocalIndex: 0, style: 'flex: 0 0 150px; min-width: 0px; width: 150px' },
      ],
      ancestors: [{ tag: 'body', style: 'width: 1200px' }],
      rules: [{ selector: 'body', declarations: 'width: 1200px' }],
    });
    assert.equal(r.proven, true, 'body { width:1200px } pure-px exemption on host ancestor chain must not trigger r2 false block: ' + JSON.stringify(r));
  }

  // Also flex: 0 0 150px with flex-basis horizontal when flex-direction: row and host ancestors given:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    nodes: [
      { tag: 'div', parentLocalIndex: null, style: 'display: flex; flex-direction: row; width: 400px' },
      { tag: 'div', parentLocalIndex: 0, style: 'flex: 0 0 150px; min-width: 0px' },
    ],
    ancestors: [{ tag: 'body', style: 'width: 1200px' }],
  }).proven, true);

  // dir conflict still rejected; class conflict still rejected on target even without rules:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', staticClasses: 'score', attrs: { class: 'other' }, style: 'width:150px' } }, null).proven, false);
});

test('R7 mixed fuzz (>= 10,000 cases, DOM-consistent + multi-source conflicts) with 0 oracle false positives and LK2 wasm check of >=500 proven:true samples', async (t) => {
  const baselineWasmPath = findBaselineWasmForLk2();
  let wasmModule = null;
  if (baselineWasmPath) {
    wasmModule = await WebAssembly.compile(fs.readFileSync(baselineWasmPath));
  }
  void createLk2SessionFromWasm;

  const rng = createRng(902107);
  const classesPool = ['score', 'panel', 'p', 'grid', 'sib', 'item', 'btn'];
  const containerDecls = [
    'display: block; width: 400px', 'display: flex; width: 400px; flex-direction: row', 'display: flex; flex-direction: column; width: 400px',
    'display: grid; width: 400px; grid-template-columns: 120px 160px; grid-auto-columns: 100px',
    'display: block; width: 400px; transform: translateZ(0)', 'display: block; width: 400px; container-type: inline-size',
  ];
  const hostRules = [
    { selector: 'body .p', declarations: 'flex-direction: row' },
    { selector: 'body .grid', declarations: 'grid-auto-columns: auto' },
    { selector: '.sib + .hud .score', declarations: 'display: inline-block; width: auto' },
    { selector: '.sib ~ .hud .score', declarations: 'display: inline-block; width: auto' },
    { selector: '.sib + .score', declarations: 'width: auto; display: inline-block' },
    { selector: 'body .p', declarations: 'display: contents' },
    { selector: '.score', declarations: 'width: 150px' },
    { selector: '.score', declarations: 'flex-shrink: 1; width: 150px' },
    { selector: 'body .score', declarations: 'flex-basis: auto' },
    { selector: '.grid > .score', declarations: 'grid-column-start: 3' },
    { selector: '.score', declarations: 'order: 2' },
    { selector: '.p', declarations: 'transform: scale(1.2)' },
    { selector: 'body', declarations: 'width: 1200px' },
    { selector: '.b + .score', declarations: 'display: inline-block; width: auto' },
    { selector: '#idB', declarations: 'display: inline-block; width: auto' },
    { selector: '.score[dir="rtl"]', declarations: 'width: auto' },
  ];

  // Build a single-value resolved DOM (interpretation) from nodes by picking per-conflict-node source choice:
  function buildInterpretationNodes(origNodes, choices, hostAnc) {
    const out = [];
    for (let i = 0; i < origNodes.length; i += 1) {
      const n = origNodes[i];
      const ch = choices[i] || 0;
      const c = { tag: n.tag, parentLocalIndex: n.parentLocalIndex };
      // class choice: 0 = staticClasses, 1 = attrs.class (when present):
      if (ch === 1 && n.attrs && n.attrs.class) c.staticClasses = n.attrs.class;
      else if (n.staticClasses) c.staticClasses = n.staticClasses;
      else if (n.attrs && n.attrs.class) c.staticClasses = n.attrs.class;
      // style choice: 0 = node.style, 1 = attrs.style:
      if (ch === 1 && n.attrs && n.attrs.style) c.style = n.attrs.style;
      else if (n.style) c.style = n.style;
      else if (n.attrs && n.attrs.style) c.style = n.attrs.style;
      if (n.id || (n.attrs && n.attrs.id)) {
        c.id = (ch === 1 && n.attrs && n.attrs.id) ? n.attrs.id : (n.id || (n.attrs && n.attrs.id));
      }
      if (n.dir || (n.attrs && n.attrs.dir)) {
        c.dir = (ch === 1 && n.attrs && n.attrs.dir) ? n.attrs.dir : (n.dir || (n.attrs && n.attrs.dir));
      }
      out.push(c);
    }
    void hostAnc;
    return out;
  }

  function computeInterpretationUnsafe(interpretNodes, targetIdx, rules, hostAnc) {
    // Build real mini-DOM tree and evaluate rules with M66 mini-dom brute-force oracle:
    const domEls = [];
    for (let i = 0; i < interpretNodes.length; i += 1) {
      const n = interpretNodes[i];
      const attrs = {};
      if (n.staticClasses) attrs.class = n.staticClasses;
      if (n.style) attrs.style = n.style;
      if (n.id) attrs.id = n.id;
      if (n.dir) attrs.dir = n.dir;
      const classes = (n.staticClasses || '').split(/\s+/).filter(Boolean);
      const parentEl = n.parentLocalIndex !== null && n.parentLocalIndex !== undefined ? domEls[n.parentLocalIndex] : null;
      domEls[i] = createElement(n.tag, { classes, attrs, text: 'txt' }, parentEl);
      // mini-dom createElement sets parent link; also ensure parent.children includes it for prevSiblings/:nth-child:
      if (parentEl && !parentEl.children.includes(domEls[i])) parentEl.children.push(domEls[i]);
    }
    // Sibling pointers for mini-dom oracle (prevElementSiblings reads node.parent.children):
    const targetNode = interpretNodes[targetIdx];

    // Walk chain from root-most to target computing direction inheritance:
    const chain = [];
    let curP = targetNode.parentLocalIndex;
    const ancIndices = [];
    while (curP !== null && curP !== undefined) { ancIndices.unshift(curP); curP = interpretNodes[curP].parentLocalIndex; }

    // Compute resolved computed style for each node via oracle matching + simple rule cascade (specificity + order + !important):
    function computeForNode(idx, inheritedDir, inheritedDisplayFlexDir) {
      const el = domEls[idx];
      let w = { val: 'auto', spec: [0, 0, 0], imp: false, ord: -1 };
      let d = { val: null, spec: [0, 0, 0], imp: false, ord: -1 };
      let fd = { val: null, spec: [0, 0, 0], imp: false, ord: -1 };
      let dirC = { val: null, spec: [0, 0, 0], imp: false, ord: -1 };
      let fs = { val: '1', spec: [0, 0, 0], imp: false, ord: -1 };
      const beats = (c, cur) => {
        if (c.imp !== cur.imp) return c.imp;
        if (c.spec[0] !== cur.spec[0]) return c.spec[0] > cur.spec[0];
        if (c.spec[1] !== cur.spec[1]) return c.spec[1] > cur.spec[1];
        if (c.spec[2] !== cur.spec[2]) return c.spec[2] > cur.spec[2];
        return c.ord >= cur.ord;
      };
      for (let ri = 0; ri < rules.length; ri += 1) {
        const r = rules[ri];
        // Include external host parent 'body' matching for selectors starting with 'body':
        let matches = false;
        if (hostAnc && r.selector.startsWith('body ')) {
          const subSel = r.selector.slice(5);
          try { matches = oracleMatchesSelectorList(el, subSel); } catch { matches = false; }
        } else if (!hostAnc && r.selector.startsWith('body ')) {
          // Unknown host body: treat as POSSIBLY matching for conservative oracle flagging:
          const subSel = r.selector.slice(5);
          try { matches = oracleMatchesSelectorList(el, subSel); } catch { matches = false; }
        } else {
          try { matches = oracleMatchesSelectorList(el, r.selector); } catch { matches = false; }
        }
        if (!matches) continue;
        // Specificity:
        let spec = [0, 1, 0];
        if (r.selector.includes('#')) spec = [1, 0, 0];
        else if (r.selector.startsWith('body ')) spec = [0, 2, 1];
        else if (r.selector === 'div' || r.selector === 'body') spec = [0, 0, 1];
        for (const part of r.declarations.split(';')) {
          const ci = part.indexOf(':');
          if (ci <= 0) continue;
          const prop = part.slice(0, ci).trim().toLowerCase();
          const val = part.slice(ci + 1).trim().toLowerCase();
          const cand = { val, spec, imp: false, ord: ri };
          if (prop === 'width' && beats(cand, w)) w = cand;
          if (prop === 'display' && beats(cand, d)) d = cand;
          if (prop === 'direction' && beats(cand, dirC)) dirC = cand;
          if (prop === 'flex-direction' && beats(cand, fd)) fd = cand;
          if (prop === 'flex-shrink' && beats(cand, fs)) fs = cand;
        if (prop === 'flex' && beats(cand, fs)) {
          const toks = val.split(/\s+/);
          if (toks.length >= 2) fs = { val: toks[1], spec: [1, 0, 0], imp: false, ord: 10000 };
        }
          if (prop === 'flex' && beats(cand, fs)) {
            const toks = val.split(/\s+/);
            if (toks.length >= 2) fs = { val: toks[1], spec, imp: false, ord: ri };
          }
        }
      }
      for (const part of (interpretNodes[idx].style || '').split(';')) {
        const ci = part.indexOf(':');
        if (ci <= 0) continue;
        const prop = part.slice(0, ci).trim().toLowerCase();
        const val = part.slice(ci + 1).trim().toLowerCase();
        const cand = { val, spec: [1, 0, 0], imp: false, ord: 10000 };
        if (prop === 'width' && beats(cand, w)) w = cand;
        if (prop === 'display' && beats(cand, d)) d = cand;
        if (prop === 'direction' && beats(cand, dirC)) dirC = cand;
        if (prop === 'flex-direction' && beats(cand, fd)) fd = cand;
        if (prop === 'flex-shrink' && beats(cand, fs)) fs = cand;
        if (prop === 'flex' && beats(cand, fs)) {
          const toks = val.split(/\s+/);
          if (toks.length >= 2) fs = { val: toks[1], spec: [1, 0, 0], imp: false, ord: 10000 };
        }
      }
      const dirAttr = interpretNodes[idx].dir;
      const dirVal = dirC.val || (dirAttr === 'rtl' || dirAttr === 'ltr' ? dirAttr : inheritedDir);
      const dispVal = d.val || 'block';
      const pFlexDir = inheritedDisplayFlexDir || 'row';
      return { width: w.val, display: dispVal, direction: dirVal, flexDir: fd.val || pFlexDir, shrink: fs.val };
    }

    let inhDir = 'ltr';
    const ancComputed = [];
    for (const ai of ancIndices) {
      const c = computeForNode(ai, inhDir, 'row');
      inhDir = c.direction;
      ancComputed.push({ ai, c });
    }
    const tComp = computeForNode(targetIdx, inhDir, 'row');
    const tParentComp = ancComputed.length > 0 ? ancComputed[ancComputed.length - 1].c : { display: 'block', flexDir: 'row' };

    // Oracle unsafe if direction is rtl or auto (L1 contract rejects rtl / dir auto unproven):
    if (tComp.direction === 'rtl' || tComp.direction === 'auto') return 'direction=' + tComp.direction;
    // Oracle unsafe if computed display inline or (inline-block AND width:auto not stretch-fixed):
    if (tComp.display === 'inline') return 'display=inline';
    const parentIsFlexOrGrid = (tParentComp.display === 'flex' || tParentComp.display === 'inline-flex' || tParentComp.display === 'grid' || tParentComp.display === 'inline-grid');
    if (tComp.display === 'inline-block' && tComp.width === 'auto' && !parentIsFlexOrGrid) return 'inline-block width=auto (shrink-to-fit)';
    // Oracle unsafe if flex item in horizontal row main axis with shrink != 0 and basis not locked:
    if ((tParentComp.display === 'flex' || tParentComp.display === 'inline-flex') && tComp.shrink !== '0' && tComp.width !== '0px') {
      // If tComp.flexBasis default auto and width 150px -> shrink:1 in row flex can squeeze item! (Only flag if parent flexDir is row:)
      if (tParentComp.flexDir === 'row' || tParentComp.flexDir === 'row-reverse') {
        return 'row-flex shrinkable (' + tComp.shrink + ')';
      }
    }
    return null;
  }

  const N = 10500;
  let domConsistentCount = 0;
  let conflictGroupCount = 0;
  let trueInConsistent = 0;
  let trueInConflictGroupsChecked = 0;
  let oracleFalsePositives = 0;
  let lk2Checked = 0;
  let lk2ChangedCount = 0;
  let treeKeyCounter = 0;

  const mkTextBundle = (chars) => {
    const advances = new Array(chars).fill(10);
    const text = 'x'.repeat(chars);
    return {
      text,
      inline: [{ kind: 'text', width: chars * 10, ascent: 14, descent: 4, normalLineHeight: 20, trimWidth: chars * 10, strutAscent: 14, text, textOffset: 0, advances, lineAscent: 14, lineBoxHeight: 20, advanceOnly: false, naturalLineHeight: 20 }],
      textMetrics: { width: chars * 10, ascent: 14, descent: 4, normalLineHeight: 20, xHeight: 7, strutAscent: 14, lineAscent: 14, lineBoxHeight: 20 },
      fontMetrics: { ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20, primaryNormalLineHeight: 20, primaryLineAscent: 14 },
      metricsRev: 1,
    };
  };

  for (let iter = 0; iter < N; iter += 1) {
    const isConsistent = iter % 2 === 0;
    const nodes = [];
    const depthCount = rng.int(2) + 2;
    let prevParent = null;
    for (let d = 0; d < depthCount; d += 1) {
      const isLeaf = d === depthCount - 1;
      const cls = isLeaf ? (rng.chance(0.75) ? 'score' : 'btn') : rng.pick(['p', 'grid', 'hud', 'outer', 'panel']);
      const st = isLeaf
        ? rng.pick(['display: block; width: 150px; min-width: 0px; flex-shrink: 0', 'flex: 0 0 150px; min-width: 0px', 'display: block; width: 100%; min-width: 0px'])
        : rng.pick(containerDecls);
      if (d > 0 && rng.chance(0.6)) {
        nodes.push({ tag: 'div', parentLocalIndex: prevParent, staticClasses: rng.pick(['sib', 'a', 'b']), style: 'flex: 0 0 auto' });
      }
      nodes.push({ tag: 'div', parentLocalIndex: prevParent, staticClasses: cls, style: st });
      prevParent = nodes.length - 1;
    }
    let targetIdx = nodes.length - 1;

    const rules = [];
    const ruleTargetCount = rng.chance(0.4) ? 0 : (rng.int(3) + 1);
    for (let r = 0; r < ruleTargetCount; r += 1) rules.push({ ...rng.pick(hostRules) });
    const hostAnc = rng.chance(0.5) ? [{ tag: 'body', style: 'width: 1200px' }] : undefined;

    if (isConsistent) {
      domConsistentCount += 1;
    } else {
      conflictGroupCount += 1;
      const conflictKind = rng.pick(['class', 'style', 'id', 'dir']);
      const victimIdx = rng.int(nodes.length);
      const v = nodes[victimIdx];
      if (conflictKind === 'class') v.attrs = { ...(v.attrs || {}), class: rng.pick(classesPool.filter((c) => c !== v.staticClasses)) };
      else if (conflictKind === 'style') {
        // Ensure attrs.style is different from node.style:
        v.attrs = { ...(v.attrs || {}), style: v.style === 'display: inline-block' ? 'width: 150px' : 'display: inline-block' };
      } else if (conflictKind === 'id') { v.id = 'idA'; v.attrs = { ...(v.attrs || {}), id: 'idB' }; }
      else if (conflictKind === 'dir') { v.dir = 'ltr'; v.attrs = { ...(v.attrs || {}), dir: 'rtl' }; }
    }

    const ctx = { nodes, rules };
    if (hostAnc) ctx.ancestors = hostAnc;
    const res = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: targetIdx }, ctx, { viewportWidthPx: 1280 });

    if (!res.proven) continue;

    if (isConsistent) {
      trueInConsistent += 1;
      const unsafeReason = computeInterpretationUnsafe(nodes, targetIdx, rules, hostAnc);
      if (unsafeReason) {
        oracleFalsePositives += 1;
        assert.fail('Mixed fuzz DOM-consistent false positive (' + unsafeReason + '): ' + res.reasonCode + ' nodes=' + JSON.stringify(nodes) + ' target=' + targetIdx + ' rules=' + JSON.stringify(rules) + ' hostAnc=' + JSON.stringify(hostAnc));
      }
    } else {
      // Multi-source conflict group: enumerate reasonable interpretations (choice 0 and choice 1 for the conflict nodes):
      // Find nodes that have source conflicts:
      const conflictIndices = [];
      for (let i = 0; i < nodes.length; i += 1) {
        const n = nodes[i];
        if ((n.attrs && n.attrs.class && n.attrs.class !== n.staticClasses)
          || (n.attrs && n.attrs.style && n.attrs.style !== n.style)
          || (n.id && n.attrs && n.attrs.id && n.id !== n.attrs.id)
          || (n.dir && n.attrs && n.attrs.dir && n.dir !== n.attrs.dir)) conflictIndices.push(i);
      }
      const combos = [];
      const count = conflictIndices.length;
      if (count <= 4) {
        for (let mask = 0; mask < (1 << count); mask += 1) {
          const ch = new Array(nodes.length).fill(0);
          for (let b = 0; b < count; b += 1) if (mask & (1 << b)) ch[conflictIndices[b]] = 1;
          combos.push(ch);
        }
      } else {
        combos.push(new Array(nodes.length).fill(0), new Array(nodes.length).fill(1));
      }
      for (const ch of combos) {
        const interp = buildInterpretationNodes(nodes, ch, hostAnc);
        const unsafeReason = computeInterpretationUnsafe(interp, targetIdx, rules, hostAnc);
        if (unsafeReason) {
          oracleFalsePositives += 1;
          assert.fail('Mixed fuzz conflict-interpretation false positive (' + unsafeReason + '): prover reason=' + res.reasonCode + ' nodes=' + JSON.stringify(nodes) + ' target=' + targetIdx + ' rules=' + JSON.stringify(rules) + ' hostAnc=' + JSON.stringify(hostAnc));
        }
      }
      trueInConflictGroupsChecked += 1;
    }

    // LK2 wasm layout width verification for >= 500 DOM-consistent proven:true samples:
    if (wasmModule && isConsistent && lk2Checked < 600) {
      const lk2Scenario = buildLk2ScenarioForSample(nodes, targetIdx, hostAnc, rules);
      if (lk2Scenario) {
        const runLk2 = async (advChars) => {
          const sc = lk2Scenario(advChars);
          const styles = new Map();
          const texts = new Map([[1, mkTextBundle(0)]]);
          const lk2Nodes = [];
          for (const n of sc.nodes) {
            styles.set(n.id, n.style);
            let textId = 1;
            if (n.hasText) { textId = 50 + n.id; texts.set(textId, mkTextBundle(advChars)); }
            lk2Nodes.push({ id: n.id, parentId: n.parentId, order: n.order || 0, styleId: n.id, textRef: textId, tag: 'div' });
          }
          void treeKeyCounter;
          const full = {
            treeKey: 'ir:l2:0', viewport: { width: 1200, height: 900, dpr: 1 }, flags: 0x06,
            styles: Array.from(styles, ([id, style]) => ({ id, style })),
            texts: Array.from(texts, ([id, bundle]) => ({ id, bundle })),
            nodes: lk2Nodes,
          };
          const sess = createLk2Session(wasmModule, { capacity: 64, treeKey: 'ir:l2:0' });
          const summary = sess.sendFull(full);
          if (summary.status !== 0) return null;
          for (let slot = 0; slot < sess.soa.boxIds.length; slot += 1) {
            if (sess.soa.boxDirtyStamp[slot] === sess.soa.frameStamp && sess.soa.boxIds[slot] === sc.targetLk2Id) {
              return sess.soa.boxRect[slot * 4 + 2];
            }
          }
          return null;
        };
        const wShort = await runLk2(2);
        const wLong = await runLk2(40);
        if (wShort !== null && wLong !== null) {
          lk2Checked += 1;
          if (Math.abs(wLong - wShort) > 0.5) {
            lk2ChangedCount += 1;
            assert.fail('LK2 wasm layout width changed for proven:true sample: ' + wShort + ' -> ' + wLong + '; nodes=' + JSON.stringify(nodes) + ' rules=' + JSON.stringify(rules) + ' hostAnc=' + JSON.stringify(hostAnc));
          }
        }
      }
    }
  }

  assert.equal(oracleFalsePositives, 0);
  console.log('    [R7 mixed fuzz] total=' + N + ', DOM-consistent=' + domConsistentCount + ' (provenTrue=' + trueInConsistent + '), multi-source conflict=' + conflictGroupCount + ' (provenTrue cross-checked=' + trueInConflictGroupsChecked + '), oracle false positives=' + oracleFalsePositives + ', LK2 wasm checked proven:true samples=' + lk2Checked + ' (width changes>0.5px=' + lk2ChangedCount + ')');
  if (!wasmModule) {
    t.skip('baseline layout_kernel.wasm not found (set AUDIT_TYPORA_ROOT): oracle fuzz ran with 0 false positives, LK2 wasm check of >=500 proven:true samples skipped (M105 optional external baseline)');
    return;
  }
  assert.ok(lk2Checked >= 500, 'at least 500 proven:true DOM-consistent samples must be checked via baseline LK2 wasm (got ' + lk2Checked + ')');
});

function cssStringToLk2Style(styleStr) {
  const style = {};
  if (typeof styleStr !== 'string') return style;
  for (const part of styleStr.split(';')) {
    const i = part.indexOf(':');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim().toLowerCase();
    const v = part.slice(i + 1).trim();
    if (k === 'display') style.display = v;
    else if (k === 'width') style.width = v;
    else if (k === 'min-width') style.minWidth = v;
    else if (k === 'flex-direction') style.flexDirection = v;
    else if (k === 'flex-grow') style.flexGrow = v;
    else if (k === 'flex-shrink') style.flexShrink = v;
    else if (k === 'flex-basis') style.flexBasis = v;
    else if (k === 'flex') {
      const toks = v.split(/\s+/);
      if (v === '0 0 auto') { style.flexGrow = '0'; style.flexShrink = '0'; style.flexBasis = 'auto'; }
      else if (toks.length >= 3) { style.flexGrow = toks[0]; style.flexShrink = toks[1]; style.flexBasis = toks.slice(2).join(' '); }
      else if (toks.length === 2) { style.flexGrow = toks[0]; style.flexShrink = toks[1]; }
    }
    else if (k === 'grid-template-columns') style.gridTemplateColumns = v;
    else if (k === 'grid-auto-columns') style.gridAutoColumns = v;
    else if (k === 'grid-column-start') style.gridColumnStart = v;
  }
  return style;
}

function buildLk2ScenarioForSample(nodes, targetIdx, hostAnc, rules) {
  // Only feed LK2 when rule effects are empty or rules were proven to not alter computed target/ancestor flex/layout:
  // To keep LK2 input 100% exact computed style, only run LK2 when rules.length === 0:
  if (rules.length > 0) return null;
  return () => {
    const lk2Nodes = [];
    let targetLk2Id = -1;
    const bodyId = hostAnc ? 1 : null;
    if (hostAnc) lk2Nodes.push({ id: 1, parentId: null, style: { display: 'block', width: '1200px' }, hasText: false, order: 0 });
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      const id = 10 + i;
      const pId = n.parentLocalIndex !== null && n.parentLocalIndex !== undefined ? (10 + n.parentLocalIndex) : bodyId;
      const style = cssStringToLk2Style(n.style || '');
      lk2Nodes.push({ id, parentId: pId, style, hasText: i === targetIdx, order: 0 });
      if (i === targetIdx) targetLk2Id = id;
    }
    return { nodes: lk2Nodes, targetLk2Id };
  };
}

test('R7 round-2 review P1-1..P1-4 exact reproductions (proven:false, strict AIR1 bit0=0) and positive controls', () => {
  const airBit = (nodes, rules, extra) => {
    const ab = compileAir1Package({
      templates: [{ templateSourceId: 't', nodes, slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'f32', ownerNodeLocalIndex: 1 }] }],
      styleRules: rules,
      ...(extra && Object.keys(extra).length > 0 ? { styleContext: extra } : {}),
      intrinsicWidthProof: 'strict',
    });
    return openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1;
  };
  const assertFalseBoth = (label, nodes, rules, extraCtx) => {
    const ctx = { nodes, ...(rules !== null ? { rules } : {}), ...(extraCtx || {}) };
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctx);
    assert.equal(r.proven, false, `${label}: expected proven:false, got ${JSON.stringify(r)}`);
    const ctxOnly = { ...(rules !== null ? { rules } : {}), ...(extraCtx || {}) };
    const rNoNodes = proveIntrinsicWidthIsolation({ kind: 'text', node: nodes[1] }, ctxOnly);
    assert.equal(rNoNodes.proven, false, `${label} (explicit node): expected proven:false, got ${JSON.stringify(rNoNodes)}`);
    assert.equal(airBit(nodes, rules || [], extraCtx || {}), 0, `${label}: strict AIR1 slotFlags & 1 must be 0`);
  };
  const assertTrueBoth = (label, nodes, rules, extraCtx) => {
    const ctx = { nodes, ...(rules !== null ? { rules } : {}), ...(extraCtx || {}) };
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctx);
    assert.equal(r.proven, true, `${label}: expected proven:true, got ${JSON.stringify(r)}`);
    assert.equal(airBit(nodes, rules || [], extraCtx || {}), 1, `${label}: strict AIR1 slotFlags & 1 must be 1`);
  };

  // ---- P1-1 partial ctx.ancestors treated as complete chain ----
  const nodesA = [
    { tag: 'div', parentLocalIndex: null, staticClasses: 'hud' },
    { tag: 'div', parentLocalIndex: 0, staticClasses: 'score' },
  ];
  const baseRulesA = [
    { selector: '.hud', declarations: 'display:block; width:400px' },
    { selector: '.score', declarations: 'display:block; width:150px' },
  ];
  assertFalseBoth('P1-1(a) div.app partial host parent + body .score', nodesA, [...baseRulesA, { selector: 'body .score', declarations: 'display:inline-block; width:auto' }], { ancestors: [{ tag: 'div', staticClasses: 'app' }] });
  for (const sel of ['html body .score', ':root body .score', 'html > body .score', ':root > body .score']) {
    assertFalseBoth(`P1-1(b) body partial host + ${sel}`, nodesA, [...baseRulesA, { selector: sel, declarations: 'display:inline-block; width:auto' }], { ancestors: [{ tag: 'body' }] });
  }
  assertFalseBoth('P1-1 sibling above body .sib + body .score', nodesA, [...baseRulesA, { selector: '.sib + body .score', declarations: 'display:inline-block; width:auto' }], { ancestors: [{ tag: 'body' }] });
  assertFalseBoth('P1-1 sibling above body .sib ~ body .score', nodesA, [...baseRulesA, { selector: '.sib ~ body .score', declarations: 'display:inline-block; width:auto' }], { ancestors: [{ tag: 'body' }] });
  // Additional closed-boundary hazards: truncated-array :root false match and :not() false match:
  assertFalseBoth(
    'P1-1 reverse hazard :root.app matching non-root .app',
    [{ tag: 'div', parentLocalIndex: null, staticClasses: 'app' }, { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', style: 'display:inline-block' }],
    [{ selector: ':root.app .score', declarations: 'display:block; width:150px' }],
    { ancestors: [{ tag: 'div', staticClasses: 'app' }] },
  );
  // Positive controls: partial ancestors or omitted ancestors + pure self selector .score must NOT be killed:
  assertTrueBoth('P1-1 positive: omitted ancestors + pure .score rule', nodesA, [{ selector: '.score', declarations: 'display:block; width:150px' }], {});
  assertTrueBoth('P1-1 positive: partial ancestors + pure .score rule', nodesA, [{ selector: '.score', declarations: 'display:block; width:150px' }], { ancestors: [{ tag: 'body' }] });
  assertTrueBoth('P1-1 positive: partial ancestors + pure width:150px rule on host', nodesA, [{ selector: 'body', declarations: 'width:1200px' }, { selector: '.score', declarations: 'display:block; width:150px' }], { ancestors: [{ tag: 'body' }] });
  // Explicit complete host chain opt-in:
  assertTrueBoth(
    'P1-1 positive: ancestorsComplete:true + root isDocumentRoot:true html>body chain',
    [{ tag: 'div', parentLocalIndex: null, staticClasses: 'hud' }, { tag: 'div', parentLocalIndex: 0, staticClasses: 'score' }],
    [...baseRulesA, { selector: 'html > div.app .score', declarations: 'display:inline-block; width:auto' }],
    { ancestors: [{ tag: 'body', style: 'width:1200px' }, { tag: 'html', isDocumentRoot: true, style: 'width:1200px' }], ancestorsComplete: true },
  );

  // ---- P1-2 style equivalence dropping properties / important / custom props ----
  const stPair = (s, a) => [{ tag: 'div', parentLocalIndex: null, style: 'display:block; width:800px' }, { tag: 'div', parentLocalIndex: 0, style: s, attrs: { style: a } }];
  assertFalseBoth(
    'P1-2(a) color:red vs color:blue with [style*="blue"]',
    stPair('color:red; display:block; width:150px', 'color:blue; display:block; width:150px'),
    [{ selector: '[style*="blue"]', declarations: 'display:inline-block; width:auto' }],
  );
  assertFalseBoth(
    'P1-2(b) color:red vs color:red !important with [style*="important"]',
    stPair('color:red; display:block; width:150px', 'color:red !important; display:block; width:150px'),
    [{ selector: '[style*="important"]', declarations: 'display:inline-block; width:auto' }],
  );
  assertFalseBoth(
    'P1-2(c) --x:1 vs --x:blue custom property with [style*="blue"]',
    stPair('--x:1; display:block; width:150px', '--x:blue; display:block; width:150px'),
    [{ selector: '[style*="blue"]', declarations: 'display:inline-block; width:auto' }],
  );
  // Positive controls for lossless style equivalence:
  assertTrueBoth('P1-3 positive: width:150px; display:block vs display: block; width: 150px', stPair('width:150px; display:block', 'display: block; width: 150px'), []);
  assertTrueBoth('P1-2 positive: whitespace/case/trailing-semicolon-only style difference', stPair('width:150px; display:block', '  DISPLAY : block ; WIDTH : 150px ; '), []);

  // ---- P1-3 declaration order erased by sorting ----
  assertFalseBoth(
    'P1-3 width:auto;width:150px vs reverse order',
    stPair('display:inline-block; width:auto; width:150px', 'display:inline-block; width:150px; width:auto'),
    [],
  );
  assertFalseBoth(
    'P1-3 flex shorthand vs flex-shrink order swap',
    stPair('display:inline-block; flex-shrink:1; flex:0 0 150px; min-width:0', 'display:inline-block; flex:0 0 150px; flex-shrink:1; min-width:0'),
    [],
  );
  assertFalseBoth(
    'P1-3 shorthand/longhand overlap order swap (margin)',
    stPair('display:block; width:150px; margin:0; margin-left:10px', 'display:block; width:150px; margin-left:10px; margin:0'),
    [],
  );

  // ---- P1-4 class token sorting ----
  const clPair = (sc, ac) => [{ tag: 'div', parentLocalIndex: null, style: 'display:block; width:800px' }, { tag: 'div', parentLocalIndex: 0, staticClasses: sc, attrs: { class: ac }, style: 'display:block; width:150px' }];
  for (const sel of ['[class="b a"]', '[class^="b"]', '[class$="a"]', '[class*="b a"]']) {
    assertFalseBoth(`P1-4 staticClasses 'a b' vs attrs.class 'b a' with ${sel}`, clPair('a b', 'b a'), [{ selector: sel, declarations: 'display:inline-block; width:auto' }]);
  }
  assertTrueBoth("P1-4 positive: whitespace-only class difference 'a b' vs '  a\tb '", clPair('a b', '  a\tb '), []);
});

test('R7 round-2 targeted neighborhood fuzz (>= 5000 cases on partial ancestors, lossless style, order, class tokens) vs independent oracle and LK2 wasm', async (t) => {
  const rng = createRng(2026122507);
  const wasmPath = findBaselineWasmForLk2();
  const wasmModule = wasmPath ? await WebAssembly.compile(fs.readFileSync(wasmPath)) : null;

  function specOf(selText) {
    const ast = parseSelector(selText);
    const chain = ast.selectors[0];
    let a = 0, b = 0, c = 0;
    for (let i = 0; i < chain.length; i += 2) {
      const comp = chain[i];
      if (comp.tag) c += 1;
      if (comp.id) a += 1;
      b += (comp.classes || []).length + (comp.attributes || []).length;
      for (const pc of comp.pseudoClasses || []) {
        if (pc.name === 'where') continue;
        if (pc.name === 'is' || pc.name === 'not') {
          const subs = (pc.selectors || [pc.arg]).map((x) => specOf(typeof x === 'string' ? x : (x.selector || pc.arg)));
          let best = [0, 0, 0];
          for (const s of subs) { if (s[0] > best[0] || (s[0] === best[0] && (s[1] > best[1] || (s[1] === best[1] && s[2] > best[2])))) best = s; }
          a += best[0]; b += best[1]; c += best[2];
        } else b += 1;
      }
      a += 0;
      for (const pe of comp.pseudoElements || []) { c += 1; void pe; }
    }
    return [a, b, c];
  }
  const cmpSpec = (x, y) => x[0] !== y[0] ? x[0] - y[0] : (x[1] !== y[1] ? x[1] - y[1] : x[2] - y[2]);

  function applyDeclBlock(decls, state, baseSpec, baseOrd, baseImpOverride) {
    const parts = String(decls || '').split(';');
    for (let pi = 0; pi < parts.length; pi += 1) {
      const part = parts[pi];
      const ci = part.indexOf(':');
      if (ci <= 0) continue;
      const prop = part.slice(0, ci).trim().toLowerCase();
      let val = part.slice(ci + 1).trim();
      let imp = Boolean(baseImpOverride);
      if (/!\s*important\s*$/i.test(val)) { imp = true; val = val.replace(/!\s*important\s*$/i, '').trim(); }
      val = val.toLowerCase();
      const setProp = (p, v) => {
        const cur = state.get(p);
        const cand = { val: v, spec: baseSpec, imp, ord: baseOrd + pi * 0.0001 };
        if (!cur || (cand.imp !== cur.imp ? cand.imp : (cmpSpec(cand.spec, cur.spec) !== 0 ? cmpSpec(cand.spec, cur.spec) > 0 : cand.ord >= cur.ord))) {
          state.set(p, cand);
        }
      };
      setProp(prop, val);
      if (prop === 'margin') { for (const s of ['top', 'right', 'bottom', 'left']) setProp('margin-' + s, val); }
      if (prop === 'flex') {
        const toks = val.split(/\s+/);
        if (val === 'none') { setProp('flex-grow', '0'); setProp('flex-shrink', '0'); setProp('flex-basis', 'auto'); }
        else { setProp('flex-grow', toks[0] || '0'); setProp('flex-shrink', toks[1] || '1'); setProp('flex-basis', toks[2] || (toks.length === 1 ? '0%' : 'auto')); }
      }
    }
  }

  // Build a real complete external DOM tree (host root -> template nodes) for oracle evaluation:
  function buildRealDomTree(hostChainRootFirst, nodes, interpChoices, isDocRootKnown) {
    const els = [];
    let parent = null;
    for (let i = 0; i < hostChainRootFirst.length; i += 1) {
      const hn = hostChainRootFirst[i];
      const attrs = {};
      if (hn.staticClasses) attrs.class = hn.staticClasses;
      if (hn.style) attrs.style = hn.style;
      const el = createElement(hn.tag || 'div', { classes: (hn.staticClasses || '').split(/\s+/).filter(Boolean), attrs }, parent);
      if (i === 0 && isDocRootKnown) el.structuralIsRoot = true;
      if (parent && !parent.children.includes(el)) parent.children.push(el);
      parent = el;
      els.push(el);
    }
    const domIdxByNode = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      const ch = interpChoices[i] || 0;
      const attrs = {};
      const clsRaw = ch === 1 && n.attrs && n.attrs.class !== undefined ? n.attrs.class : (n.staticClasses !== undefined ? n.staticClasses : (n.attrs && n.attrs.class));
      if (clsRaw !== undefined) attrs.class = clsRaw;
      const stRaw = ch === 1 && n.attrs && n.attrs.style !== undefined ? n.attrs.style : (n.style !== undefined ? n.style : (n.attrs && n.attrs.style));
      if (stRaw !== undefined) attrs.style = stRaw;
      const el = createElement(n.tag || 'div', { classes: (attrs.class || '').split(/\s+/).filter(Boolean), attrs }, parent);
      if (parent && !parent.children.includes(el)) parent.children.push(el);
      // Track previous element siblings via parent.children for mini-dom:
      domIdxByNode[i] = el;
      if (n.parentLocalIndex === null || n.parentLocalIndex === undefined) parent = el;
      else {
        // sibling or child: parent for subsequent nodes handled by explicit parent lookup below
      }
    }
    return { domIdxByNode, rootHostEl: els.length > 0 ? els[0] : null, hostEls: els };
  }

  // Cleaner real-DOM builder handling arbitrary parentLocalIndex and real document :root:
  function makeRealDom(hostAncNearestFirst, nodes, choices, templateRootIsDocRoot) {
    // hostAncNearestFirst[0] = direct parent of template root ... last = highest given host ancestor
    const hostRootFirst = hostAncNearestFirst.slice().reverse();
    const allHost = templateRootIsDocRoot ? [] : hostRootFirst;
    // Ensure an html root exists above body for realistic :root semantics unless template root is document root:
    const topTag = allHost.length > 0 ? allHost[0].tag : null;
    let topParent = null;
    let htmlEl = null;
    if (!templateRootIsDocRoot && topTag !== 'html') {
      htmlEl = createElement('html', { classes: [], attrs: {} }, null);
      topParent = htmlEl;
    }
    const hostEls = [];
    let curParent = topParent;
    for (const hn of allHost) {
      const attrs = {};
      if (hn.staticClasses) attrs.class = hn.staticClasses;
      if (hn.style) attrs.style = hn.style;
      const el = createElement(hn.tag || 'div', { classes: (hn.staticClasses || '').split(/\s+/).filter(Boolean), attrs }, curParent);
      if (curParent && !curParent.children.includes(el)) curParent.children.push(el);
      hostEls.push(el);
      curParent = el;
    }
    const nodeEls = new Array(nodes.length);
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      const ch = choices[i] || 0;
      const attrs = {};
      const clsRaw = ch === 1 && n.attrs && n.attrs.class !== undefined ? n.attrs.class : (n.staticClasses !== undefined ? n.staticClasses : (n.attrs && n.attrs.class));
      if (clsRaw !== undefined) attrs.class = clsRaw;
      const stRaw = ch === 1 && n.attrs && n.attrs.style !== undefined ? n.attrs.style : (n.style !== undefined ? n.style : (n.attrs && n.attrs.style));
      if (stRaw !== undefined) attrs.style = stRaw;
      let pEl;
      if (n.parentLocalIndex === null || n.parentLocalIndex === undefined) pEl = curParent;
      else pEl = nodeEls[n.parentLocalIndex];
      const el = createElement(n.tag || 'div', { classes: (attrs.class || '').split(/\s+/).filter(Boolean), attrs }, pEl);
      if (pEl && !pEl.children.includes(el)) pEl.children.push(el);
      nodeEls[i] = el;
    }
    return { nodeEls, hostEls, htmlEl, rootMostHostEl: hostEls.length > 0 ? hostEls[0] : null };
  }

  function computeDomComputed(domInfo, targetIdx, rules) {
    const computeEl = (el, inhDir) => {
      const state = new Map();
      for (let ri = 0; ri < rules.length; ri += 1) {
        const r = rules[ri];
        let m = false;
        try { m = oracleMatchesSelectorList(el, r.selector); } catch { m = false; }
        if (m) applyDeclBlock(r.declarations, state, specOf(r.selector), ri * 1000, false);
      }
      const inline = el.attrs && el.attrs.style;
      if (inline) applyDeclBlock(inline, state, [1, 0, 0], 100000, false);
      const w = state.get('width') ? state.get('width').val : 'auto';
      const d = state.get('display') ? state.get('display').val : (el.tag === 'div' || el.tag === 'body' || el.tag === 'html' ? 'block' : 'inline');
      const dirCss = state.get('direction') ? state.get('direction').val : null;
      const dirAttr = el.attrs && el.attrs.dir;
      const dir = dirCss || (dirAttr === 'rtl' || dirAttr === 'ltr' ? dirAttr : inhDir);
      return { width: w, display: d, direction: dir, el };
    };
    // Walk from top-most parent down to target:
    const chainEls = [];
    let p = domInfo.nodeEls[targetIdx].parent;
    while (p) { chainEls.unshift(p); p = p.parent; }
    let inhDir = 'ltr';
    let lastHostComp = { display: 'block', width: '1200px' };
    for (const el of chainEls) {
      const c = computeEl(el, inhDir);
      inhDir = c.direction;
      lastHostComp = c;
    }
    const tc = computeEl(domInfo.nodeEls[targetIdx], inhDir);
    return { target: tc, parent: lastHostComp };
  }

  const hostRulePool = [
    { selector: 'body .score', declarations: 'display:inline-block; width:auto' },
    { selector: 'html body .score', declarations: 'display:inline-block; width:auto' },
    { selector: ':root body .score', declarations: 'display:inline-block; width:auto' },
    { selector: 'html > body .score', declarations: 'display:inline-block; width:auto' },
    { selector: ':root > body .score', declarations: 'display:inline-block; width:auto' },
    { selector: '.app .score', declarations: 'display:inline-block; width:auto' },
    { selector: 'div.app > .hud > .score', declarations: 'display:inline-block; width:auto' },
    { selector: '.sib + body .score', declarations: 'display:inline-block; width:auto' },
    { selector: '.sib ~ body .score', declarations: 'display:inline-block; width:auto' },
    { selector: ':root.app .score', declarations: 'display:block; width:150px' },
    { selector: 'body:not(html) .score', declarations: 'display:inline-block; width:auto' },
    { selector: '.hud > .score:nth-child(1)', declarations: 'width:128px; display:block' },
  ];
  const selfRulePool = [
    { selector: '.score', declarations: 'display:block; width:150px' },
    { selector: 'div.score', declarations: 'display:block; width:140px' },
  ];
  const attrRulePool = [
    { selector: '[style*="blue"]', declarations: 'display:inline-block; width:auto' },
    { selector: '[style*="important"]', declarations: 'display:inline-block; width:auto' },
    { selector: '[class="b a"]', declarations: 'display:inline-block; width:auto' },
    { selector: '[class^="b"]', declarations: 'display:inline-block; width:auto' },
    { selector: '[class*="a"]', declarations: 'display:block; width:150px' },
    { selector: '.b + .score', declarations: 'display:inline-block; width:auto' },
  ];
  const safeStylePairs = [
    ['display:block; width:150px', 'display:block; width:150px'],
    ['width:150px; display:block', 'display: block; width: 150px'],
    ['width:150px; display:block', ' DISPLAY: block ; WIDTH: 150px ; '],
    ['color:red; display:block; width:150px', 'display:block; color:red; width:150px'],
    ['display:block; width:150px', 'display:block; width:150px'],
  ];
  const unsafeStylePairs = [
    ['color:red; display:block; width:150px', 'color:blue; display:block; width:150px'],
    ['color:red; display:block; width:150px', 'color:red !important; display:block; width:150px'],
    ['--x:1; display:block; width:150px', '--x:blue; display:block; width:150px'],
    ['display:inline-block; width:auto; width:150px', 'display:inline-block; width:150px; width:auto'],
    ['display:inline-block; flex-shrink:1; flex:0 0 150px; min-width:0', 'display:inline-block; flex:0 0 150px; flex-shrink:1; min-width:0'],
    ['display:block; width:150px; margin:0; margin-left:10px', 'display:block; width:150px; margin-left:10px; margin:0'],
    ['font-family:Arial; display:block; width:150px', 'font-family:serif; display:block; width:150px'],
  ];
  const classPairs = [
    ['score', 'score'],
    ['score a', 'score a'],
    ['score a', '  score   a '],
    ['score a', 'a score'],
    ['a b score', 'score a b'],
  ];

  const N = 6000;
  let oracleCheckedProvenTrue = 0;
  let falsePositives = 0;
  let provenTrueTotal = 0;
  let provenTrueByCategory = { partialAnc: 0, styleOrderOrLossless: 0, classTokens: 0, cleanPositive: 0 };
  let lk2Checked = 0;
  let lk2Changed = 0;

  const mkTextBundle = (chars) => {
    const advances = new Array(chars).fill(10);
    const t = 'x'.repeat(chars);
    return {
      text: t,
      inline: [{ kind: 'text', width: chars * 10, ascent: 14, descent: 4, normalLineHeight: 20, trimWidth: chars * 10, strutAscent: 14, text: t, textOffset: 0, advances, lineAscent: 14, lineBoxHeight: 20, advanceOnly: false, naturalLineHeight: 20 }],
      textMetrics: { width: chars * 10, ascent: 14, descent: 4, normalLineHeight: 20, xHeight: 7, strutAscent: 14, lineAscent: 14, lineBoxHeight: 20 },
      fontMetrics: { ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20, primaryNormalLineHeight: 20, primaryLineAscent: 14 },
      metricsRev: 1,
    };
  };

  for (let iter = 0; iter < N; iter += 1) {
    const catRoll = iter % 4;
    const catName = catRoll === 0 ? 'partialAnc' : (catRoll === 1 ? 'styleOrderOrLossless' : (catRoll === 2 ? 'classTokens' : 'cleanPositive'));
    // Real host chain root-first: body > div.app (sometimes extra wrapper), or explicit complete chain html > body > div.app:
    const hostDepth = rng.int(3); // 0: [body], 1: [body, div.app], 2: [html, body, div.app]
    let fullHostAncNearestFirst;
    if (hostDepth === 0) fullHostAncNearestFirst = [{ tag: 'body', style: 'width:1200px' }];
    else if (hostDepth === 1) fullHostAncNearestFirst = [{ tag: 'div', staticClasses: 'app', style: 'width:1100px' }, { tag: 'body', style: 'width:1200px' }];
    else fullHostAncNearestFirst = [{ tag: 'div', staticClasses: 'app', style: 'width:1100px' }, { tag: 'body', style: 'width:1200px' }, { tag: 'html', isDocumentRoot: true, style: 'width:1200px' }];

    const nodes = [
      { tag: 'div', parentLocalIndex: null, staticClasses: 'hud', style: 'display:block; width:400px' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', style: 'display:block; width:150px' },
    ];

    let ctxAnc;
    let ancestorsComplete = false;
    let templateRootIsDocRoot = false;
    let realHostForOracle = fullHostAncNearestFirst;

    if (catRoll === 0) {
      // Partial ancestors mode: give caller a truncated nearest-first slice without completeness declaration:
      const mode = rng.int(5);
      if (mode === 0) { ctxAnc = undefined; }
      else if (mode === 1) { ctxAnc = fullHostAncNearestFirst.slice(0, 1); }
      else if (mode === 2) { ctxAnc = fullHostAncNearestFirst.slice(0, Math.max(1, fullHostAncNearestFirst.length - 1)); }
      else if (mode === 3) { ctxAnc = [{ tag: 'body' }]; realHostForOracle = [{ tag: 'body', style: 'width:1200px' }]; }
      else {
        // Explicit complete declaration with real complete chain:
        ctxAnc = fullHostAncNearestFirst.map((h) => ({ ...h, isDocumentRoot: h.tag === 'html' ? true : undefined }));
        if (ctxAnc[ctxAnc.length - 1].tag !== 'html') {
          ctxAnc.push({ tag: 'html', isDocumentRoot: true, style: 'width:1200px' });
          realHostForOracle = [...ctxAnc];
        }
        ancestorsComplete = true;
      }
    } else if (catRoll === 1) {
      const sp = rng.chance(0.45) ? rng.pick(safeStylePairs) : rng.pick(unsafeStylePairs);
      if (rng.chance(0.5)) nodes[1].style = sp[0];
      if (rng.chance(0.5) || !nodes[1].style) nodes[1].style = sp[0];
      nodes[1].attrs = { style: sp[1] };
      if (rng.chance(0.3)) nodes[1].style = rng.pick(['display:block; width:150px', 'display:inline-block', 'color:red; display:block; width:150px']);
      if (catRoll === 1 && rng.chance(0.5)) ctxAnc = fullHostAncNearestFirst.slice(0, 1);
    } else if (catRoll === 2) {
      const cp = rng.pick(classPairs);
      nodes[1].staticClasses = cp[0];
      nodes[1].attrs = { class: cp[1] };
      if (rng.chance(0.4)) nodes[0].staticClasses = rng.pick(['hud', 'app hud', 'hud a']);
      if (rng.chance(0.4) && nodes[0].staticClasses !== 'hud') nodes[0].attrs = { class: 'hud' };
      if (rng.chance(0.5)) ctxAnc = fullHostAncNearestFirst.slice(0, 1);
    } else {
      // Clean positive neighborhood: single-source fixed px / flex locked, sometimes partial ancestors, sometimes explicit doc root:
      const pStyle = rng.pick(['display:block; width:150px', 'display:block; width:200px; min-width:0px', 'width:180px']);
      nodes[1].style = pStyle;
      const m = rng.int(4);
      if (m === 0) ctxAnc = undefined;
      else if (m === 1) ctxAnc = [{ tag: 'body' }];
      else if (m === 2) ctxAnc = fullHostAncNearestFirst.slice(0, 1);
      else {
        nodes[0].isDocumentRoot = true;
        templateRootIsDocRoot = true;
        realHostForOracle = [];
      }
    }

    const rules = [];
    if (catRoll !== 3 || rng.chance(0.5)) {
      const nHost = rng.int(3);
      for (let k = 0; k < nHost; k += 1) rules.push({ ...rng.pick(hostRulePool) });
    }
    if (rng.chance(0.7)) rules.push({ ...rng.pick(selfRulePool) });
    if (catRoll === 1 || catRoll === 2) {
      if (rng.chance(0.6)) rules.push({ ...rng.pick(attrRulePool) });
    }
    if (rng.chance(0.15)) rules.push({ selector: 'body .hud', declarations: rng.pick(['width: 500px', 'width: 300px; display:block', 'flex-direction: row']) });

    const ctx = { nodes, rules };
    if (ctxAnc !== undefined) ctx.ancestors = ctxAnc;
    if (ancestorsComplete) ctx.ancestorsComplete = true;
    const res = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctx);
    if (res.proven) {
      provenTrueTotal += 1;
      provenTrueByCategory[catName] += 1;
    }

    // Enumerate plausible single-attribute DOM interpretations for multi-source nodes:
    const ambiguousIndices = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      if ((n.attrs && n.attrs.class !== undefined && n.attrs.class !== n.staticClasses)
        || (n.attrs && n.attrs.style !== undefined && n.attrs.style !== n.style)) ambiguousIndices.push(i);
    }
    const interpCombos = [];
    const lim = Math.min(ambiguousIndices.length, 5);
    for (let mask = 0; mask < (1 << lim); mask += 1) {
      const ch = new Array(nodes.length).fill(0);
      for (let b = 0; b < lim; b += 1) if (mask & (1 << b)) ch[ambiguousIndices[b]] = 1;
      interpCombos.push(ch);
    }
    let oracleSaysUnsafe = false;
    let winningUnsafeComp = null;
    for (const ch of interpCombos) {
      const domInfo = makeRealDom(realHostForOracle, nodes, ch, templateRootIsDocRoot);
      const cc = computeDomComputed(domInfo, 1, rules);
      const t = cc.target;
      const pDisp = cc.parent.display;
      const parentFlexOrGrid = pDisp === 'flex' || pDisp === 'inline-flex' || pDisp === 'grid' || pDisp === 'inline-grid';
      if (t.direction === 'rtl' || t.display === 'inline' || (t.display === 'inline-block' && t.width === 'auto' && !parentFlexOrGrid)) {
        oracleSaysUnsafe = true;
        winningUnsafeComp = { ch, comp: t, parent: cc.parent };
        break;
      }
    }
    if (oracleSaysUnsafe) {
      if (res.proven) {
        falsePositives += 1;
        assert.fail(`Neighborhood fuzz FALSE POSITIVE: oracle unsafe (${JSON.stringify(winningUnsafeComp)}) yet prover returned ${JSON.stringify(res)}\nctx=${JSON.stringify(ctx)}\nrealHost=${JSON.stringify(realHostForOracle)}`);
      }
    }

    if (res.proven) {
      oracleCheckedProvenTrue += 1;
      // LK2 wasm check on proven:true samples using their oracle computed display & width (exact computed style -> LK2):
      if (wasmModule && lk2Checked < 500) {
        const domInfo = makeRealDom(realHostForOracle, nodes, interpCombos[0], templateRootIsDocRoot);
        const cc = computeDomComputed(domInfo, 1, rules);
        // Only run LK2 on non-percentage px or auto widths with static positioning to keep LK2 style input exact:
        const wVal = cc.target.width;
        const dVal = cc.target.display;
        const wSimple = wVal === 'auto' || /^\d+(\.\d+)?px$/.test(wVal);
        const dSimple = ['block', 'inline-block', 'flex', 'grid'].includes(dVal);
        if (wSimple && dSimple) {
          const runWidth = async (chars) => {
            const bodyId = templateRootIsDocRoot ? null : 1;
            const lk2Nodes = [];
            const styles = new Map();
            if (!templateRootIsDocRoot) {
              styles.set(1, { display: 'block', width: '1200px' });
              lk2Nodes.push({ id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'body' });
            }
            for (let i = 0; i < nodes.length; i += 1) {
              const id = 10 + i;
              const pid = i === 0 ? bodyId : (10 + (nodes[i].parentLocalIndex ?? 0));
              const disp = i === 1 ? dVal : 'block';
              const w = i === 1 ? wVal : (i === 0 ? '400px' : undefined);
              const st = { display: disp };
              if (w !== undefined) st.width = w;
              styles.set(id, st);
              lk2Nodes.push({ id, parentId: pid, order: 0, styleId: id, textRef: i === 1 ? 50 + id : 1, tag: 'div' });
            }
            const texts = new Map([[1, mkTextBundle(0)]]);
            for (const n of lk2Nodes) if (n.textRef !== 1) texts.set(n.textRef, mkTextBundle(chars));
            const sess = createLk2Session(wasmModule, { capacity: 64, treeKey: 'ir:l2:0' });
            const summary = sess.sendFull({
              treeKey: 'ir:l2:0', viewport: { width: 1200, height: 900, dpr: 1 }, flags: 0x06,
              styles: Array.from(styles, ([id, style]) => ({ id, style })),
              texts: Array.from(texts, ([id, bundle]) => ({ id, bundle })),
              nodes: lk2Nodes,
            });
            if (summary.status !== 0) return null;
            for (let slot = 0; slot < sess.soa.boxIds.length; slot += 1) {
              if (sess.soa.boxDirtyStamp[slot] === sess.soa.frameStamp && sess.soa.boxIds[slot] === 11) {
                return sess.soa.boxRect[slot * 4 + 2];
              }
            }
            return null;
          };
          const w2 = await runWidth(2);
          const w40 = await runWidth(40);
          if (w2 !== null && w40 !== null) {
            lk2Checked += 1;
            if (Math.abs(w40 - w2) > 0.5) {
              lk2Changed += 1;
              assert.fail(`Neighborhood fuzz LK2 box width changed on proven:true sample: ${w2} -> ${w40}; ctx=${JSON.stringify(ctx)}`);
            }
          }
        }
      }
    }
  }
  assert.equal(falsePositives, 0);
  assert.equal(lk2Changed, 0);
  console.log('    [R7 round-2 neighborhood fuzz] total=' + N + ', provenTrue=' + provenTrueTotal + ' (byCat=' + JSON.stringify(provenTrueByCategory) + '), oracleCheckedProvenTrue=' + oracleCheckedProvenTrue + ', oracle false positives=' + falsePositives + ', LK2 wasm checked=' + lk2Checked + ' (width delta>0.5px=' + lk2Changed + ')');
  if (!wasmModule) {
    t.skip('baseline layout_kernel.wasm not found (set AUDIT_TYPORA_ROOT): oracle fuzz ran with 0 false positives, LK2 wasm verification of >=200 proven:true samples skipped (M105 optional external baseline)');
    return;
  }
  assert.ok(lk2Checked >= 200, `expected at least 200 proven:true samples verified by LK2 wasm, got ${lk2Checked}`);
});

test('R8 review P1-1 reproductions: subject pseudo-class :is/:where/nested :not with combinators never short-circuit via truncated stateContext', () => {
  const nodes = [
    { tag: 'div', parentLocalIndex: null, staticClasses: 'hud', style: 'display:block; width:400px' },
    { tag: 'div', parentLocalIndex: 0, staticClasses: 'score' },
  ];
  const baseRules = [
    { selector: '.hud', declarations: 'display:block; width:400px' },
    { selector: '.score', declarations: 'display:block; width:150px' },
  ];
  const airBit = (rules, ctxExtra) => {
    const ab = compileAir1Package({
      templates: [{ templateSourceId: 't', nodes, slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'f32', ownerNodeLocalIndex: 1 }] }],
      styleRules: rules,
      ...(ctxExtra && Object.keys(ctxExtra).length > 0 ? { styleContext: ctxExtra } : {}),
      intrinsicWidthProof: 'strict',
    });
    return openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1;
  };
  const dangerDecl = { declarations: 'display:inline-block; width:auto' };
  const selectors = [
    ':is(body .score, html .score)',
    ':not(:not(body .score))',
    ':where(body .score, html .score)',
    ':is(html > body .score, div.app > .score)',
    ':not(:where(html body .score))',
    ':where(:is(body .score))',
    ':root .score',
    ':not(:root) :root .score',
  ];
  const contexts = [
    ['nodes .hud chain (no ctx.ancestors)', {}],
    ['partial ctx.ancestors [div.app]', { ancestors: [{ tag: 'div', staticClasses: 'app' }] }],
    ['empty ctx.ancestors []', { ancestors: [] }],
    ['partial ctx.ancestors [div.inner]', { ancestors: [{ tag: 'div', staticClasses: 'inner' }] }],
    ['partial ctx.ancestors [body]', { ancestors: [{ tag: 'body' }] }],
  ];
  for (const sel of selectors) {
    for (const [label, ctxExtra] of contexts) {
      const rules = [...baseRules, { selector: sel, ...dangerDecl }];
      const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, { nodes, rules, ...ctxExtra });
      assert.equal(r.proven, false, `${sel} with ${label} must be proven:false, got ${JSON.stringify(r)}`);
      assert.equal(airBit(rules, ctxExtra), 0, `${sel} with ${label} strict AIR1 bit0 must be 0`);
    }
  }
  // Pure self subject pseudo-class positive controls: no combinators inside subject, matching and non-matching both behave correctly:
  const posSel1 = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, { nodes, rules: [...baseRules, { selector: ':is(.score)', declarations: 'width:150px' }] });
  assert.equal(posSel1.proven, true, 'pure self :is(.score) fixed width must remain proven:true: ' + JSON.stringify(posSel1));
  const posSel2 = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, { nodes, rules: [...baseRules, { selector: '.score:not(.off)', declarations: 'display:block; width:150px' }] });
  assert.equal(posSel2.proven, true, 'pure self .score:not(.off) must remain proven:true: ' + JSON.stringify(posSel2));
  const posSel3 = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, { nodes, rules: [...baseRules, { selector: '.off:not(.score)', declarations: 'display:inline-block; width:auto' }] });
  assert.equal(posSel3.proven, true, 'non-matching pure self .off:not(.score) danger rule must not false-block fixed .score: ' + JSON.stringify(posSel3));
  const posSel4 = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, { nodes, rules: [...baseRules, { selector: ':not(.score)', declarations: 'display:inline-block; width:auto' }] });
  assert.equal(posSel4.proven, true, ':not(.score) certainly does not match .score target: ' + JSON.stringify(posSel4));
});

test('R8 review P1-2 reproductions: explicit empty/whitespace class/style/id/dir attribute sources are preserved (present in DOM, conflicts detected)', () => {
  const airBit = (nodes, rules) => {
    const ab = compileAir1Package({
      templates: [{ templateSourceId: 't', nodes, slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'f32', ownerNodeLocalIndex: 1 }] }],
      styleRules: rules,
      intrinsicWidthProof: 'strict',
    });
    return openTemplateDescriptors(ab)[0].slots[0].slotFlags & 1;
  };
  const checkFalse = (label, nodes, rules, expectedReason) => {
    const r = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, { nodes, rules });
    assert.equal(r.proven, false, `${label} must be proven:false, got ${JSON.stringify(r)}`);
    if (expectedReason) assert.equal(r.reasonCode, expectedReason, `${label} reasonCode`);
    assert.equal(airBit(nodes, rules), 0, `${label} strict AIR1 bit0 must be 0`);
  };
  const baseNodes = (targetExtra) => [
    { tag: 'div', parentLocalIndex: null, staticClasses: 'hud', style: 'display:block; width:400px' },
    { tag: 'div', parentLocalIndex: 0, ...targetExtra },
  ];
  for (const dirVal of [' ', '', '\t']) {
    checkFalse(`attrs.dir=${JSON.stringify(dirVal)} with div[dir]`, baseNodes({ staticClasses: 'score', attrs: { dir: dirVal } }), [
      { selector: '.score', declarations: 'display:block; width:150px' },
      { selector: 'div[dir]', declarations: 'display:inline-block; width:auto' },
    ]);
  }
  checkFalse('attrs.id="" with div[id]', baseNodes({ staticClasses: 'score', attrs: { id: '' } }), [
    { selector: '.score', declarations: 'display:block; width:150px' },
    { selector: 'div[id]', declarations: 'display:inline-block; width:auto' },
  ]);
  checkFalse('attrs.class=" " (only class source) with [class]', baseNodes({ attrs: { class: ' ' } }), [
    { selector: '.hud', declarations: 'display:block; width:400px' },
    { selector: 'div.score, div', declarations: 'display:block; width:150px' },
    { selector: '[class]', declarations: 'display:inline-block; width:auto' },
  ]);
  checkFalse('attrs.class=" " (only class source) with [class=" "]', baseNodes({ attrs: { class: ' ' } }), [
    { selector: 'div', declarations: 'display:block; width:150px' },
    { selector: '[class=" "]', declarations: 'display:inline-block; width:auto' },
  ]);
  checkFalse('attrs.class="" (only class source) with [class]', baseNodes({ attrs: { class: '' } }), [
    { selector: 'div', declarations: 'display:block; width:150px' },
    { selector: '[class]', declarations: 'display:inline-block; width:auto' },
  ]);
  for (const blank of [' ', '']) {
    checkFalse(`style width:150px vs attrs.style=${JSON.stringify(blank)}`, baseNodes({ style: 'display:block; width:150px', attrs: { style: blank } }), [], 'attribute-source-conflict');
    checkFalse(`style width:150px vs attrs.style=${JSON.stringify(blank)} plus external div rule`, baseNodes({ style: 'display:block; width:150px', attrs: { style: blank } }), [{ selector: 'div', declarations: 'display:block; width:auto' }], 'attribute-source-conflict');
  }
  checkFalse("staticClasses:'' vs attrs.class:'score'", baseNodes({ staticClasses: '', attrs: { class: 'score' } }), [
    { selector: '.score', declarations: 'display:block; width:150px' },
    { selector: 'div', declarations: 'display:block; width:auto' },
  ], 'attribute-source-conflict');
  checkFalse("className:'' vs attrs.class:'score'", baseNodes({ className: '', attrs: { class: 'score' }, style: 'display:block; width:150px' }), [], 'attribute-source-conflict');
  checkFalse("id:'' vs attrs.id:'x' with [id='x']", baseNodes({ id: '', attrs: { id: 'x' }, style: 'display:block; width:150px' }), [{ selector: '[id="x"]', declarations: 'width:auto; display:inline-block' }], 'attribute-source-conflict');
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    strings: ['div', ''],
    nodes: [[0xffffffff, 0, 0, 0, 1, 0, 0, 0], [0, 0, 1, 0, 0, 0, 1, 0]],
    rules: [{ selector: '[class]', declarations: 'display:inline-block; width:auto' }, { selector: 'div', declarations: 'display:block; width:150px' }],
  }).proven, false, 'tuple node with explicit empty pool class "" has present class attribute so [class] matches -> proven:false');
  // Tuple positive sanity with non-conflicting class:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, {
    strings: ['div', '', 'score'],
    nodes: [[0xffffffff, 0, 1, 0, 1, 0, 0, 0], [0, 0, 2, 0, 0, 0, 1, 0]],
    rules: [{ selector: '.score', declarations: 'display:block; width:150px' }],
  }).proven, true);

  // Required positive control: node with NO class (materializeNodeForProof emits staticClasses:'') + normal inline style must prove true:
  const cleanInlineNodes = [
    { tag: 'div', parentLocalIndex: null, style: 'display:block; width:800px' },
    { tag: 'div', parentLocalIndex: 0, style: 'display:block; width:150px' },
  ];
  const rInline = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, { nodes: cleanInlineNodes, rules: [] });
  assert.equal(rInline.proven, true, 'single-source staticClasses-less node inline fixed width must remain proven:true');
  const abInline = compileAir1Package({
    templates: [{ templateSourceId: 't-clean', nodes: cleanInlineNodes, slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'f32', ownerNodeLocalIndex: 1 }] }],
    intrinsicWidthProof: 'strict',
  });
  assert.equal(openTemplateDescriptors(abInline)[0].slots[0].slotFlags & 1, 1, 'compileAir1Package strict bit0 must be 1 for clean inline fixed-width node without class');
  // Also explicit staticClasses:'' alone + inline style is one class source (no conflict) and remains proven:true:
  assert.equal(proveIntrinsicWidthIsolation({ kind: 'text', node: { tag: 'div', staticClasses: '', style: 'display:block; width:150px' } }, { ancestors: [{ tag: 'section', style: 'display:block; width: 1600px' }] }).proven, true);
});

test('R8 targeted fuzz (>= 5,000 cases mixing subject :is/:where/:not combinator variants and empty/whitespace attribute sources) vs independent mini-DOM oracle', () => {
  const rng = createRng(2026122518);
  const N = 6500;
  let provenTrueCount = 0;
  let provenTrueCheckedAgainstOracle = 0;
  let falsePositives = 0;

  const subjectDangerSels = [
    ':is(body .score, html .score)',
    ':not(:not(body .score))',
    ':where(body .score, html .score)',
    ':is(body > .hud .score, .outer .score)',
    ':not(:not(html body .score))',
    ':where(:not(:not(body .score)))',
    ':is(body .score, :root .score)',
    ':is(.score:not(body .missing))',
    ':not(:is(.other, body .score))',
    ':is(div.app .score, body .score)',
  ];
  const safeSelfSels = [
    '.score',
    ':is(.score)',
    '.score:not(.off)',
    'div.score',
    '.hud > .score',
    '.hud .score',
  ];
  const attrDangerSels = ['[class]', '[id]', '[dir]', '[style]', '[class=" "]', '[class=""]', '[id=""]', '[dir=" "]', 'div[dir]', 'div[id]', '[style*="blue"]', '[style*="width"]'];
  const blankVals = ['', ' ', '\t', '  '];
  const goodStyles = ['display:block; width:150px', 'display:block; width:180px; min-width:0px'];
  const coloredStyles = ['color:red; display:block; width:150px', 'color:blue; display:block; width:150px'];

  function specOfR8(selText) {
    const ast = parseSelector(selText);
    let best = [0, 0, 0];
    for (const chain of ast.selectors) {
      let a = 0, b = 0, c = 0;
      for (let i = 0; i < chain.length; i += 2) {
        const comp = chain[i];
        if (comp.tag) c += 1;
        if (comp.id) a += 1;
        b += (comp.classes || []).length + (comp.attributes || []).length;
        for (const pc of comp.pseudoClasses || []) {
          if (pc.name === 'where') continue;
          if (pc.name === 'is' || pc.name === 'not') {
            const argStrs = pc.selectors ? pc.selectors.map((x) => (typeof x === 'string' ? x : x.selector)) : [pc.arg];
            for (const s of argStrs) {
              if (typeof s !== 'string') continue;
              try {
                const sp = specOfR8(s);
                if (sp[0] > a || (sp[0] === a && sp[1] > b)) { /* noop */ }
                a = Math.max(a, 0);
                void sp;
              } catch {}
            }
            // simpler exact spec via recursive list:
            let subBest = [0, 0, 0];
            for (const s of argStrs) {
              if (typeof s !== 'string') continue;
              try {
                const sp = specOfR8(s);
                if (sp[0] > subBest[0] || (sp[0] === subBest[0] && (sp[1] > subBest[1] || (sp[1] === subBest[1] && sp[2] > subBest[2])))) subBest = sp;
              } catch {}
            }
            a += subBest[0]; b += subBest[1]; c += subBest[2];
          } else b += 1;
        }
        if (comp.pseudoElements) c += comp.pseudoElements.length;
      }
      if (a > best[0] || (a === best[0] && (b > best[1] || (b === best[1] && c > best[2])))) best = [a, b, c];
    }
    return best;
  }
  const cmpSp = (x, y) => x[0] !== y[0] ? x[0] - y[0] : (x[1] !== y[1] ? x[1] - y[1] : x[2] - y[2]);

  function applyDecls(decls, state, spec, ordBase) {
    for (const part of String(decls || '').split(';')) {
      const ci = part.indexOf(':');
      if (ci <= 0) continue;
      const prop = part.slice(0, ci).trim().toLowerCase();
      let val = part.slice(ci + 1).trim();
      let imp = false;
      if (/!\s*important\s*$/i.test(val)) { imp = true; val = val.replace(/!\s*important\s*$/i, '').trim(); }
      val = val.toLowerCase();
      const cur = state.get(prop);
      const cand = { val, spec, imp, ord: ordBase };
      if (!cur || (cand.imp !== cur.imp ? cand.imp : (cmpSp(cand.spec, cur.spec) !== 0 ? cmpSp(cand.spec, cur.spec) > 0 : cand.ord >= cur.ord))) state.set(prop, cand);
    }
  }

  function buildRealDomR8(realHostNearestFirst, nodes, choices, hasBodyAbove) {
    let curParent = null;
    const hostEls = [];
    if (hasBodyAbove) {
      const bodyEl = createElement('body', { classes: [], attrs: { style: 'width:1200px' } }, null);
      hostEls.push(bodyEl);
      curParent = bodyEl;
    }
    const hostList = realHostNearestFirst.slice().reverse();
    for (const h of hostList) {
      if (hasBodyAbove && h.tag === 'body') continue;
      const attrs = {};
      if (h.staticClasses) attrs.class = h.staticClasses;
      const el = createElement(h.tag || 'div', { classes: (h.staticClasses || '').split(/\s+/).filter(Boolean), attrs }, curParent);
      if (curParent && !curParent.children.includes(el)) curParent.children.push(el);
      hostEls.push(el);
      curParent = el;
    }
    const nodeEls = new Array(nodes.length);
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i] || {};
      const ch = choices[i] || 0;
      const attrs = {};
      const clsRaw = ch === 1 && n.attrs && n.attrs.class !== undefined ? n.attrs.class : (n.staticClasses !== undefined ? n.staticClasses : (n.attrs && n.attrs.class));
      if (clsRaw !== undefined) attrs.class = clsRaw;
      const stRaw = ch === 1 && n.attrs && n.attrs.style !== undefined ? n.attrs.style : (n.style !== undefined ? n.style : (n.attrs && n.attrs.style));
      if (stRaw !== undefined) attrs.style = stRaw;
      if (n.attrs && n.attrs.id !== undefined && ch === 1) attrs.id = n.attrs.id;
      else if (n.id !== undefined) attrs.id = n.id;
      else if (n.attrs && n.attrs.id !== undefined) attrs.id = n.attrs.id;
      if (n.attrs && n.attrs.dir !== undefined && ch === 1) attrs.dir = n.attrs.dir;
      else if (n.dir !== undefined) attrs.dir = n.dir;
      else if (n.attrs && n.attrs.dir !== undefined) attrs.dir = n.attrs.dir;
      let pEl;
      if (n.parentLocalIndex === null || n.parentLocalIndex === undefined) pEl = curParent;
      else pEl = nodeEls[n.parentLocalIndex];
      const el = createElement(n.tag || 'div', { classes: (attrs.class || '').split(/\s+/).filter(Boolean), attrs }, pEl);
      if (pEl && !pEl.children.includes(el)) pEl.children.push(el);
      nodeEls[i] = el;
    }
    return { nodeEls, topHost: hostEls[0] || null };
  }

  function computeUnsafeR8(dom, targetIdx, rules) {
    const computeEl = (el, inhDir) => {
      const state = new Map();
      for (let ri = 0; ri < rules.length; ri += 1) {
        let m = false;
        try { m = oracleMatchesSelectorList(el, rules[ri].selector); } catch { m = false; }
        if (m) applyDecls(rules[ri].declarations, state, specOfR8(rules[ri].selector), ri * 1000);
      }
      if (el.attrs && el.attrs.style) applyDecls(el.attrs.style, state, [1, 0, 0], 1000000);
      const w = state.get('width') ? state.get('width').val : 'auto';
      const d = state.get('display') ? state.get('display').val : (el.tag === 'div' ? 'block' : 'inline');
      const dirCss = state.get('direction') ? state.get('direction').val : null;
      const dirAttr = el.attrs ? el.attrs.dir : undefined;
      const dir = dirCss || (dirAttr === 'rtl' ? 'rtl' : (dirAttr === 'ltr' ? 'ltr' : inhDir));
      return { width: w, display: d, direction: dir };
    };
    let p = dom.nodeEls[targetIdx].parent;
    const chain = [];
    while (p) { chain.unshift(p); p = p.parent; }
    let inhDir = 'ltr';
    let parentComp = { display: 'block', width: '1200px' };
    for (const el of chain) { const c = computeEl(el, inhDir); inhDir = c.direction; parentComp = c; }
    const t = computeEl(dom.nodeEls[targetIdx], inhDir);
    if (t.direction === 'rtl') return 'rtl';
    if (t.display === 'inline') return 'display:inline';
    const pFlexGrid = parentComp.display === 'flex' || parentComp.display === 'inline-flex' || parentComp.display === 'grid' || parentComp.display === 'inline-grid';
    if (t.display === 'inline-block' && t.width === 'auto' && !pFlexGrid) return 'shrink-to-fit inline-block auto';
    if ((t.width === 'auto' || t.width === '100%' || t.width.endsWith('%')) && t.display === 'block' && parentComp.width === 'auto' && pFlexGrid === false && parentComp.display !== 'block') return 'percent/auto CB';
    return null;
  }

  for (let iter = 0; iter < N; iter += 1) {
    const nodes = [
      { tag: 'div', parentLocalIndex: null, staticClasses: rng.chance(0.7) ? 'hud' : 'app hud', style: 'display:block; width:400px' },
      { tag: 'div', parentLocalIndex: 0, staticClasses: rng.chance(0.8) ? 'score' : 'other', style: rng.pick(goodStyles) },
    ];
    const rules = [
      { selector: '.score', declarations: 'display:block; width:150px' },
    ];
    let ctxAnc;
    const ancMode = rng.int(5);
    if (ancMode === 1) ctxAnc = [{ tag: 'div', staticClasses: 'app' }];
    else if (ancMode === 2) ctxAnc = [{ tag: 'div', staticClasses: 'inner' }];
    else if (ancMode === 3) ctxAnc = [];
    else if (ancMode === 4) ctxAnc = [{ tag: 'body' }];

    // Inject P1-1 style subject pseudo-class rules:
    if (rng.chance(0.75)) {
      rules.push({ selector: rng.pick(subjectDangerSels), declarations: rng.pick(['display:inline-block; width:auto', 'width:auto', 'display:inline']) });
    } else if (rng.chance(0.5)) {
      rules.push({ selector: rng.pick(safeSelfSels), declarations: 'display:block; width:160px' });
    }

    // Inject P1-2 style empty/whitespace attribute sources:
    if (rng.chance(0.7)) {
      const kind = rng.pick(['dir', 'id', 'class', 'style']);
      const bv = rng.pick(blankVals);
      if (kind === 'dir') {
        nodes[1].attrs = { ...(nodes[1].attrs || {}), dir: bv };
      } else if (kind === 'id') {
        nodes[1].attrs = { ...(nodes[1].attrs || {}), id: bv };
        if (rng.chance(0.3)) nodes[1].id = rng.pick(['', 'x', ' ']);
      } else if (kind === 'class') {
        if (rng.chance(0.4)) {
          nodes[1].staticClasses = ''; // single-source empty class or explicit empty class
          delete nodes[1].attrs?.class;
          nodes[1].attrs = { ...(nodes[1].attrs || {}), class: rng.chance(0.5) ? bv : 'score' };
          if (nodes[1].attrs.class === bv && rng.chance(0.7)) delete nodes[1].staticClasses;
        } else {
          delete nodes[1].staticClasses;
          nodes[1].attrs = { ...(nodes[1].attrs || {}), class: bv };
          if (rng.chance(0.3)) nodes[1].attrs.class = rng.chance(0.5) ? ' ' : '';
        }
      } else {
        if (rng.chance(0.5)) nodes[1].attrs = { ...(nodes[1].attrs || {}), style: bv };
        else { nodes[1].style = rng.pick(coloredStyles); nodes[1].attrs = { style: bv === ' ' ? coloredStyles[1] : bv }; }
      }
    }
    if (rng.chance(0.45)) {
      rules.push({ selector: rng.pick(attrDangerSels), declarations: rng.pick(['display:inline-block; width:auto', 'width:auto', 'display:block; width:auto']) });
    }
    if (rng.chance(0.2)) rules.push({ selector: 'body .score', declarations: 'display:inline-block; width:auto' });

    const ctx = { nodes, rules };
    if (ctxAnc !== undefined) ctx.ancestors = ctxAnc;
    const res = proveIntrinsicWidthIsolation({ kind: 'text', nodeIndex: 1 }, ctx);
    if (!res.proven) continue;
    provenTrueCount += 1;

    // Independent oracle over ALL plausible DOM interpretations (real external host chain vs omitted host chain):
    const ambig = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      if (!n) continue;
      if (n.attrs && n.attrs.class !== undefined && n.attrs.class !== (n.staticClasses !== undefined ? n.staticClasses : n.attrs.class) && n.staticClasses !== undefined) ambig.push(i);
      else if (n.attrs && n.attrs.style !== undefined && n.attrs.style !== n.style && n.style !== undefined) ambig.push(i);
      else if (n.attrs && n.attrs.id !== undefined && n.id !== undefined && n.attrs.id !== n.id) ambig.push(i);
    }
    const choicesList = [];
    for (let mask = 0; mask < (1 << ambig.length); mask += 1) {
      const ch = new Array(nodes.length).fill(0);
      for (let b = 0; b < ambig.length; b += 1) if (mask & (1 << b)) ch[ambig[b]] = 1;
      choicesList.push(ch);
    }
    // Also consider interpretations where template root is direct child of body (vs nested in div.app):
    const hostVariants = [
      [{ tag: 'body' }],
      [{ tag: 'div', staticClasses: 'app' }, { tag: 'body' }],
    ];
    const seenPair = new Set();
    let unsafeReason = null;
    for (const hv of hostVariants) {
      for (const ch of choicesList) {
        const key = JSON.stringify(ch) + JSON.stringify(hv);
        if (seenPair.has(key)) continue;
        seenPair.add(key);
        const dom = buildRealDomR8(hv, nodes, ch, true);
        const u = computeUnsafeR8(dom, 1, rules);
        if (u) { unsafeReason = u; break; }
      }
      if (unsafeReason) break;
    }
    provenTrueCheckedAgainstOracle += 1;
    if (unsafeReason) {
      falsePositives += 1;
      assert.fail(`R8 fuzz false positive (${unsafeReason}): prover=${res.reasonCode} ctx=${JSON.stringify(ctx)}`);
    }
  }
  assert.equal(falsePositives, 0);
  assert.ok(provenTrueCount > 100, `expected meaningful number of proven:true samples to cross-check, got ${provenTrueCount}`);
  console.log('    [R8 targeted fuzz] total=' + N + ', provenTrue=' + provenTrueCount + ', oracleCheckedProvenTrue=' + provenTrueCheckedAgainstOracle + ', oracle false positives=' + falsePositives);
});
