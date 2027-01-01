// M175: rust-layout stages layout inputs through the kernel's shared
// audit-arena Layout slot and verifies air_layout_input_capacity() covers the
// requested bytes before any write, rebuilding views from the latest memory
// buffer after staging. Failures must surface as AIR_LAYOUT_INPUT_CAPACITY
// (and a missing capacity export as AIR_LAYOUT_WASM_INCOMPLETE).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRustLayout, RustLayoutError } from '../../src/air-layout/rust-layout.mjs';
import { el, text, charMeasurer } from './helpers.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);

function freshExports() {
  return new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES)).exports;
}

function funcsOnly(exportsObj) {
  const out = {};
  for (const key of Object.keys(exportsObj)) {
    if (key !== 'memory') out[key] = exportsObj[key];
  }
  return out;
}

function baseOpts() {
  return {
    viewport: { width: 400, height: 300 },
    getStyleRecord: (n) => n.record || null,
    measureTextRun: charMeasurer(10, 20),
  };
}

function buildFixture() {
  const label = text('score 10');
  const child = el({ display: 'block', width: 80, height: 40, marginLeft: 4 }, [label]);
  const right = el({ display: 'block', width: 120, height: 40 });
  const root = el({ display: 'flex', flexDirection: 'row', width: 360, height: 120, gapX: 6 }, [child, right]);
  return { root, opts: baseOpts() };
}

function assertV2Rows(fixture) {
  const seen = new Set();
  const visit = (node) => {
    assert.ok(node.styleRecordV2 instanceof Uint32Array, 'node carries a StyleRecord v2 row');
    assert.equal(node.styleRecordV2.length, 128, 'StyleRecord v2 stride is 128 words');
    assert.equal(node.record, node.styleRecordV2, 'getStyleRecord hands back the same v2 row');
    seen.add(node);
    for (const kid of node.childNodes || node.children || []) visit(kid);
  };
  visit(fixture.root);
  return seen.size;
}

function textFixture(value) {
  const root = el({ display: 'block', width: 300, height: 100 }, [text(value)]);
  return { root, opts: baseOpts() };
}

function multiRowFixture(count, textLen) {
  const kids = [];
  for (let i = 0; i < count; i += 1) {
    kids.push(el({ display: 'block', width: 80, height: 20 }, [text(`r${i}-${'y'.repeat(textLen)}`)]));
  }
  const root = el({ display: 'flex', flexDirection: 'column', width: 300, height: 400 }, kids);
  return { root, opts: baseOpts() };
}

function boxSnapshot(result) {
  const out = [];
  for (const [node, box] of result.nodes) {
    out.push({
      key: node.tag || node.text,
      x: box.x,
      y: box.y,
      w: box.w,
      h: box.h,
      contentX: box.contentX,
      contentY: box.contentY,
      contentW: box.contentW,
      contentH: box.contentH,
      lines: box.lines.map((line) => ({
        x: line.x,
        y: line.y,
        w: line.w,
        h: line.h,
        text: line.text,
      })),
    });
  }
  return out;
}

function layoutWith(fixture, engine) {
  return boxSnapshot(engine.layoutTree(fixture.root, fixture.opts));
}

function oracleLayout(fixture) {
  const engine = createRustLayout();
  try {
    return layoutWith(fixture, engine);
  } finally {
    engine.dispose();
  }
}

function expectError(fn, code, check) {
  let thrown = null;
  try {
    fn();
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown, `expected RustLayoutError ${code}`);
  assert.ok(thrown instanceof RustLayoutError, `expected RustLayoutError, got ${thrown && thrown.name}: ${thrown && thrown.message}`);
  assert.equal(thrown.code, code);
  if (check) check(thrown);
  return thrown;
}

test('M175 layoutTree stages through the arena and verifies reported capacity', () => {
  const real = freshExports();
  const funcs = funcsOnly(real);
  const ensure = real.air_layout_input_ensure_capacity;
  let lastRequested = 0;
  funcs.air_layout_input_ensure_capacity = (bytes) => {
    lastRequested = bytes >>> 0;
    return ensure(bytes);
  };
  const engine = createRustLayout({ layoutExports: { exports: funcs, memory: real.memory } });
  try {
    const fixture = buildFixture();
    assert.equal(assertV2Rows(fixture), 4, 'fixture nodes all carry 128-word v2 rows');
    const snapshot = layoutWith(fixture, engine);
    assert.equal(snapshot.length, 4);
    assert.deepEqual(snapshot, oracleLayout(fixture));
    assert.deepEqual(
      snapshot.map((box) => [box.key, box.x, box.y, box.w, box.h]),
      [
        ['DIV', 0, 0, 360, 120],
        ['DIV', 4, 0, 80, 40],
        ['score 10', 4, 0, 80, 20],
        ['DIV', 90, 0, 120, 40],
      ],
      'flex row geometry comes from the v2 rows (margin, gap, text height)',
    );
    assert.ok(lastRequested > 64, `expected a positive request, got ${lastRequested}`);
    const capacity = real.air_layout_input_capacity() >>> 0;
    assert.ok(capacity >= lastRequested, `capacity ${capacity} must cover requested ${lastRequested}`);
    assert.equal(capacity % 64, 0);
    assert.equal((real.air_layout_input_ptr() >>> 0) % 64, 0);
  } finally {
    engine.dispose();
  }
});

test('M175 layoutTree fails closed when the arena reports null / throwing ensure', () => {
  {
    const real = freshExports();
    const funcs = funcsOnly(real);
    funcs.air_layout_input_ensure_capacity = () => 0;
    const engine = createRustLayout({ layoutExports: { exports: funcs, memory: real.memory } });
    try {
      const fixture = buildFixture();
      expectError(() => engine.layoutTree(fixture.root, fixture.opts), 'AIR_LAYOUT_INPUT_CAPACITY', (err) => {
        assert.equal(err.stage, 'arena');
        assert.ok(err.details.requested > 64);
      });
    } finally {
      engine.dispose();
    }
  }
  {
    const real = freshExports();
    const funcs = funcsOnly(real);
    funcs.air_layout_input_ensure_capacity = () => {
      throw new Error('arena boom');
    };
    const engine = createRustLayout({ layoutExports: { exports: funcs, memory: real.memory } });
    try {
      const fixture = buildFixture();
      expectError(() => engine.layoutTree(fixture.root, fixture.opts), 'AIR_LAYOUT_INPUT_CAPACITY', (err) => {
        assert.equal(err.stage, 'arena');
        assert.ok(err.cause instanceof Error);
      });
    } finally {
      engine.dispose();
    }
  }
});

test('M175 layoutTree fails closed when capacity lags the staged request', () => {
  const real = freshExports();
  const funcs = funcsOnly(real);
  const ensure = real.air_layout_input_ensure_capacity;
  let lastRequested = 0;
  funcs.air_layout_input_ensure_capacity = (bytes) => {
    lastRequested = bytes >>> 0;
    return ensure(bytes);
  };
  funcs.air_layout_input_capacity = () => (lastRequested > 0 ? lastRequested - 1 : 0);
  const engine = createRustLayout({ layoutExports: { exports: funcs, memory: real.memory } });
  try {
    const fixture = buildFixture();
    expectError(() => engine.layoutTree(fixture.root, fixture.opts), 'AIR_LAYOUT_INPUT_CAPACITY', (err) => {
      assert.equal(err.stage, 'arena');
      assert.ok(lastRequested > 0);
      assert.equal(err.details.requested, lastRequested);
      assert.equal(err.details.capacity, lastRequested - 1);
    });
  } finally {
    engine.dispose();
  }
});

test('M175 injected layout exports must provide air_layout_input_capacity', () => {
  const real = freshExports();
  const funcs = funcsOnly(real);
  delete funcs.air_layout_input_capacity;
  const engine = createRustLayout({ layoutExports: { exports: funcs, memory: real.memory } });
  try {
    const caps = engine.getCapabilities();
    assert.equal(caps.wasm.available, false);
    assert.deepEqual(caps.wasm.missingExports, ['air_layout_input_capacity']);
    assert.equal(caps.wasm.error.code, 'AIR_LAYOUT_WASM_INCOMPLETE');
    const fixture = buildFixture();
    expectError(() => engine.layoutTree(fixture.root, fixture.opts), 'AIR_LAYOUT_WASM_INCOMPLETE', (err) => {
      assert.deepEqual(err.details.missing, ['air_layout_input_capacity']);
    });
  } finally {
    engine.dispose();
  }
});

test('M175 arena growth across delta and full passes rebuilds views and matches the oracle', () => {
  const real = freshExports();
  const funcs = funcsOnly(real);
  const ensure = real.air_layout_input_ensure_capacity;
  let lastRequested = 0;
  funcs.air_layout_input_ensure_capacity = (bytes) => {
    lastRequested = bytes >>> 0;
    return ensure(bytes);
  };
  const engine = createRustLayout({ layoutExports: { exports: funcs, memory: real.memory } });
  try {
    // Pass 1: small tree establishes the initial slot capacity.
    const small = textFixture('score 10');
    assert.deepEqual(layoutWith(small, engine), oracleLayout(small));
    const cap1 = real.air_layout_input_capacity() >>> 0;
    assert.ok(cap1 >= lastRequested && cap1 % 64 === 0);
    const ptr1 = real.air_layout_input_ptr() >>> 0;
    assert.equal(ptr1 % 64, 0);

    // Pass 2: same topology, much larger text run -> delta path with a
    // staged input region larger than cap1, forcing arena growth/relocation.
    const big = textFixture('x'.repeat(6000));
    assert.deepEqual(layoutWith(big, engine), oracleLayout(big));
    const requested2 = lastRequested;
    assert.ok(requested2 > cap1, `delta pass should grow arena: ${requested2} > ${cap1}`);
    const cap2 = real.air_layout_input_capacity() >>> 0;
    assert.ok(cap2 >= requested2);
    assert.equal(cap2 % 64, 0);
    assert.equal((real.air_layout_input_ptr() >>> 0) % 64, 0);

    // Pass 3: topology change (full set_tree path) with a larger style table
    // and more text runs -> grows the arena again and still matches the oracle.
    const many = multiRowFixture(30, 50);
    assert.deepEqual(layoutWith(many, engine), oracleLayout(many));
    const requested3 = lastRequested;
    assert.ok(requested3 > cap2, `full pass should grow arena: ${requested3} > ${cap2}`);
    const cap3 = real.air_layout_input_capacity() >>> 0;
    assert.ok(cap3 >= requested3);
    assert.equal(cap3 % 64, 0);
    assert.equal((real.air_layout_input_ptr() >>> 0) % 64, 0);
  } finally {
    engine.dispose();
  }
});
