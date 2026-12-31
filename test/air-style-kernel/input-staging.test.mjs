/**
 * M176: style kernel input staging moved from the crate-local unbounded
 * `INPUT` Vec to the shared `audit-arena` singleton Style slot (slot 1,
 * 64-byte aligned, 64 MiB fail-closed cap). Covers raw ABI staging, the
 * adapter's fail-closed over-cap handling and memory-view refresh.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STYLE_CORE_ADAPTER_ERROR,
  StyleCoreAdapterError,
  createStyleCoreAdapter,
} from '../../src/air-style/style-core-adapter.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { encodeTree } from './tree-encode.mjs';
import { instantiateKernel, runKernel } from './wasm.mjs';

const ARENA_MAX_BYTES = 64 * 1024 * 1024;
const SLOT_ALIGN = 64;
const VIEWPORT = { width: 1000, height: 800 };

function rulesToApr1(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop,
          value: String(value),
          important: false,
        })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function greenRules() {
  return rulesToApr1([{ selector: '.ok', declarations: { color: '#00ff00', width: '10px' } }]);
}

function singleNodeTree() {
  return encodeTree(doc([el('div', { className: 'ok' })]), { viewport: VIEWPORT });
}

function copyExports(exports) {
  const out = {};
  for (const key of Object.keys(exports)) out[key] = exports[key];
  return out;
}

test('M176 raw ABI: input scratch is the 64-byte-aligned arena Style slot base with fail-closed over-cap', async () => {
  const instance = await instantiateKernel();
  const ex = instance.exports;

  const emptyPtr = ex.air_style_input_ensure(0);
  assert.notEqual(emptyPtr, 0);
  assert.equal(emptyPtr % SLOT_ALIGN, 0, 'zero-length staging returns the aligned slot base');
  assert.equal(ex.air_style_input_ptr(), emptyPtr);

  const staged = ex.air_style_input_ensure(64);
  assert.equal(staged, ex.air_style_input_ptr());
  assert.equal(staged % SLOT_ALIGN, 0);
  assert.equal(ex.air_style_input_ensure(64), staged, 'repeat staging stays at the slot base');
  assert.equal(ex.air_style_input_ensure(16), staged, 'smaller request keeps the slot base');

  // Growing staging across requests keeps input_ptr in sync and 64-aligned.
  const large = ex.air_style_input_ensure(1 << 20);
  assert.equal(large, ex.air_style_input_ptr());
  assert.equal(large % SLOT_ALIGN, 0);

  // Over the 64 MiB arena cap: fail closed with 0, layout and memory untouched.
  const ptrBefore = ex.air_style_input_ptr();
  const memBefore = ex.memory.buffer.byteLength;
  assert.equal(ex.air_style_input_ensure(ARENA_MAX_BYTES + 1), 0);
  assert.equal(ex.air_style_input_ptr(), ptrBefore, 'over-cap leaves the slot base unchanged');
  assert.equal(ex.memory.buffer.byteLength, memBefore, 'over-cap does not grow wasm memory');

  // The staging slot remains usable after a rejected over-cap request.
  assert.equal(ex.air_style_input_ensure(32), ptrBefore);
  assert.equal(ex.air_style_input_ptr(), ptrBefore);

  // Zero-length input at the slot base still decodes as an empty APR1 blob.
  const session = ex.air_style_session_new();
  try {
    assert.equal(ex.air_style_register_rules(session, ex.air_style_input_ptr(), 0), 1);
  } finally {
    ex.air_style_session_free(session);
  }
});

test('M176 raw ABI: repeated full-pipeline runs re-stage inputs through the arena Style slot', async () => {
  const rules = greenRules();
  const tree = singleNodeTree();
  for (let i = 0; i < 8; i += 1) {
    const run = await runKernel(rules, tree);
    assert.equal(run.rulesStatus, 0, `iteration ${i} rulesStatus`);
    assert.equal(run.treeStatus, 0, `iteration ${i} treeStatus`);
    assert.equal(run.status, 0, `iteration ${i} resolve status`);
    assert.equal(run.nodeCount, 2);
    assert.equal(run.errors[1], 0);
  }
});

test('M176 adapter: over-cap input fails closed with ABI_VIOLATION and leaves the session usable', async () => {
  const instance = await instantiateKernel();
  const ex = instance.exports;
  const adapter = createStyleCoreAdapter({ exports: ex, memory: ex.memory });
  assert.equal(adapter.mode, 'unified-core');

  const overCap = new Uint8Array(ARENA_MAX_BYTES + 1);
  const session = adapter.createSession();
  try {
    assert.throws(
      () => session.registerRules(overCap),
      (err) => {
        assert.ok(err instanceof StyleCoreAdapterError);
        assert.equal(err.code, STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION);
        assert.equal(err.exportName, 'air_style_input_ensure');
        assert.equal(err.ptr, 0);
        assert.equal(err.length, ARENA_MAX_BYTES + 1);
        assert.equal(err.reason, 'input-ensure-failed');
        return true;
      },
    );
    // register_rules was never called: the session has no rules yet.
    assert.throws(
      () => session.resolve(),
      (err) => err.code === STYLE_CORE_ADAPTER_ERROR.RULES_NOT_SET,
    );

    // Normal staging still succeeds afterwards.
    session.registerRules(greenRules()).setTree(singleNodeTree()).resolve();
    const out = session.readOutputs();
    assert.equal(out.ok, true);
    assert.equal(out.nodeCount, 2);
    assert.equal(out.records[1][93], 0, 'color #00ff00 -> R word 93 = 0');
    assert.equal(out.records[1][94], 0x3f800000, 'color #00ff00 -> G word 94 = 1.0f32');
    assert.equal(out.records[1][7], 1, 'width 10px -> px unit tag');
    assert.equal(out.records[1][8], 0x41200000, 'width 10px -> 10.0f32');
  } finally {
    session.dispose();
    adapter.dispose();
  }
});

test('M176 adapter: over-cap resolve fails closed as well', async () => {
  const instance = await instantiateKernel();
  const ex = instance.exports;
  const adapter = createStyleCoreAdapter({ exports: ex, memory: ex.memory });
  assert.throws(
    () => adapter.resolve({ rules: new Uint8Array(ARENA_MAX_BYTES + 1), tree: singleNodeTree() }),
    (err) => {
      assert.equal(err.code, STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION);
      assert.equal(err.reason, 'input-ensure-failed');
      assert.equal(err.ptr, 0);
      return true;
    },
  );
  assert.equal(adapter.stats().live, 0, 'failed one-shot resolve releases its session');
  assert.equal(adapter.dispose(), true);
});

test('M176 adapter: ensure returning 0 while input_ptr is non-zero fails closed before register_rules', async () => {
  const instance = await instantiateKernel();
  const ex = instance.exports;
  const wrapped = copyExports(ex);
  let ensureCalls = 0;
  let ptrCalls = 0;
  wrapped.air_style_input_ensure = (len) => {
    ensureCalls += 1;
    assert.equal(len, 8);
    return 0;
  };
  wrapped.air_style_input_ptr = () => {
    ptrCalls += 1;
    return 1024;
  };
  const adapter = createStyleCoreAdapter({ exports: wrapped, memory: ex.memory });
  const session = adapter.createSession();
  try {
    assert.throws(
      () => session.registerRules(Uint8Array.from([0x41, 0x50, 0x52, 0x31, 1, 0, 0, 0])),
      (err) => {
        assert.equal(err.code, STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION);
        assert.equal(err.ptr, 0);
        assert.equal(err.length, 8);
        assert.equal(err.reason, 'input-ensure-failed');
        return true;
      },
    );
    assert.equal(ensureCalls, 1);
    assert.equal(ptrCalls, 0, 'pointer 0 fails closed before input_ptr');
    assert.throws(
      () => session.resolve(),
      (err) => err.code === STYLE_CORE_ADAPTER_ERROR.RULES_NOT_SET,
    );
  } finally {
    session.dispose();
    adapter.dispose();
  }
});

test('M176 adapter: ensure/input_ptr disagreement still fails closed', async () => {
  const instance = await instantiateKernel();
  const ex = instance.exports;
  const wrapped = copyExports(ex);
  wrapped.air_style_input_ensure = () => 2048;
  wrapped.air_style_input_ptr = () => 1024;
  const adapter = createStyleCoreAdapter({ exports: wrapped, memory: ex.memory });
  const session = adapter.createSession();
  try {
    assert.throws(
      () => session.registerRules(Uint8Array.from([0x41, 0x50, 0x52, 0x31, 1, 0, 0, 0])),
      (err) => {
        assert.equal(err.code, STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION);
        assert.equal(err.ptr, 2048);
        assert.equal(err.inputPtr, 1024);
        return true;
      },
    );
    assert.throws(
      () => session.resolve(),
      (err) => err.code === STYLE_CORE_ADAPTER_ERROR.RULES_NOT_SET,
    );
  } finally {
    session.dispose();
    adapter.dispose();
  }
});

test('M176 adapter: memory growth during input_ensure detaches the old buffer and the view is refreshed', async () => {
  const instance = await instantiateKernel();
  const ex = instance.exports;
  const wrapped = copyExports(ex);
  const realEnsure = ex.air_style_input_ensure.bind(ex);
  const oldBuffer = ex.memory.buffer;
  let grew = false;
  wrapped.air_style_input_ensure = (len) => {
    const ptr = realEnsure(len);
    if (!grew) {
      grew = true;
      ex.memory.grow(1);
    }
    return ptr;
  };
  const adapter = createStyleCoreAdapter({ exports: wrapped, memory: ex.memory });
  const session = adapter.createSession();
  try {
    session.registerRules(greenRules()).setTree(singleNodeTree()).resolve();
    assert.equal(grew, true);
    assert.equal(ex.memory.buffer === oldBuffer, false, 'memory.buffer was refreshed after growth');
    assert.equal(oldBuffer.byteLength, 0, 'pre-growth buffer is detached');
    const out = session.readOutputs();
    assert.equal(out.ok, true);
    assert.equal(out.nodeCount, 2);
    assert.equal(out.errors[1], 0);
    assert.equal(out.records[1][7], 1, 'width 10px resolved from refreshed input bytes');
    assert.equal(out.records[1][8], 0x41200000, 'width 10px value from refreshed input bytes');
  } finally {
    session.dispose();
    adapter.dispose();
  }
});
