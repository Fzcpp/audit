// M794: direct layoutTree({ viewport }) style-record path (M785 F2).
// defaultGetStyleRecord previously only read node.styleRecord, so a direct
// layoutTree({ viewport }) call collapsed fixture nodes that carry their
// record on `.record` (helpers el()/text()) or via a runtime `styleOf`
// lookup: the empty inline .title-slash (M740) went to 0x0 and blockified
// to full-width, and `options.styleOf` (the runtime injection name,
// air-runtime/runtime.mjs:2024-2025) was silently ignored.
import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, charMeasurer, makeStyle, layoutTree, createRawLayout } from './helpers.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import {
  UNIT,
  STYLE_U32,
  writeStyleF32,
  writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';

function rect(box) {
  return box ? [box.x, box.y, box.w, box.h] : null;
}

function makeSlashTree() {
  const a = el({ display: 'inline' }, [text('AA')]);
  const slash = el({ display: 'inline', width: 50, height: 10 });
  const b = el({ display: 'inline' }, [text('BB')]);
  const root = el({ width: 800, fontSize: 40 }, [a, slash, b]);
  return { root, a, slash, b };
}

const VP = { width: 800, height: 600 };

test('M794: direct layoutTree({viewport}) reads node.styleRecord when present (boot-stamped shape)', () => {
  const { root, slash } = makeSlashTree();
  // Re-stamp fixture records onto styleRecord (boot/doc-sync shape) and drop .record.
  const walk = (n) => {
    if (n && n.record) { n.styleRecord = n.record; delete n.record; }
    for (const c of n.children || []) walk(c);
  };
  walk(root);
  const res = layoutTree(root, { viewport: VP, measureTextRun: charMeasurer(10, 20) });
  assert.deepEqual(rect(res.nodes.get(slash)), [20, 0, 50, 10]);
});

test('M794: engine-level getStyleRecord/styleOf defaults via createJsLayout and createLayoutEngine', () => {
  const { root, slash } = makeSlashTree();
  const engine = createRawLayout({ getStyleRecord: (n) => n.record || null });
  const r1 = engine.layoutTree(root, { viewport: VP, measureTextRun: charMeasurer(10, 20) });
  assert.deepEqual(rect(r1.nodes.get(slash)), [20, 0, 50, 10]);

  const engine2 = createLayoutEngine({ styleOf: (n) => n.record || null });
  const r2 = engine2.layoutTree(root, { viewport: VP, measureTextRun: charMeasurer(10, 20) });
  assert.deepEqual(rect(r2.nodes.get(slash)), [20, 0, 50, 10]);

  // Per-call getter overrides the engine default.
  const zero = makeStyle({ display: 'inline', width: 9, height: 9 });
  const r3 = engine.layoutTree(root, {
    viewport: VP,
    measureTextRun: charMeasurer(10, 20),
    getStyleRecord: (n) => (n === slash ? zero : n.record || null),
  });
  assert.deepEqual(rect(r3.nodes.get(slash)), [20, 0, 9, 9]);
});

test('M794: default path ignores non-StyleRecord candidates (string style, declaration-like) and falls back to defaults', () => {
  const child = { tag: 'DIV', style: 'width: 999px', children: [] };
  const decl = { cssText: 'width: 888px', getPropertyValue: () => '888px' };
  const child2 = { tag: 'DIV', style: decl, record: 'not-a-record', children: [] };
  const root = { tag: 'DIV', children: [child, child2] };
  const res = layoutTree(root, { viewport: { width: 320, height: 240 } });
  assert.equal(res.nodes.get(root).w, 320);
  assert.equal(res.nodes.get(child).w, 320);
  assert.equal(res.nodes.get(child2).w, 320);
});

test('M794: direct call with relative .title-slash sizes its absolute ::after containing block', () => {
  const slash = el({ display: 'inline', position: 'relative', width: 50, height: 10 });
  const root = el({ width: 800, fontSize: 40 }, [
    el({ display: 'inline' }, [text('AA')]),
    slash,
    el({ display: 'inline' }, [text('BB')]),
  ]);
  const pseudoStyle = makeStyle({ position: 'absolute', left: 3, top: 2, right: 3, bottom: 2 });
  const res = layoutTree(root, {
    viewport: VP,
    measureTextRun: charMeasurer(10, 20),
    getPseudoStyle: (n, p) => (n === slash && p === '::after' ? pseudoStyle : null),
    getPseudoContent: () => '',
  });
  assert.deepEqual(rect(res.nodes.get(slash)), [20, 0, 50, 10]);
  assert.deepEqual(rect(res.pseudos.get(slash)?.get('::after')), [23, 2, 44, 6]);
});
