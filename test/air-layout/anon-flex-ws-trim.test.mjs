// M530: anonymous flex text rows trim collapsible leading/trailing whitespace
// and collapse internal whitespace runs before measurement, so a bare " / "
// separator between two kbd-like flex items measures as "/" like Chrome
// instead of carrying ~2 extra space advances. Rows whose text becomes empty
// after the trim are still dropped from the tree.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRawLayout, makeStyle } from './helpers.mjs';

const getStyleRecord = (node) => (node && node.record ? node.record : null);

function el(styleSpec, children = []) {
  const record = makeStyle(styleSpec || {});
  return {
    tag: 'DIV',
    nodeType: 1,
    children,
    childNodes: children,
    record,
    styleRecordV2: record,
  };
}

function text(value, styleSpec = {}) {
  const record = makeStyle(styleSpec);
  return { type: 'text', text: value, textContent: value, record, styleRecordV2: record };
}

const engine = createRawLayout();

function run(root) {
  const inputs = [];
  const measureTextRun = (input) => {
    const s = input && typeof input === 'object' ? String(input.text ?? '') : String(input);
    inputs.push(s);
    return { width: s.length * 10, height: 20 };
  };
  const res = engine.layoutTree(root, {
    getStyleRecord,
    viewport: { width: 800, height: 600 },
    measureTextRun,
  });
  return { res, inputs };
}

test('flex row: bare " / " text item measures like "/" (edge whitespace trimmed)', () => {
  const k1 = el({ width: 20, height: 16 });
  const spaced = text(' / ');
  const k2 = el({ width: 20, height: 16 });
  const spacedRoot = el({ display: 'flex', width: 470, gapX: 4 }, [k1, spaced, k2]);
  const spacedRun = run(spacedRoot);

  const c1 = el({ width: 20, height: 16 });
  const bare = text('/');
  const c2 = el({ width: 20, height: 16 });
  const bareRoot = el({ display: 'flex', width: 470, gapX: 4 }, [c1, bare, c2]);
  const bareRun = run(bareRoot);

  const spacedBox = spacedRun.res.nodes.get(spaced);
  const bareBox = bareRun.res.nodes.get(bare);
  assert.ok(spacedBox, 'spaced anonymous flex item box present');
  assert.ok(bareBox, 'bare anonymous flex item box present');

  assert.equal(spacedRun.inputs[0], '/', 'measure hook sees the trimmed text');
  assert.equal(bareRun.inputs[0], '/', 'bare control measures "/"');
  assert.ok(
    Math.abs(spacedBox.w - bareBox.w) < 1,
    `" / " flex item width ${spacedBox.w} must match "/" width ${bareBox.w}`,
  );
  assert.equal(spacedBox.w, 10);
  assert.equal(bareBox.w, 10);
  assert.equal(spacedBox.x, bareBox.x, 'spaced item lands at the same x as the bare control');
  assert.equal(
    spacedRun.res.nodes.get(k2).x,
    bareRun.res.nodes.get(c2).x,
    'following sibling x matches the bare control (no extra space advance)',
  );
  assert.equal(spacedRun.res.nodes.get(k1).x, 0);
  assert.equal(spacedBox.h, 20);
});

test('inline-flex container: bare " / " text item also trims edge whitespace', () => {
  const spaced = text(' / ');
  const spacedRun = run(el({ display: 'inline-flex', width: 470 }, [spaced]));
  const bare = text('/');
  const bareRun = run(el({ display: 'inline-flex', width: 470 }, [bare]));

  const spacedBox = spacedRun.res.nodes.get(spaced);
  const bareBox = bareRun.res.nodes.get(bare);
  assert.ok(spacedBox && bareBox, 'inline-flex anonymous text boxes present');
  assert.equal(spacedRun.inputs[0], '/');
  assert.ok(
    Math.abs(spacedBox.w - bareBox.w) < 1,
    `inline-flex " / " width ${spacedBox.w} must match "/" width ${bareBox.w}`,
  );
  assert.equal(spacedBox.w, 10);
});

test('flex container: internal whitespace runs collapse to a single space', () => {
  const spaced = text('a   b');
  const spacedRun = run(el({ display: 'flex', width: 470 }, [spaced]));
  const spacedBox = spacedRun.res.nodes.get(spaced);
  assert.ok(spacedBox, 'flex anonymous text box present');
  assert.equal(spacedRun.inputs[0], 'a b', 'internal run collapsed before measuring');
  assert.equal(spacedBox.w, 30, 'item width is the collapsed "a b" advance');

  const tabs = text('\n\t / \t');
  const tabsRun = run(el({ display: 'flex', width: 470 }, [tabs]));
  const tabsBox = tabsRun.res.nodes.get(tabs);
  assert.ok(tabsBox, 'flex anonymous text box present for tab/newline edge run');
  assert.equal(tabsRun.inputs[0], '/');
  assert.equal(tabsBox.w, 10);
});

test('block container: anonymous text keeps its own edge whitespace behavior', () => {
  const spaced = text(' / ');
  const blockRun = run(el({ display: 'block', width: 470 }, [spaced]));
  const blockBox = blockRun.res.nodes.get(spaced);
  assert.ok(blockBox, 'block anonymous text box present');
  assert.equal(
    blockRun.inputs[0],
    ' / ',
    'block anonymous row still measures the untrimmed text',
  );
  assert.equal(blockBox.w, 10, 'block line box width stays at the collapsed line advance');
});

test('flex container: whitespace-only text row is still dropped, not kept as an empty item', () => {
  const kbd = el({ width: 20, height: 16 });
  const ws = text('   ');
  const root = el({ display: 'flex', width: 470, gapX: 4 }, [kbd, ws]);
  const { res } = run(root);
  assert.equal(res.nodes.has(ws), false, 'whitespace-only text row produces no box');
  assert.equal(res.nodes.get(kbd).x, 0, 'kbd item stays at the flex start');
  assert.equal(res.nodes.get(kbd).w, 20);
  assert.equal(res.nodes.get(root).h, 16, 'dropped row contributes no height');

  const lone = text('   ');
  const loneRoot = el({ display: 'flex', width: 470 }, [lone]);
  const loneRun = run(loneRoot);
  assert.equal(loneRun.res.nodes.has(lone), false, 'lone whitespace-only text row is dropped');
  assert.equal(loneRun.res.nodes.get(loneRoot).h, 0, 'empty flex row has zero height');
  assert.equal(loneRun.inputs.length, 0, 'dropped row is never measured');
});

test('flex container: preserving white-space modes keep edge whitespace untouched', () => {
  const pre = text(' / ', { whiteSpace: 'pre' });
  const preRun = run(el({ display: 'flex', width: 470 }, [pre]));
  const preBox = preRun.res.nodes.get(pre);
  assert.ok(preBox, 'pre text box present');
  assert.equal(preRun.inputs[0], ' / ', 'white-space: pre keeps the untrimmed text');
  assert.equal(preBox.w, 30, 'pre item keeps the space advances');

  const preWrap = text('a   b', { whiteSpace: 'pre-wrap' });
  const preWrapRun = run(el({ display: 'flex', width: 470 }, [preWrap]));
  const preWrapBox = preWrapRun.res.nodes.get(preWrap);
  assert.ok(preWrapBox, 'pre-wrap text box present');
  assert.equal(preWrapRun.inputs[0], 'a   b', 'white-space: pre-wrap keeps internal runs');
  assert.equal(preWrapBox.w, 50);

  const breakSpaces = text(' / ', { whiteSpace: 'break-spaces' });
  const breakRun = run(el({ display: 'flex', width: 470 }, [breakSpaces]));
  assert.ok(breakRun.res.nodes.get(breakSpaces), 'break-spaces text box present');
  assert.equal(breakRun.inputs[0], ' / ', 'white-space: break-spaces keeps the untrimmed text');
});
