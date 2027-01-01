import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { STYLE_RECORD_V2_STRIDE_WORDS } from '../../src/air-contracts/style-record-v2.mjs';
import { doc, el, textNode } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function near(actual, expected, label, eps = 1e-6) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${actual} to be within ${eps} of ${expected}`,
  );
}

test('structured animation and transition entries decode multiple animations with exact timing fields', () => {
  const harness = createKernelTestHarness([
    {
      selector: '.multi',
      declarations: {
        animation: 'float 2s ease-in-out infinite, pulse 1s linear 0.25s 3 alternate both paused',
        transition: 'transform .2s ease, opacity 1s linear 0.1s',
      },
    },
    {
      selector: '.single',
      declarations: {
        animation: 'solo 1.25s cubic-bezier(0,.5,1,.5) 2 reverse forwards',
        transition: 'width .25s steps(4, end) .5s',
      },
    },
  ]);
  try {
    const multi = el('div', { className: 'multi' });
    const single = el('div', { className: 'single' });
    harness.resolveTree(doc([multi, single]), { viewport: VP });

    const multiStyle = harness.getAnimationStyle(multi);
    assert.equal(multiStyle.animations.length, 2);
    assert.deepEqual(multiStyle.animations.map((a) => a.name), ['float', 'pulse']);
    assert.deepEqual(multiStyle.animations.map((a) => a.duration), [2, 1], 'animation durations are seconds');
    assert.deepEqual(multiStyle.animations.map((a) => a.timingFunction), ['ease-in-out', 'linear']);
    assert.deepEqual(multiStyle.animations.map((a) => a.iterationCount), ['infinite', 3]);
    assert.deepEqual(multiStyle.animations.map((a) => a.delay), [0, 0.25]);
    assert.deepEqual(multiStyle.animations.map((a) => a.direction), ['normal', 'alternate']);
    assert.deepEqual(multiStyle.animations.map((a) => a.fillMode), ['none', 'both']);
    assert.deepEqual(multiStyle.animations.map((a) => a.playState), ['running', 'paused']);
    assert.equal(multiStyle.transitions.length, 2);
    assert.deepEqual(multiStyle.transitions.map((t) => t.property), ['transform', 'opacity']);
    near(multiStyle.transitions[0].duration, 0.2, 'transform transition duration (s)');
    assert.equal(multiStyle.transitions[0].timingFunction, 'ease');
    assert.equal(multiStyle.transitions[0].delay, 0);
    assert.equal(multiStyle.transitions[1].duration, 1);
    assert.equal(multiStyle.transitions[1].timingFunction, 'linear');
    near(multiStyle.transitions[1].delay, 0.1, 'opacity transition delay (s)');
    assert.deepEqual(harness.getComputedBox(multi).animationStyle, multiStyle);

    const singleStyle = harness.getAnimationStyle(single);
    assert.equal(singleStyle.animations.name, 'solo');
    assert.equal(singleStyle.animations.duration, 1.25);
    assert.equal(singleStyle.animations.timingFunction, 'cubic-bezier(0, 0.5, 1, 0.5)');
    assert.equal(singleStyle.animations.iterationCount, 2);
    assert.equal(singleStyle.animations.delay, 0);
    assert.equal(singleStyle.animations.direction, 'reverse');
    assert.equal(singleStyle.animations.fillMode, 'forwards');
    assert.equal(singleStyle.animations.playState, 'running');
    assert.equal(singleStyle.transitions.property, 'width');
    near(singleStyle.transitions.duration, 0.25, 'width transition duration (s)');
    assert.equal(singleStyle.transitions.timingFunction, 'steps(4, end)');
    near(singleStyle.transitions.delay, 0.5, 'width transition delay (s)');
    assert.deepEqual(harness.getComputedBox(single).animationStyle, singleStyle);
  } finally {
    harness.dispose();
  }
});

test('inherit copies structured entries while initial and unset reset them', () => {
  const harness = createKernelTestHarness([
    {
      selector: '.base',
      declarations: {
        animation: 'base 3s step-start 1s 4 reverse forwards paused',
        transition: 'width .25s steps(4, end) .5s',
      },
    },
    { selector: '.child', declarations: { animation: 'inherit', transition: 'inherit' } },
    { selector: '.init', declarations: { animation: 'initial', transition: 'initial' } },
    { selector: '.unset', declarations: { animation: 'unset', transition: 'unset' } },
  ]);
  try {
    const grandchild = el('span', { className: 'child' });
    const child = el('span', { className: 'child', children: [grandchild] });
    const base = el('div', { className: 'base', children: [child] });
    const init = el('div', { className: 'init' });
    const unset = el('div', { className: 'unset' });
    const plain = el('div');
    harness.resolveTree(doc([base, init, unset, plain]), { viewport: VP });

    const baseStyle = harness.getAnimationStyle(base);
    assert.equal(baseStyle.animations.name, 'base');
    assert.equal(baseStyle.animations.duration, 3);
    assert.equal(baseStyle.animations.delay, 1);
    assert.equal(baseStyle.animations.timingFunction, 'step-start');
    assert.equal(baseStyle.animations.iterationCount, 4);
    assert.equal(baseStyle.animations.direction, 'reverse');
    assert.equal(baseStyle.animations.fillMode, 'forwards');
    assert.equal(baseStyle.animations.playState, 'paused');
    assert.equal(baseStyle.transitions.property, 'width');
    near(baseStyle.transitions.duration, 0.25, 'base transition duration (s)');
    near(baseStyle.transitions.delay, 0.5, 'base transition delay (s)');
    assert.equal(baseStyle.transitions.timingFunction, 'steps(4, end)');

    assert.deepEqual(harness.getAnimationStyle(child), baseStyle, 'inherit copies the parent structured entries');
    assert.deepEqual(harness.getAnimationStyle(grandchild), baseStyle, 'inherit chains through nested descendants');
    assert.deepEqual(harness.getComputedBox(child).animationStyle, baseStyle);
    assert.equal(harness.getAnimationStyle(init), null, 'initial resets animation and transition');
    assert.equal(harness.getAnimationStyle(unset), null, 'unset resets animation and transition');
    assert.equal(harness.getComputedBox(init).animationStyle, null);
    assert.equal(harness.getComputedBox(unset).animationStyle, null);
    assert.equal(harness.getAnimationStyle(plain), null);
    assert.equal(harness.getComputedBox(plain).animationStyle, null);
    assert.equal(harness.getAnimationStyle(textNode('text')), null);
  } finally {
    harness.dispose();
  }
});

test('important animation and transition declarations outrank source order and inline style', () => {
  const harness = createKernelTestHarness([
    {
      selector: '.imp',
      declarations: { animation: 'imp 1s linear !important', transition: 'opacity .4s ease !important' },
    },
    { selector: '.norm', declarations: { animation: 'norm 2s ease', transition: 'all .9s' } },
  ]);
  try {
    const impNorm = el('div', { className: 'imp norm' });
    const normImp = el('div', { className: 'norm imp' });
    const inlineOver = el('div', { className: 'imp', style: { animation: 'inl 1s linear', transition: 'transform .2s' } });
    const inlineWin = el('div', { className: 'norm', style: { animation: 'inline 3s ease', transition: 'transform .5s' } });
    harness.resolveTree(doc([impNorm, normImp, inlineOver, inlineWin]), { viewport: VP });

    for (const node of [impNorm, normImp, inlineOver]) {
      const style = harness.getAnimationStyle(node);
      assert.equal(style.animations.name, 'imp');
      assert.equal(style.animations.duration, 1);
      assert.equal(style.animations.timingFunction, 'linear');
      assert.equal(style.transitions.property, 'opacity');
      near(style.transitions.duration, 0.4, 'important transition duration (s)');
      assert.equal(style.transitions.timingFunction, 'ease');
      assert.deepEqual(harness.getComputedBox(node).animationStyle, style);
    }

    const inlineStyle = harness.getAnimationStyle(inlineWin);
    assert.equal(inlineStyle.animations.name, 'inline', 'inline style outranks normal class declarations');
    assert.equal(inlineStyle.animations.duration, 3);
    assert.equal(inlineStyle.transitions.property, 'transform');
    near(inlineStyle.transitions.duration, 0.5, 'inline transition duration (s)');
  } finally {
    harness.dispose();
  }
});

test('pseudo-element animation entries stay isolated from the element computed box', () => {
  const harness = createKernelTestHarness([
    {
      selector: '.b::before',
      declarations: {
        content: '""',
        animation: 'fade 1.5s ease-out 0.25s 3 alternate both paused',
        transition: 'opacity .5s linear 0.1s',
      },
    },
  ]);
  try {
    const b = el('div', { className: 'b' });
    harness.resolveTree(doc([b]), { viewport: VP });

    assert.equal(harness.getAnimationStyle(b), null);
    assert.equal(harness.getComputedBox(b).animationStyle, null);
    const pseudo = harness.getAnimationStyle(b, '::before');
    assert.equal(pseudo.animations.name, 'fade');
    assert.equal(pseudo.animations.duration, 1.5);
    assert.equal(pseudo.animations.delay, 0.25);
    assert.equal(pseudo.animations.timingFunction, 'ease-out');
    assert.equal(pseudo.animations.iterationCount, 3);
    assert.equal(pseudo.animations.direction, 'alternate');
    assert.equal(pseudo.animations.fillMode, 'both');
    assert.equal(pseudo.animations.playState, 'paused');
    assert.equal(pseudo.transitions.property, 'opacity');
    near(pseudo.transitions.duration, 0.5, 'pseudo transition duration (s)');
    assert.equal(pseudo.transitions.timingFunction, 'linear');
    near(pseudo.transitions.delay, 0.1, 'pseudo transition delay (s)');
    assert.deepEqual(harness.getComputedBox(b, '::before').animationStyle, pseudo);
  } finally {
    harness.dispose();
  }
});

test('getStyleRecordV2 serves the snapshot-cached 128-word row and never mutates it on read', () => {
  const harness = createKernelTestHarness([
    {
      selector: '.a',
      declarations: { animation: 'float 2s ease-in-out infinite, pulse 1s linear', transition: 'transform .2s ease, opacity 1s' },
    },
    { selector: '.b', declarations: { animation: 'spin 1s linear' } },
    { selector: '.a::before', declarations: { content: '""', animation: 'fade 1s linear' } },
  ]);
  try {
    const a = el('div', { className: 'a' });
    const b = el('div', { className: 'b' });
    const resolved = harness.resolveTree(doc([a, b]), { viewport: VP });

    const row = harness.getStyleRecordV2(a);
    assert.ok(row instanceof Uint32Array);
    assert.equal(row.length, STYLE_RECORD_V2_STRIDE_WORDS);
    assert.equal(row.byteLength, STYLE_RECORD_V2_STRIDE_WORDS * 4);
    assert.equal(harness.getStyleRecordV2(a), row, 'repeated reads share the cached snapshot row');
    assert.equal(resolved.stylesV2.get(a), row, 'the cached row is the snapshot stylesV2 instance');
    const rowB = harness.getStyleRecordV2(b);
    assert.ok(rowB instanceof Uint32Array);
    assert.notEqual(rowB, row, 'distinct nodes own distinct rows');
    const pseudoRow = harness.getStyleRecordV2(a, '::before');
    assert.ok(pseudoRow instanceof Uint32Array);
    assert.equal(pseudoRow.length, STYLE_RECORD_V2_STRIDE_WORDS);
    assert.notEqual(pseudoRow, row, 'pseudo rows are distinct from the element row');
    assert.equal(harness.getStyleRecordV2(textNode('text')), null);
    assert.equal(harness.getStyleRecordV2(null), null);

    const wordsBefore = Array.from(row);
    harness.getComputedBox(a);
    harness.getAnimationStyle(a);
    harness.getAnimationStyle(a, '::before');
    harness.getStyleRecordV2SideTables();
    assert.deepEqual(Array.from(row), wordsBefore, 'structured getters never mutate the cached row');
    assert.equal(harness.getStyleRecordV2(a), row);

    a.style = { animation: 'spin 2s linear', transition: 'transform .5s' };
    harness.resolveDirty([{ node: a, mask: DIRTY.STYLE }], { viewport: VP });
    const nextRow = harness.getStyleRecordV2(a);
    assert.ok(nextRow instanceof Uint32Array);
    // 128 字未变行复用引用：animation 侧表变化时 128 字内容不变，复用同一行实例。
    assert.equal(nextRow, row, 'unchanged 128-word row reuses the same reference after dirty resolve');
    assert.equal(harness.getStyleRecordV2(a), nextRow, 'the replacement row is cached for the new snapshot');
    assert.deepEqual(Array.from(row), wordsBefore, 'the superseded row keeps its original words');
    const afterAnim = harness.getAnimationStyle(a);
    assert.equal(afterAnim.animations.name, 'spin');
    assert.equal(afterAnim.animations.duration, 2);
    assert.equal(afterAnim.transitions.property, 'transform');
    near(afterAnim.transitions.duration, 0.5, 'dirty transition duration (s)');
    assert.equal(harness.getAnimationStyle(a, '::before').animations.name, 'fade');

    const nextWords = Array.from(nextRow);
    harness.resolveTree(doc([a, b]), { viewport: VP });
    const freshRow = harness.getStyleRecordV2(a);
    assert.ok(freshRow instanceof Uint32Array);
    // 128 字未变行复用引用：再次 resolveTree 的 128 字相同，行实例保持一致。
    assert.equal(freshRow, nextRow, 'a resolveTree pass with unchanged 128 words reuses the row instance');
    assert.deepEqual(Array.from(nextRow), nextWords, 'the superseded snapshot row is not rewritten in place');
  } finally {
    harness.dispose();
  }
});
