import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { el, text, layout, charMeasurer } from './helpers.mjs';
import { layoutTree, getStats, resetStats, createJsLayout, LAYOUT_SPEC } from '../../src/air-layout/js-layout.mjs';
import {
  createLayoutEngine,
  createWasmLayoutAdapter,
  probeWasmLayoutSupport,
  WASM_MIGRATION_GAPS,
  LK2_ABI_EXPORTS,
  FUTURE_AIR_LAYOUT_ABI_EXPORTS,
  LAYOUT_ENGINE_NAME,
} from '../../src/air-layout/engine.mjs';
import * as indexExports from '../../src/air-layout/index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(HERE, '../../src/air-layout');

function makeMockWebAssemblyModule(exportsSpec) {
  class MockModule {
    constructor(bytes) {
      if (!(bytes instanceof Uint8Array)) throw new Error('expected Uint8Array wasm bytes');
      this.bytes = bytes;
    }
  }
  class MockInstance {
    constructor(mod) {
      this.exports = {};
      for (const name of exportsSpec) this.exports[name] = function mockFn() {};
    }
  }
  return { Module: MockModule, Instance: MockInstance };
}

function snapshotNodes(result) {
  const out = [];
  for (const [node, box] of result.nodes) {
    out.push([node.tag || node.text, box]);
  }
  return out;
}

test('createLayoutEngine without wasmBytes runs JS engine and reports capability', () => {
  const engine = createLayoutEngine();
  assert.equal(engine.source, 'js');
  assert.equal(engine.name, LAYOUT_ENGINE_NAME);
  const caps = engine.getCapabilities();
  assert.equal(caps.source, 'js');
  assert.equal(caps.wasm.provided, false);
  assert.equal(caps.wasm.reason, 'NO_WASM_BYTES');
  assert.equal(caps.wasm.usableForAirStyleTree, false);
  assert.ok(caps.gaps.length >= 5);
  const a = el({ width: 50, height: 20 });
  const root = el({ width: 100 }, [a]);
  const res = engine.layoutTree(root, {
    getStyleRecord: (n) => n.record,
    viewport: { width: 100, height: 100 },
  });
  assert.equal(res.source, 'js');
  assert.equal(res.nodes.get(a).w, 50);
  assert.equal(engine.getStats().layoutPasses, 1);
});

test('probeWasmLayoutSupport with invalid bytes never throws and reports INVALID_WASM', () => {
  const probe = probeWasmLayoutSupport(new Uint8Array([1, 2, 3, 4]));
  assert.equal(probe.provided, true);
  assert.equal(probe.validWasm, false);
  assert.equal(probe.available, false);
  assert.equal(probe.usableForAirStyleTree, false);
  assert.equal(probe.reason, 'INVALID_WASM');
  const engine = createLayoutEngine({ wasmBytes: new Uint8Array([9, 9, 9]) });
  assert.equal(engine.getCapabilities().wasm.reason, 'INVALID_WASM');
  const root = el({ width: 30, height: 10 });
  const res = engine.layoutTree(root, { getStyleRecord: (n) => n.record, viewport: { width: 30, height: 10 } });
  assert.equal(res.source, 'js');
  assert.equal(res.nodes.get(root).w, 30);
});

test('probe detects LK2 ABI but declares it incompatible with air StyleRecord tree', () => {
  const WA = makeMockWebAssemblyModule(LK2_ABI_EXPORTS);
  const probe = probeWasmLayoutSupport(new Uint8Array([0, 97, 115, 109]), { WebAssemblyModule: WA });
  assert.equal(probe.validWasm, true);
  assert.equal(probe.instantiated, true);
  assert.equal(probe.lk2Abi, true);
  assert.equal(probe.airLayoutAbi, false);
  assert.equal(probe.usableForAirStyleTree, false);
  assert.equal(probe.reason, 'LK2_ABI_INCOMPATIBLE_WITH_AIR_STYLE_RECORD');
  assert.equal(probe.missingLk2Exports.length, 0);
  assert.ok(probe.exports.includes('audit_step'));
  assert.ok(probe.missingAirLayoutExports.length === FUTURE_AIR_LAYOUT_ABI_EXPORTS.length);
});

test('probe reports UNKNOWN_WASM_ABI for partial export set', () => {
  const WA = makeMockWebAssemblyModule(['audit_step', 'other']);
  const probe = probeWasmLayoutSupport(new Uint8Array([0, 97, 115, 109]), { WebAssemblyModule: WA });
  assert.equal(probe.lk2Abi, false);
  assert.equal(probe.reason, 'UNKNOWN_WASM_ABI');
  assert.ok(probe.missingLk2Exports.includes('audit_session_new'));
  assert.equal(probe.usableForAirStyleTree, false);
});

test('probe detects future AIR layout ABI but does not bridge it in this stage', () => {
  const WA = makeMockWebAssemblyModule(FUTURE_AIR_LAYOUT_ABI_EXPORTS);
  const probe = probeWasmLayoutSupport(new Uint8Array([0, 97, 115, 109]), { WebAssemblyModule: WA });
  assert.equal(probe.airLayoutAbi, true);
  assert.equal(probe.lk2Abi, false);
  assert.equal(probe.usableForAirStyleTree, false);
  assert.equal(probe.reason, 'AIR_LAYOUT_ABI_DETECTED_NOT_BRIDGED');
  const adapter = createWasmLayoutAdapter({ wasmBytes: new Uint8Array([0, 97, 115, 109]), WebAssemblyModule: WA });
  assert.equal(adapter.source, 'js');
  assert.equal(adapter.getCapabilities().wasm.airLayoutAbi, true);
});

test('probe with real WebAssembly module validates a minimal wasm binary', () => {
  // (module (func (export "f") (result i32) i32.const 0))
  const wasm = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f,
    0x03, 0x02, 0x01, 0x00,
    0x07, 0x05, 0x01, 0x01, 0x66, 0x00, 0x00,
    0x0a, 0x06, 0x01, 0x04, 0x00, 0x41, 0x00, 0x0b,
  ]);
  const probe = probeWasmLayoutSupport(wasm);
  assert.equal(probe.validWasm, true);
  assert.equal(probe.instantiated, true);
  assert.deepEqual(probe.exports, ['f']);
  assert.equal(probe.lk2Abi, false);
  assert.equal(probe.reason, 'UNKNOWN_WASM_ABI');
  assert.equal(probe.usableForAirStyleTree, false);
});

test('getStats tracks nodeCount/measuredTextNodes per last pass and layoutPasses cumulatively', () => {
  const engine = createJsLayout();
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

test('module-level layoutTree and getStats share the default engine', () => {
  resetStats();
  const root = el({ width: 50, height: 20 });
  layoutTree(root, { getStyleRecord: (n) => n.record, viewport: { width: 100, height: 100 } });
  const s = getStats();
  assert.equal(s.layoutPasses, 1);
  assert.equal(s.nodeCount, 1);
  layout(root);
  assert.equal(getStats().layoutPasses, 2);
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
  const engine = createJsLayout();
  const opts = { getStyleRecord: (n) => n.record || null, viewport: { width: 300, height: 300 }, measureTextRun };
  const a = snapshotNodes(engine.layoutTree(root, opts));
  const b = snapshotNodes(engine.layoutTree(root, opts));
  assert.deepEqual(a, b);
  const c = snapshotNodes(layout(root, { viewport: { width: 300, height: 300 }, measureTextRun }));
  assert.deepEqual(a, c);
});

test('engine options.measureTextRun is used unless per-call override provided', () => {
  const t = text('abc');
  const root = el({ width: 100 }, [t]);
  const engine = createJsLayout({ measureTextRun: () => ({ width: 10, height: 12 }) });
  const r1 = engine.layoutTree(root, { getStyleRecord: (n) => n.record, viewport: { width: 100, height: 100 } });
  assert.equal(r1.nodes.get(t).w, 10);
  assert.equal(r1.nodes.get(t).h, 12);
  const r2 = engine.layoutTree(root, {
    getStyleRecord: (n) => n.record,
    viewport: { width: 100, height: 100 },
    measureTextRun: () => ({ width: 77, height: 5 }),
  });
  assert.equal(r2.nodes.get(t).w, 77);
  assert.equal(r2.nodes.get(t).h, 5);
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

test('WASM_MIGRATION_GAPS and LAYOUT_SPEC are exported and mention required ABI gaps', () => {
  assert.ok(Object.isFrozen(WASM_MIGRATION_GAPS));
  assert.ok(WASM_MIGRATION_GAPS.length >= 6);
  const joined = WASM_MIGRATION_GAPS.join('\n');
  assert.match(joined, /StyleRecord/);
  assert.match(joined, /measureTextRun/);
  assert.match(joined, /clipRect/);
  assert.match(joined, /flex-basis/);
  assert.equal(LAYOUT_SPEC.marginCollapse, 'adjacent-siblings-and-empty-block-chains');
  assert.match(LAYOUT_SPEC.marginCollapseScope, /parent-child and root margin collapse not implemented/);
  assert.equal(LAYOUT_SPEC.layoutBox, 'border-box');
  assert.equal(LAYOUT_SPEC.source, 'js');
});

test('index.mjs re-exports public API surface', () => {
  for (const name of [
    'layoutTree', 'getStats', 'resetStats', 'createJsLayout', 'LAYOUT_SPEC', 'LAYOUT_EPS',
    'createLayoutEngine', 'createWasmLayoutAdapter', 'probeWasmLayoutSupport',
    'WASM_MIGRATION_GAPS', 'LK2_ABI_EXPORTS', 'FUTURE_AIR_LAYOUT_ABI_EXPORTS', 'LAYOUT_ENGINE_NAME',
  ]) {
    assert.notEqual(indexExports[name], undefined, `missing export ${name}`);
  }
});

test('runtime source hygiene: no framework imports, no dynamic code, no host DOM globals, no drive literals', () => {
  const files = fs.readdirSync(SRC_DIR).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length >= 3);
  const dynamicCall = new RegExp('\\b' + 'ev' + 'al\\s*\\(|\\bnew\\s+Function\\s*\\(');
  const domNames = /\b(document|window|HTMLElement|getComputedStyle|elementFromPoint|MutationObserver|customElements)\b/;
  const driveLiteral = /[A-Za-z]:[\\/]/;
  for (const file of files) {
    const src = fs.readFileSync(path.join(SRC_DIR, file), 'utf8');
    assert.equal(/['"]node:/.test(src), false, `${file} must not import node: specifiers`);
    assert.equal(/\r/.test(src), false, `${file} must use LF line endings`);
    assert.equal(dynamicCall.test(src), false, `${file} must not use dynamic code evaluation`);
    assert.equal(domNames.test(src), false, `${file} must not reference host DOM globals`);
    assert.equal(driveLiteral.test(src), false, `${file} must not contain hardcoded drive-letter literals`);
    const importRe = /from\s+['"]([^'"]+)['"]/g;
    let m;
    while ((m = importRe.exec(src)) !== null) {
      const spec = m[1];
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        assert.fail(`${file} imports non-relative module ${spec}`);
      }
    }
  }
});
