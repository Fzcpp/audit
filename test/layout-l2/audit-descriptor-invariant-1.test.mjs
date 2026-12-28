import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildFullDescriptorFromState,
  buildTemplatePlan,
  createTemplateDescriptorContext,
  decodeAir1Templates,
  decodeLk2TemplateBytes,
  nodeExtraKey,
  normalizeChangedSlots,
  resolveTemplateFromRegistry,
  textContentKey,
} from '../../src/layout-l2/descriptor.mjs';

function makePlan() {
  return buildTemplatePlan({
    templateId: 'invariant.card',
    nodes: [{
      tag: 'div',
      style: { display: 'block', width: '100px', height: '50px' },
      children: [
        { tag: 'span', style: { display: 'block', width: '40px', height: '10px' }, text: 'hi' },
        { tag: '#text', text: 'tail' },
      ],
    }],
    slots: [
      { name: 'w', type: 'style', targetLocalIndex: 0, prop: 'width' },
      { name: 'label', type: 'text', targetLocalIndex: 1 },
    ],
  });
}

function makeContextWithBaseline() {
  const ctx = createTemplateDescriptorContext(makePlan());
  const init = ctx.buildInitialTree();
  const localToKernel = new Map(init.nodeRecords.map((rec, i) => [i, rec.id]));
  return { ctx, init: { ...init, localToKernel, nodeIdsByLocal: localToKernel } };
}

test('textContentKey never throws on BigInt, circular, or accessor-throwing bundles', () => {
  assert.equal(typeof textContentKey({ a: 10n }), 'string');
  const circular = {};
  circular.self = circular;
  assert.equal(typeof textContentKey(circular), 'string');
  const hostile = Object.defineProperty({}, 'x', {
    enumerable: true,
    get() { throw new Error('getter boom'); },
  });
  assert.equal(typeof textContentKey(hostile), 'string');
  assert.equal(textContentKey(null), textContentKey(undefined));
  assert.equal(textContentKey({ a: NaN }), textContentKey({ a: null }));
});

test('nodeExtraKey tolerates nullish/non-object nodes and normalizes spans', () => {
  assert.equal(typeof nodeExtraKey(null), 'string');
  assert.equal(typeof nodeExtraKey(undefined), 'string');
  assert.equal(typeof nodeExtraKey('div'), 'string');
  const parsed = JSON.parse(nodeExtraKey({ tag: 'div', colSpan: 0, rowSpan: -2 }));
  assert.equal(parsed.colSpan, 1);
  assert.equal(parsed.rowSpan, 1);
  const parsedNaN = JSON.parse(nodeExtraKey({ tag: 'div', colSpan: NaN, rowSpan: Infinity }));
  assert.equal(parsedNaN.colSpan, 1);
  assert.equal(parsedNaN.rowSpan, 1);
});

test('normalizeChangedSlots survives hostile entries without throwing or polluting prototypes', () => {
  assert.deepEqual(normalizeChangedSlots(10n), [{ name: '10', hasExplicitValue: false }]);
  assert.deepEqual(normalizeChangedSlots(Symbol('x')), []);
  assert.deepEqual(normalizeChangedSlots(NaN), []);
  assert.deepEqual(normalizeChangedSlots(Infinity), []);
  assert.doesNotThrow(() => normalizeChangedSlots([{ name: 'width', get value() { throw new Error('value boom'); } }]));
  assert.doesNotThrow(() => normalizeChangedSlots(Object.defineProperty({}, 'width', {
    enumerable: true,
    get() { throw new Error('key boom'); },
  })));
  const circularNested = {};
  circularNested.changedSlots = circularNested;
  assert.doesNotThrow(() => normalizeChangedSlots(circularNested));
  const bigintPair = normalizeChangedSlots([['width', 10n]]);
  assert.equal(bigintPair[0].name, 'width');
  assert.equal(typeof bigintPair[0].value, 'bigint');
  const pollutedInput = JSON.parse('{"__proto__":{"polluted":1}}');
  assert.doesNotThrow(() => normalizeChangedSlots(pollutedInput));
  assert.equal({}.polluted, undefined);
  const numericName = normalizeChangedSlots([{ name: 42, value: '1px' }]);
  assert.equal(numericName[0].name, '42');
});

test('normalizeChangedSlots does not mutate caller objects', () => {
  const item = { name: 'width', value: '10px' };
  const out = normalizeChangedSlots([item]);
  assert.notEqual(out[0], item);
  assert.deepEqual(item, { name: 'width', value: '10px' });
  const single = { name: 'width', value: '10px' };
  const outSingle = normalizeChangedSlots(single);
  assert.notEqual(outSingle[0], single);
  assert.deepEqual(single, { name: 'width', value: '10px' });
});

test('buildTemplatePlan handles primitive roots, hostile fields, cyclic children, and bad spans', () => {
  assert.equal(buildTemplatePlan(null).nodeCount, 0);
  assert.equal(buildTemplatePlan('div').nodeCount, 0);
  assert.equal(buildTemplatePlan(10n).nodeCount, 0);
  const throwingTag = buildTemplatePlan({ nodes: [{ get tag() { throw new Error('tag boom'); } }] });
  assert.equal(throwingTag.nodes[0].tag, 'div');
  const throwingStp = buildTemplatePlan({
    nodes: [{ tag: { [Symbol.toPrimitive]() { throw new Error('stp boom'); } } }],
  });
  assert.equal(typeof throwingStp.nodes[0].tag, 'string');
  const spans = buildTemplatePlan({ nodes: [{ tag: 'div', colSpan: 0, rowSpan: -2 }] });
  assert.equal(spans.nodes[0].colSpan, 1);
  assert.equal(spans.nodes[0].rowSpan, 1);
  const spansNaN = buildTemplatePlan({ nodes: [{ tag: 'div', colSpan: NaN, rowSpan: Infinity }] });
  assert.equal(spansNaN.nodes[0].colSpan, 1);
  assert.equal(spansNaN.nodes[0].rowSpan, 1);
  const cyclic = { tag: 'div' };
  cyclic.children = [cyclic];
  assert.doesNotThrow(() => buildTemplatePlan({ nodes: [cyclic] }));
  const cyclicPlan = buildTemplatePlan({ nodes: [cyclic] });
  assert.equal(cyclicPlan.nodeCount, 1);
  const bigintChild = buildTemplatePlan({ nodes: [10n] });
  assert.equal(bigintChild.nodeCount, 1);
  assert.equal(bigintChild.nodes[0].text, '10');
});

test('buildTemplatePlan treats invalid flat parents as roots without creating cycles', () => {
  const plan = buildTemplatePlan({
    nodes: [
      { tag: 'div', parentLocalIndex: 0 },
      { tag: 'span', parentLocalIndex: 99 },
      { tag: 'p', parentLocalIndex: -3 },
    ],
  });
  assert.equal(plan.nodeCount, 3);
  assert.deepEqual(plan.rootLocalIndices, [0, 1, 2]);
  assert.ok(plan.nodes.every((node) => node.parentLocalIndex === null));
});

test('resolveTemplateFromRegistry is prototype-safe and survives throwing registries', () => {
  assert.equal(resolveTemplateFromRegistry({}, 'constructor'), null);
  assert.equal(resolveTemplateFromRegistry({}, 'toString'), null);
  const ownProtoTemplate = { templateId: 'own-proto' };
  const registry = {};
  Object.defineProperty(registry, '__proto__', { value: ownProtoTemplate, enumerable: true });
  assert.equal(resolveTemplateFromRegistry(registry, '__proto__'), null);
  assert.equal({}.templateId, undefined);
  const throwingRef = { get templateId() { throw new Error('tid boom'); } };
  assert.doesNotThrow(() => resolveTemplateFromRegistry({}, throwingRef));
  const throwingTemplates = { templates: [{ get templateId() { throw new Error('tt boom'); } }] };
  assert.doesNotThrow(() => resolveTemplateFromRegistry(throwingTemplates, 'missing'));
  assert.equal(resolveTemplateFromRegistry(throwingTemplates, 'missing'), null);
  const proxyRegistry = new Proxy({}, { get() { throw new Error('proxy boom'); } });
  assert.doesNotThrow(() => resolveTemplateFromRegistry(proxyRegistry, 'missing'));
  assert.equal(resolveTemplateFromRegistry({ good: { templateId: 'good' } }, 'good').templateId, 'good');
});

test('decodeLk2TemplateBytes rejects invalid buffers and slots with clear errors and never mutates source', () => {
  assert.throws(() => decodeLk2TemplateBytes(undefined, [], 1), TypeError);
  assert.throws(() => decodeLk2TemplateBytes(null, [], 1), TypeError);
  assert.throws(() => decodeLk2TemplateBytes(42, [], 1), TypeError);
  assert.throws(() => decodeLk2TemplateBytes(new Uint8Array(16), 42, 1), TypeError);
  assert.throws(() => decodeLk2TemplateBytes(new Uint8Array(16), [null], 1), TypeError);
  assert.throws(() => decodeLk2TemplateBytes(new Uint8Array(16), [], 0n), RangeError);
  const source = new Uint8Array(16);
  const out = decodeLk2TemplateBytes(source, [{ nodeIdOffset: 0, localParentIndex: null }], 5);
  assert.ok(Array.from(source).every((byte) => byte === 0));
  assert.ok(Array.from(out).some((byte) => byte !== 0));
});

test('decodeAir1Templates rejects null options without a bare property-read crash', () => {
  assert.throws(() => decodeAir1Templates(null, null), TypeError);
  assert.throws(
    () => decodeAir1Templates(null, null),
    (err) => err instanceof TypeError && !/reading 'containerOptions'/.test(err.message),
  );
});

test('buildInitialTree tolerates null context, NaN rootPx, and invalid node ids', () => {
  const ctx = createTemplateDescriptorContext(makePlan());
  assert.equal(ctx.buildInitialTree(null).descriptor.nodes.length, 3);
  assert.equal(ctx.buildInitialTree({ rootPx: NaN }).descriptor.nodes.length, 3);
  const invalidIds = ctx.buildInitialTree({ nodeIds: [-1, 'x', NaN] });
  assert.ok(invalidIds.nodeRecords.every((rec) => Number.isInteger(rec.id) && rec.id >= 1));
  const nanBase = ctx.buildInitialTree({ nodeBaseId: NaN });
  assert.ok(nanBase.nodeRecords.every((rec) => Number.isInteger(rec.id) && rec.id >= 1));
});

test('diffForChanges tolerates missing baseline maps and invalid indices without fabricating touched locals', () => {
  const { ctx, init } = makeContextWithBaseline();
  const plain = ctx.buildInitialTree();
  assert.doesNotThrow(() => ctx.diffForChanges(plain, [{ name: 'w', value: '120px' }]));
  const noMaps = ctx.diffForChanges({ nodeStyles: init.nodeStyles }, [{ name: 'w', value: '120px' }]);
  assert.equal(noMaps.needsFull, false);
  for (const badIndex of [-1, 0.5, NaN, 999999]) {
    const result = ctx.diffForChanges(init, [{ index: badIndex, value: { width: '10px' } }]);
    assert.equal(result.touchedLocals.includes(badIndex), false);
    assert.equal(result.ops.length, 0);
  }
  assert.doesNotThrow(() => ctx.diffForChanges(init, [{ index: 10n, value: { width: '10px' } }]));
  const bigintResult = ctx.diffForChanges(init, [{ index: 10n, value: { width: '10px' } }]);
  assert.equal(bigintResult.touchedLocals.includes(10n), false);
  assert.doesNotThrow(() => ctx.diffForChanges(init, [{ name: 'w', value: '10px' }], null));
});

test('diffForChanges rejects NaN rootPx instead of emitting NaNpx ops', () => {
  const { ctx, init } = makeContextWithBaseline();
  const result = ctx.diffForChanges(init, [{ name: 'w', value: '10rem' }], { rootPx: NaN });
  const styleOps = result.ops.filter((op) => op.op === 9);
  assert.ok(styleOps.every((op) => !String(op.style.width).includes('NaN')));
  assert.doesNotThrow(() => JSON.stringify(result.ops));
});

test('diffForChanges does not mutate the baseline nodeStyles', () => {
  const { ctx, init } = makeContextWithBaseline();
  const before = JSON.stringify(init.nodeStyles);
  ctx.diffForChanges(init, [{ name: 'w', value: '555px' }]);
  assert.equal(JSON.stringify(init.nodeStyles), before);
});

test('buildFullDescriptorFromState tolerates null snapshot/context/options and invalid ids', () => {
  const plan = makePlan();
  assert.doesNotThrow(() => buildFullDescriptorFromState(null, {}));
  assert.doesNotThrow(() => buildFullDescriptorFromState(plan, null));
  assert.doesNotThrow(() => buildFullDescriptorFromState(plan, undefined));
  assert.doesNotThrow(() => buildFullDescriptorFromState(plan, { nodeStyles: null, nodeTextBundles: null }, null, null));
  const built = buildFullDescriptorFromState(plan, { nodeStyles: [{ width: '1px' }] }, { nodeIds: [-5, 'bad', NaN] });
  assert.ok(built.init.nodeRecords.every((rec) => Number.isInteger(rec.id) && rec.id >= 1));
});

test('diffForChanges text path uses sanitized kernel ids and never throws Lk2EncodeError on invalid baseline ids', () => {
  const { ctx, init } = makeContextWithBaseline();
  const badBaseline = {
    ...init,
    localToKernel: undefined,
    nodeIdsByLocal: new Map([[1, 'bad']]),
  };
  delete badBaseline.localToKernel;
  assert.doesNotThrow(() => ctx.diffForChanges(badBaseline, [{ index: 1, text: 'changed' }]));
  const textResult = ctx.diffForChanges(badBaseline, [{ index: 1, text: 'changed' }]);
  assert.equal(textResult.needsFull, false);
  assert.ok(textResult.ops.some((op) => op.nodeId === 2));
  assert.ok(textResult.ops.every((op) => op.nodeId === undefined || (Number.isInteger(op.nodeId) && op.nodeId >= 1 && op.nodeId <= 0xfffffffe)));
  const slotBaseline = {
    ...init,
    localToKernel: undefined,
    nodeIdsByLocal: new Map([[0, 'bad'], [1, NaN], [2, -1]]),
  };
  delete slotBaseline.localToKernel;
  assert.doesNotThrow(() => ctx.diffForChanges(slotBaseline, [{ name: 'label', value: 'changed' }]));
  const slotResult = ctx.diffForChanges(slotBaseline, [{ name: 'label', value: 'changed' }]);
  assert.equal(slotResult.needsFull, false);
  assert.ok(slotResult.ops.every((op) => op.nodeId === undefined || (Number.isInteger(op.nodeId) && op.nodeId >= 1 && op.nodeId <= 0xfffffffe)));
});

test('buildInitialTree and buildFullDescriptorFromState drop garbage hand-built rootLocalIndices from descriptor.roots', () => {
  const plan = makePlan();
  const handPlan = { ...plan, rootLocalIndices: ['x', -1, 0, NaN, 0.5, null, 999, 2] };
  const ctx = createTemplateDescriptorContext(handPlan);
  const initial = ctx.buildInitialTree();
  const isValidKernelId = (id) => Number.isInteger(id) && id >= 1 && id <= 0xfffffffe;
  assert.ok(initial.descriptor.roots.length > 0);
  assert.ok(initial.descriptor.roots.every(isValidKernelId));
  assert.deepEqual(initial.descriptor.roots, [1, 3]);
  const full = buildFullDescriptorFromState(handPlan, {});
  assert.ok(full.descriptor.roots.length > 0);
  assert.ok(full.descriptor.roots.every(isValidKernelId));
  assert.deepEqual(full.descriptor.roots, [1, 3]);
  assert.ok(full.init.nodeRecords.every((rec) => isValidKernelId(rec.id)));
});

test('valid documented behavior still works end to end', () => {
  const { ctx, init } = makeContextWithBaseline();
  const result = ctx.diffForChanges(init, [{ name: 'w', value: '150px' }]);
  assert.equal(result.needsFull, false);
  assert.equal(result.next.nodeStyles[0].width, '150px');
  assert.equal(init.nodeStyles[0].width, '100px');
  const textResult = ctx.diffForChanges(init, [{ name: 'label', value: 'changed' }]);
  assert.equal(textResult.needsFull, false);
  assert.ok(textResult.ops.some((op) => op.op === 10));
});
