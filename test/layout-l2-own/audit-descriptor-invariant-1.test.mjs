import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildLk2FullForOracle,
  buildModelFromInput,
  cloneModel,
  extractDirectNodeChange,
  isRawPatchNamedOpName,
  normalizeViewportInput,
  applyRawPatchToModel,
  serializeModelToDescriptor,
} from '../../src/layout-l2-own/descriptor.mjs';

function buildTree() {
  return {
    viewport: { width: 800, height: 600, dpr: 1 },
    nodes: [
      { key: 10, style: { display: 'block', width: '300px', height: '300px' } },
      { key: 20, parentKey: 10, order: 0, style: { display: 'block', width: '100px', height: '50px' } },
      { key: 30, parentKey: 20, order: 0, style: { display: 'block', width: '60px', height: '25px' } },
      { key: 50, parentKey: 10, order: 1, style: { display: 'block', width: '140px', height: '110px' } },
    ],
  };
}

function assertMissingNodeRefThrows(fn, label) {
  assert.throws(fn, (err) => {
    assert.equal(err.code, 'MISSING_NODE_REF', `${label}: error code`);
    assert.match(err.message, /does not exist|could not move/, `${label}: error message explains the rejection`);
    return true;
  }, `${label}: must throw`);
}

test('M1190 invariant: normalizeViewportInput never returns a zero/negative/non-finite dimension (zero is missing, not a size)', () => {
  assert.deepEqual(
    normalizeViewportInput({ width: 0, height: 100, dpr: 1 }),
    { width: 800, height: 100, dpr: 1 },
    'width 0 falls back to the default width instead of a degenerate 0 viewport',
  );
  assert.deepEqual(
    normalizeViewportInput({ width: 100, height: 0, dpr: 1 }),
    { width: 100, height: 600, dpr: 1 },
    'height 0 falls back to the default height',
  );
  assert.deepEqual(
    normalizeViewportInput({ width: 0, height: 0, dpr: 0 }),
    { width: 800, height: 600, dpr: 1 },
    'dpr 0 and zero dimensions all fall back together',
  );
  assert.deepEqual(
    normalizeViewportInput({ width: -5, height: 100, dpr: 1 }, { width: 7, height: 8, dpr: 1 }),
    { width: 7, height: 100, dpr: 1 },
    'negative width falls back to the caller-supplied fallback',
  );
  assert.deepEqual(
    normalizeViewportInput({ width: '400', height: '300', dpr: '2' }),
    { width: 400, height: 300, dpr: 2 },
    'valid positive numeric strings still coerce (documented input tolerance preserved)',
  );
});

test('M1190 invariant: a patch parent supplied only as newParentId is validated like parentKey (missing parent rejects; no silent orphan root)', () => {
  const model = buildModelFromInput(buildTree());

  assertMissingNodeRefThrows(
    () => applyRawPatchToModel(model, { nodes: [{ key: 'n2', newParentId: 999, order: 1, style: { display: 'block', width: '50px', height: '50px' } }] }),
    'patch.nodes create with missing newParentId',
  );
  assert.deepEqual([...model.nodes.keys()].sort((a, b) => a - b), [10, 20, 30, 50], 'source model unchanged after rejected create');

  assertMissingNodeRefThrows(
    () => applyRawPatchToModel(model, { nodes: [{ key: 20, newParentId: 999, style: { width: '88px' } }] }),
    'patch.nodes existing-node reparent with missing newParentId',
  );

  assertMissingNodeRefThrows(
    () => applyRawPatchToModel(model, { ops: [{ op: 'insert', key: 'n3', newParentId: 999, order: 0, style: { display: 'block', width: '50px', height: '50px' } }] }),
    'raw insert op with missing newParentId',
  );

  // Valid control: newParentId naming an existing node must still create under it.
  const ok = applyRawPatchToModel(model, { nodes: [{ key: 'n4', newParentId: 10, order: 2, style: { display: 'block', width: '50px', height: '50px' } }] });
  assert.equal(ok.model.nodes.get('n4').parentKey, 10, 'valid newParentId create lands under the named parent');
});

test('M1190 invariant: raw move with a numeric-string nodeId self-parent rejects (no silent root promotion)', () => {
  const model = buildModelFromInput(buildTree());
  // Regression pin: on the pre-hardening code this call already rejected, but only
  // incidentally (resolveModelKey returned the string '20' while the stored parent
  // key is the number 20, so the self-check missed and the move failed downstream
  // with a misleading detail). The hardened check resolves the target through
  // resolveExistingModelKey, so the numeric and string spellings of the same node
  // reject identically — and the source model stays untouched either way.
  for (const nodeRef of [{ nodeId: '20' }, { nodeId: 20 }, { key: '20' }]) {
    assertMissingNodeRefThrows(
      () => applyRawPatchToModel(model, { ops: [{ op: 'move', ...nodeRef, parentKey: 20, order: 0 }] }),
      `move node 20 under itself via ${JSON.stringify(nodeRef)}`,
    );
    assert.equal(model.nodes.get(20).parentKey, 10, 'source model parent unchanged after rejected self-move');
  }
});

test('M1190 invariant: cloneModel deep-copies the text bundle (mutating a clone bundle entry never bleeds into the source model)', () => {
  const model = buildModelFromInput({
    nodes: [{ key: 1, text: 'hi', style: { display: 'block', width: '100px', height: '20px' } }],
  });
  const before = model.nodes.get(1);
  assert.ok(before.textBundle && Array.isArray(before.textBundle.inline), 'fixture node carries a bundle with inline entries');

  const copy = cloneModel(model);
  const copied = copy.nodes.get(1);
  assert.notEqual(copied.textBundle, before.textBundle, 'clone bundle is a distinct object');
  assert.notEqual(copied.textBundle.inline, before.textBundle.inline, 'clone inline array is distinct');

  copied.textBundle.inline[0].text = 'MUTATED';
  assert.notEqual(before.textBundle.inline[0].text, 'MUTATED', 'source bundle entry untouched by clone mutation');
});

test('M1190 invariant: buildModelFromInput detaches an explicit caller textBundle (later caller mutation does not rewrite the model)', () => {
  const bundle = {
    text: 'hi',
    inline: [{ kind: 'text', text: 'hi' }],
    textMetrics: null,
    fontMetrics: null,
    metricsRev: 0,
  };
  const model = buildModelFromInput({
    nodes: [{ key: 1, style: { display: 'block' }, textBundle: bundle }],
  });
  bundle.text = 'CHANGED';
  bundle.inline[0].text = 'CHANGED2';
  const node = model.nodes.get(1);
  assert.equal(node.textBundle.text, 'hi', 'model bundle text survives caller mutation');
  assert.equal(node.textBundle.inline[0].text, 'hi', 'model bundle inline entry survives caller mutation');
});

test('M1190 invariant: serializeModelToDescriptor and buildLk2FullForOracle never emit a self-parent (crafted state serializes as root)', () => {
  const model = buildModelFromInput(buildTree());
  // Craft the degenerate state directly (finalizeModelLinks would repair it on rebuild).
  model.nodes.get(20).parentKey = 20;

  const descriptor = serializeModelToDescriptor(model);
  const rec20 = descriptor.nodes.find((n) => n.key === 20);
  assert.equal(rec20.parentKey, null, 'descriptor parentKey is null for a self-parented node');
  assert.ok(descriptor.roots.includes(20), 'descriptor roots include the self-parented node');

  const full = buildLk2FullForOracle(model);
  const lk2Node20 = full.nodes.find((n) => full.roots.includes(n.id) || n.id === model.idByKey.get(20));
  const selfParented = full.nodes.find((n) => n.id === model.idByKey.get(20));
  assert.equal(selfParented.parentId, null, 'LK2 full parentId is null for a self-parented node');
  assert.ok(full.roots.includes(selfParented.id), 'LK2 roots include the self-parented node');
  void lk2Node20;
});

test('M1190 invariant: extractDirectNodeChange accepts paint-only/opacity names (color/opacity route like layout props, unknown names still null)', () => {
  assert.deepEqual(
    extractDirectNodeChange({ name: 'color', value: 'red' }),
    { targetRef: { nodeLocalIndex: 0 }, style: { color: 'red' } },
    'paint-only {name:color} extracts a style patch',
  );
  assert.deepEqual(
    extractDirectNodeChange({ name: 'opacity', value: 0.5 }),
    { targetRef: { nodeLocalIndex: 0 }, style: { opacity: 0.5 } },
    '{name:opacity} extracts a style patch',
  );
  assert.deepEqual(
    extractDirectNodeChange({ name: 'width', value: '10px' }),
    { targetRef: { nodeLocalIndex: 0 }, style: { width: '10px' } },
    'layout {name:width} control still extracts',
  );
  assert.equal(extractDirectNodeChange({ name: 'not-a-prop', value: 'x' }), null, 'unknown prop name still yields null');
  assert.equal(extractDirectNodeChange({}), null, 'empty input still yields null');
});

test('M1190 invariant: isRawPatchNamedOpName rejects non-string input instead of relying on Set coercion', () => {
  // Pin: Set.has never coerces, so the pre-hardening body already returned false
  // for these inputs【代码实证】. The explicit typeof guard keeps that contract
  // stable if the membership test is ever reimplemented (e.g. name.toLowerCase()).
  assert.equal(isRawPatchNamedOpName(null), false, 'null is not a raw op name');
  assert.equal(isRawPatchNamedOpName(undefined), false, 'undefined is not a raw op name');
  assert.equal(isRawPatchNamedOpName(123), false, 'numbers are not raw op names');
  assert.equal(isRawPatchNamedOpName('style'), true, 'valid raw op name control');
  assert.equal(isRawPatchNamedOpName('Style'), false, 'case-sensitive control: Set membership is exact');
});
