import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { el, text, layout, layoutTree, charMeasurer, createRawLayout } from './helpers.mjs';
import {
  createLayoutEngine,
  createWasmLayoutAdapter,
  LAYOUT_ENGINE_NAME,
} from '../../src/air-layout/engine.mjs';
import * as indexExports from '../../src/air-layout/index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(HERE, '../../src/air-layout');

function snapshotNodes(result) {
  const out = [];
  for (const [node, box] of result.nodes) {
    out.push([node.tag || node.text, box]);
  }
  return out;
}

test('createLayoutEngine without wasmBytes runs the wasm engine and reports capability', () => {
  const engine = createLayoutEngine();
  assert.equal(engine.source, 'wasm');
  assert.equal(engine.name, LAYOUT_ENGINE_NAME);
  const caps = engine.getCapabilities();
  assert.equal(caps.source, 'wasm');
  assert.equal(caps.wasm.available, true);
  const a = el({ width: 50, height: 20 });
  const root = el({ width: 100 }, [a]);
  const res = engine.layoutTree(root, {
    getStyleRecord: (n) => n.record,
    viewport: { width: 100, height: 100 },
  });
  assert.equal(res.source, 'wasm');
  assert.equal(res.nodes.get(a).w, 50);
  assert.equal(engine.getStats().layoutPasses, 1);
});

test('getStats tracks nodeCount/measuredTextNodes per last pass and layoutPasses cumulatively', () => {
  const engine = createRawLayout();
  const t1 = text('ab');
  const t2 = text('cde');
  const root = el({ width: 200 }, [t1, t2, el({ height: 10 })]);
  const opts = {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 200, height: 200 },
    measureTextRun: charMeasurer(10, 20),
  };
  const r1 = engine.layoutTree(root, opts);
  assert.equal(r1.stats.layoutPasses, 1);
  assert.equal(r1.stats.nodeCount, 4);
  assert.equal(r1.stats.measuredTextNodes, 2);
  const r2 = engine.layoutTree(el({ width: 10, height: 10 }, [el({ height: 5 })]), opts);
  assert.equal(r2.stats.layoutPasses, 2);
  assert.equal(r2.stats.nodeCount, 2);
  assert.equal(r2.stats.measuredTextNodes, 0);
  assert.deepEqual(engine.getStats(), { nodeCount: 2, measuredTextNodes: 0, layoutPasses: 2 });
  engine.resetStats();
  assert.deepEqual(engine.getStats(), { nodeCount: 0, measuredTextNodes: 0, layoutPasses: 0 });
});

test('repeated layout calls are deterministic (deep equal boxes, no cross-pass mutation)', () => {
  const measureTextRun = ({ text: value }) => ({
    width: value.length * 9,
    height: 18,
    lines: [{ x: 0, y: 0, w: value.length * 4, h: 9 }, { x: 0, y: 9, w: value.length * 5, h: 9 }],
  });
  const t = text('layout');
  const abs = el({ position: 'absolute', right: 5, bottom: 6, width: 20, height: 10 });
  const flex = el({ display: 'flex', width: 150, gapX: 4, flexWrap: 'wrap' }, [
    el({ width: 60, height: 10, flexGrow: 1 }),
    el({ width: 60, height: 14 }),
  ]);
  const scroll = el({ overflow: 'scroll', width: 80, height: 30 }, [el({ height: 90 })]);
  const root = el({ position: 'relative', width: 200, overflow: 'hidden' }, [t, abs, flex, scroll]);
  const engine = createRawLayout();
  const opts = { getStyleRecord: (n) => n.record || null, viewport: { width: 300, height: 300 }, measureTextRun };
  const a = snapshotNodes(engine.layoutTree(root, opts));
  const b = snapshotNodes(engine.layoutTree(root, opts));
  assert.deepEqual(a, b);
  const c = snapshotNodes(layout(root, { viewport: { width: 300, height: 300 }, measureTextRun }));
  assert.deepEqual(a, c);
});

test('missing record falls back to contract defaults (block, auto width, content-box)', () => {
  const child = { tag: 'DIV', children: [] };
  const root = { tag: 'DIV', children: [child] };
  const res = layoutTree(root, { viewport: { width: 320, height: 240 } });
  assert.equal(res.nodes.get(root).w, 320);
  assert.equal(res.nodes.get(child).w, 320);
  assert.equal(res.nodes.get(child).h, 0);
  assert.equal(res.nodes.get(root).h, 0);
});

test('invalid viewport or root throws TypeError', () => {
  const root = el({ width: 10 });
  assert.throws(() => layoutTree(root, {}), /viewport/);
  assert.throws(() => layoutTree(root, {}), TypeError);
  assert.throws(() => layoutTree(null, { viewport: { width: 10, height: 10 } }), TypeError);
  assert.throws(() => layoutTree(root, { viewport: { width: -1, height: 10 } }), TypeError);
});

test('root with display:none produces empty nodes map', () => {
  const root = el({ display: 'none' }, [el({ height: 10 })]);
  const res = layout(root);
  assert.equal(res.nodes.size, 0);
  assert.equal(res.stats.nodeCount, 0);
});

test('text node as root gets a box at origin', () => {
  const t = text('hi');
  const res = layout(t, { measureTextRun: charMeasurer(10, 20) });
  const box = res.nodes.get(t);
  assert.deepEqual([box.x, box.y, box.w, box.h], [0, 0, 20, 20]);
  assert.deepEqual(box.lines, [{ x: 0, y: 0, w: 20, h: 20 }]);
});

test('index.mjs re-exports engine API surface and drops legacy JS layout exports', () => {
  for (const name of [
    'createLayoutEngine',
    'createWasmLayoutAdapter',
    'LAYOUT_ENGINE_NAME',
    'LAYOUT_ENGINE_SOURCE',
  ]) {
    assert.notEqual(indexExports[name], undefined, `missing export ${name}`);
  }
  for (const legacy of [
    'layoutTree', 'getStats', 'resetStats', 'createJsLayout', 'LAYOUT_SPEC', 'LAYOUT_EPS',
    'lookupPseudoBox', 'layoutPseudos',
    'probeWasmLayoutSupport', 'WASM_MIGRATION_GAPS', 'LK2_ABI_EXPORTS', 'FUTURE_AIR_LAYOUT_ABI_EXPORTS',
  ]) {
    assert.equal(indexExports[legacy], undefined, `legacy export ${legacy} must be gone`);
  }
});
