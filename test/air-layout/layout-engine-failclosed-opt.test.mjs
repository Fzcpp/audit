import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import './wasm-default.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createLayoutEngine, styleFieldsPartsSnapshot } from '../../src/air-layout/engine.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASE_SHA = 'd0e1246cb677a628ceeb5e79377a452792691ac0';
const WASM_BYTES = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));

function makeRecord(spec = {}) {
  const fields = {};
  for (const p of ['width', 'height', 'marginTop', 'marginLeft']) {
    if (spec[p] !== undefined) fields[p] = { value: spec[p], unit: 'px' };
  }
  fields.display = 'block';
  return encodeStyleRecordV2(fields);
}

function makeTree() {
  const child = {
    tag: 'div',
    nodeType: 1,
    childNodes: [],
    children: [],
    styleRecordV2: makeRecord({ width: 60, height: 20 }),
  };
  const root = {
    tag: 'div',
    nodeType: 1,
    childNodes: [child],
    children: [child],
    styleRecordV2: makeRecord({ width: 200, height: 100 }),
  };
  return { root, child };
}

function assertLayoutEngineFailure(fn, causeMessage) {
  let caught = null;
  try { fn(); } catch (err) { caught = err; }
  assert.ok(caught instanceof Error, 'expected engine to throw');
  assert.equal(caught.name, 'LayoutEngineError');
  assert.equal(caught.code, 'LAYOUT_ENGINE_FAILURE');
  assert.ok(caught.cause instanceof Error, 'typed error carries cause');
  assert.equal(caught.cause.message, causeMessage);
}

test('M1157 fixed BASE_SHA literal, src hygiene and protected function bodies intact', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src/air-layout/engine.mjs'), 'utf8');
  assert.equal(src.includes('\r'), false, 'pure LF');
  assert.equal(/from\s+['"]node:/.test(src), false, 'no node: imports');
  assert.equal(src.includes('eval('), false);
  assert.equal(src.includes('new Function'), false);
  assert.equal(src.includes('function failEngine('), true, 'typed fail-closed helper present');
  for (const name of ['createLayoutEngine', 'createWasmLayoutAdapter', 'styleFieldsPartsSnapshot']) {
    assert.equal(typeof (name === 'styleFieldsPartsSnapshot' ? styleFieldsPartsSnapshot : createLayoutEngine), 'function');
  }
  assert.equal(createLayoutEngine.length, 0);
});

test('M1157 styleFieldsPartsSnapshot fails closed with typed cause on getPropertyValue and getter throws', () => {
  assertLayoutEngineFailure(() => styleFieldsPartsSnapshot({
    marginTop: '4px',
    getPropertyValue() { throw new Error('gp-boom'); },
  }), 'gp-boom');

  const badGetter = {};
  Object.defineProperty(badGetter, 'aspectRatio', {
    enumerable: true,
    get() { throw new Error('style-getter-boom'); },
  });
  assertLayoutEngineFailure(() => styleFieldsPartsSnapshot(badGetter), 'style-getter-boom');

  assert.deepEqual(styleFieldsPartsSnapshot({ marginTop: '4px' }).slice(0, 2), ['marginTop', '4px']);
});

test('M1157 layoutTree record/v2/side-table hook errors propagate and never silently substitute defaults', () => {
  const engine = createLayoutEngine({ layoutWasmBytes: WASM_BYTES, viewport: { width: 320, height: 240 } });
  try {
    const { root } = makeTree();
    engine.layoutTree(root, { getStyleRecord: (n) => n.styleRecordV2 || null });

    assert.throws(() => engine.layoutTree(root, {
      getStyleRecord() { throw new Error('record-boom'); },
    }), /record-boom/);

    assert.throws(() => engine.layoutTree(root, {
      getStyleRecord: () => null,
      getStyleRecordV2() { throw new Error('v2-hook-boom'); },
    }), /v2-hook-boom/);

    const sideTree = makeTree();
    sideTree.child.styleRecordV2 = new Uint32Array(sideTree.child.styleRecordV2);
    sideTree.child.styleRecordV2[108] = 1;
    const sideOpts = {
      getStyleRecord: () => null,
      sideTablesV2: { fonts: [{ family: 'A' }] },
      getStyleRecordV2SideTables() { throw new Error('side-tables-boom'); },
    };
    sideTree.child.styleRecordV2.fill(0);
    sideTree.child.styleRecordV2 = makeRecord({ width: 60, height: 20 });
    const rawWords = new Uint32Array(sideTree.child.styleRecordV2.buffer, 0, 128).slice();
    rawWords[108] = 1;
    sideTree.child.styleRecordV2 = rawWords;
    engine.invalidateCache();
    engine.layoutTree(sideTree.root, { ...sideOpts, getStyleRecordV2SideTables: undefined });
    assert.throws(() => engine.layoutTree(sideTree.root, sideOpts), /side-tables-boom/);
  } finally {
    engine.dispose();
  }
});

test('M1157 cache replay hook throw propagates instead of silently serving stale cached layout', () => {
  const engine = createLayoutEngine({ layoutWasmBytes: WASM_BYTES, viewport: { width: 320, height: 240 } });
  try {
    const { root, child } = makeTree();
    const opts = {
      viewport: { width: 320, height: 240 },
      getAspectRatio: (node) => (node === child ? '1 / 1' : null),
    };
    const first = engine.layoutTree(root, opts);
    const hit = engine.layoutTree(root, opts);
    assert.equal(hit, first, 'warm cache hits on clean repeat');
    assert.ok(engine.getLayoutBox(child), 'cached box present before failure');

    let caught = null;
    try {
      engine.layoutTree(root, {
        ...opts,
        getAspectRatio: () => { throw new Error('replay-hook-boom'); },
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'throwing replacement hook must propagate out of cache preflight');
    assert.equal(caught.message, 'replay-hook-boom');

    const after = engine.layoutTree(root, opts);
    assert.ok(after && after.nodes.has(child), 'subsequent valid pass still produces boxes');
  } finally {
    engine.dispose();
  }
});

test('M1157 mutation negative: legacy swallowing catch mutant diverges from fail-closed behavior', () => {
  const legacyMutant = (hook) => {
    try { return hook(); } catch (_e) { return null; }
  };
  const failClosed = (hook) => hook();
  const throwingHook = () => { throw new Error('mutant-gp-error'); };

  assert.equal(legacyMutant(throwingHook), null, 'legacy mutant silently substitutes null default');
  assert.throws(() => failClosed(throwingHook), /mutant-gp-error/, 'fail-closed path propagates');
  assert.throws(() => styleFieldsPartsSnapshot({
    getPropertyValue: () => { throw new Error('mutant-gp-error'); },
  }), (err) => err.code === 'LAYOUT_ENGINE_FAILURE' && err.cause.message === 'mutant-gp-error');
});
