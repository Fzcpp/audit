// M732: sheep-sheep menu logo uses background-clip:text + -webkit-text-fill-color.
// The kernel exposes them on the computed box (backgroundClip / textFillColor);
// text-fill-color inherits, background-clip does not. Invalid values fall
// through the cascade.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { normalizeStyle } from '../../src/air-runtime/render-plan-style.mjs';
import { doc, el, textNode } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function resolve(rules, nodes) {
  const harness = createKernelTestHarness(rules);
  const root = doc(nodes);
  const res = harness.resolveTree(root, { viewport: VP });
  return { harness, res, root };
}

function assertColor(actual, expected, eps = 1e-6) {
  assert.ok(Array.isArray(actual) && actual.length === 4, `expected rgba array, got ${JSON.stringify(actual)}`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= eps,
      `channel ${i}: ${actual[i]} != ${expected[i]}`,
    );
  }
}

test('M732 sheep logo: background-clip:text + transparent fill resolve into the computed box', () => {
  const logo = el('h1', { className: 'logo', children: [textNode('羊了个羊')] });
  const { harness } = resolve([{
    selector: '.logo',
    declarations: {
      color: 'transparent',
      background: 'linear-gradient(180deg,#fff,#d9eccf 55%,#a6e15c)',
      '-webkit-background-clip': 'text',
      'background-clip': 'text',
      '-webkit-text-fill-color': 'transparent',
      filter: 'drop-shadow(0 6px 0 rgba(0,0,0,.25))',
    },
  }], [logo]);
  try {
    const box = harness.getComputedBox(logo);
    assert.equal(box.backgroundClip, 'text');
    assertColor(box.textFillColor, [0, 0, 0, 0]);
    assert.equal(box.filter.length, 1);
    assert.equal(box.filter[0].type, 'drop-shadow');
    // unprefixed background-clip also normalizes (vendor prefix stripped upstream)
    const words = harness.getStyleRecordV2(logo);
    const style = normalizeStyle(null, null, box, { words, tables: harness.getStyleRecordV2SideTables() });
    assert.equal(style.color[3], 0);
    // gradient layers still exposed as metadata for the clip-text paint gate
    assert.equal(harness.getBackgroundLayers(logo)[0].type, 'gradient');
  } finally {
    harness.dispose();
  }
});

test('M732 text-fill-color inherits but background-clip does not', () => {
  const child = el('span', { className: 'inner' });
  const parent = el('div', { className: 'logo', children: [child] });
  const { harness } = resolve([{
    selector: '.logo',
    declarations: { 'background-clip': 'text', '-webkit-text-fill-color': '#a6e15c' },
  }], [parent]);
  try {
    const childBox = harness.getComputedBox(child);
    assert.equal(childBox.backgroundClip ?? null, null, 'background-clip is not inherited');
    assertColor(childBox.textFillColor, [166 / 255, 225 / 255, 92 / 255, 1]);
  } finally {
    harness.dispose();
  }
});

test('M732 invalid background-clip / fill values fall through to lower declarations', () => {
  const node = el('p', { className: 'x' });
  const { harness } = resolve([
    { selector: '.x', declarations: { 'background-clip': 'text', '-webkit-text-fill-color': '#112233' } },
    { selector: '.x', declarations: { 'background-clip': 'bogus', '-webkit-text-fill-color': 'bogus' } },
  ], [node]);
  try {
    const box = harness.getComputedBox(node);
    assert.equal(box.backgroundClip, 'text');
    assertColor(box.textFillColor, [0x11 / 255, 0x22 / 255, 0x33 / 255, 1]);
  } finally {
    harness.dispose();
  }
});

test('M732 explicit initial/unset resets clip and fill; unset fill inherits', () => {
  const child = el('span', { className: 'c' });
  const parent = el('div', { className: 'p', children: [child] });
  const { harness } = resolve([
    { selector: '.p', declarations: { 'background-clip': 'text', '-webkit-text-fill-color': '#ff0000' } },
  ], [parent]);
  try {
    // child with no declaration inherits the fill only
    assertColor(harness.getComputedBox(child).textFillColor, [1, 0, 0, 1]);
    const node2 = el('p', { className: 'y' });
    const r2 = createKernelTestHarness([
      { selector: '.y', declarations: { 'background-clip': 'text', '-webkit-text-fill-color': '#00ff00' } },
      { selector: '.y', declarations: { 'background-clip': 'initial', '-webkit-text-fill-color': 'initial' } },
    ]);
    try {
      r2.resolveTree(doc([node2]), { viewport: VP });
      const box2 = r2.getComputedBox(node2);
      assert.equal(box2.backgroundClip ?? null, null);
      assert.equal(box2.textFillColor, null);
    } finally {
      r2.dispose();
    }
  } finally {
    harness.dispose();
  }
});

test('M732 nodes without clip/fill declarations keep null extras fields', () => {
  const plain = el('div', { className: 'plain' });
  const { harness } = resolve([{
    selector: '.plain',
    declarations: { filter: 'blur(2px)' },
  }], [plain]);
  try {
    const box = harness.getComputedBox(plain);
    assert.equal(box.backgroundClip ?? null, null);
    assert.equal(box.textFillColor, null);
    assert.deepEqual(box.filter, [{ type: 'blur', value: 2 }]);
  } finally {
    harness.dispose();
  }
});

test('M732 clip:text without fill + element child does not crash (exact sheep logo DOM)', () => {
  const tag = el('span', { className: 'logo-tag', children: [textNode('3D')] });
  const logo = el('h1', {
    className: 'logo',
    children: [textNode('羊了个羊'), tag],
  });
  // Mirrors games/sheep-sheep styles.css:98-105: .logo has clip:text + color:transparent
  // and NO -webkit-text-fill-color; only .logo-tag declares its own fill.
  const { harness } = resolve([
    {
      selector: '.logo',
      declarations: {
        color: 'transparent',
        background: 'linear-gradient(180deg,#fff,#d9eccf 55%,#a6e15c)',
        '-webkit-background-clip': 'text',
        'background-clip': 'text',
      },
    },
    {
      selector: '.logo-tag',
      declarations: { color: '#10200f', '-webkit-text-fill-color': '#10200f' },
    },
  ], [logo]);
  try {
    const logoBox = harness.getComputedBox(logo);
    assert.equal(logoBox.backgroundClip, 'text');
    assert.equal(logoBox.textFillColor, null);
    const tagBox = harness.getComputedBox(tag);
    assert.equal(tagBox.backgroundClip ?? null, null, 'clip does not leak to the child');
    assertColor(tagBox.textFillColor, [0x10 / 255, 0x20 / 255, 0x0f / 255, 1], 1e-6);
  } finally {
    harness.dispose();
  }
});

test('M732 clip:text-only parent with a bare element child resolves without throwing', () => {
  const child = el('span', {});
  const parent = el('div', { className: 'logo', children: [child] });
  const { harness } = resolve([{
    selector: '.logo',
    declarations: { 'background-clip': 'text', color: 'transparent' },
  }], [parent]);
  try {
    const parentBox = harness.getComputedBox(parent);
    assert.equal(parentBox.backgroundClip, 'text');
    assert.equal(parentBox.textFillColor, null);
    const childBox = harness.getComputedBox(child);
    assert.ok(childBox === null || (childBox.backgroundClip === undefined && childBox.textFillColor === null));
  } finally {
    harness.dispose();
  }
});

test('M732 unset / inherit keywords for text-fill-color follow inheritance', () => {
  const parent = el('div', {
    className: 'p',
    children: [
      el('span', { className: 'u' }),
      el('span', { className: 'i' }),
      el('span', { className: 'c' }),
    ],
  });
  const { harness } = resolve([
    { selector: '.p', declarations: { 'text-fill-color': '#112233' } },
    { selector: '.u', declarations: { 'text-fill-color': 'unset' } },
    { selector: '.i', declarations: { 'text-fill-color': 'inherit' } },
    { selector: '.c', declarations: { color: '#445566', 'text-fill-color': 'currentcolor' } },
  ], [parent]);
  try {
    const [u, i, c] = parent.childNodes;
    assertColor(harness.getComputedBox(u).textFillColor, [0x11 / 255, 0x22 / 255, 0x33 / 255, 1], 1e-6);
    assertColor(harness.getComputedBox(i).textFillColor, [0x11 / 255, 0x22 / 255, 0x33 / 255, 1], 1e-6);
    assertColor(harness.getComputedBox(c).textFillColor, [0x44 / 255, 0x55 / 255, 0x66 / 255, 1], 1e-6);
  } finally {
    harness.dispose();
  }
});
