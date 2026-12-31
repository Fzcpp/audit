// M113: air-layout accepts injected unified-core wasm exports + shared memory
// (layout namespace air_layout_*) alongside the default standalone loader.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import './wasm-default.mjs';
import { createRustLayout, RustLayoutError } from '../../src/air-layout/rust-layout.mjs';
import { createLayoutEngine, createWasmLayoutAdapter } from '../../src/air-layout/engine.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)),
);

function len(spec) {
  if (typeof spec === 'number') return spec;
  const s = String(spec).trim().toLowerCase();
  if (s === 'auto') return 'auto';
  if (s.endsWith('%')) return { value: Number(s.slice(0, -1)), unit: 'percent' };
  if (s.endsWith('px')) return { value: Number(s.slice(0, -2)), unit: 'px' };
  return { value: Number(s), unit: 'px' };
}

const LENGTH_PROPS = [
  'left', 'top', 'right', 'bottom', 'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
];
const ENUM_PROPS = ['display', 'position', 'boxSizing', 'overflowX', 'overflowY', 'flexDirection', 'flexWrap', 'alignItems', 'justifyContent', 'whiteSpace'];
const SCALAR_PROPS = ['flexGrow', 'flexShrink', 'fontSize', 'opacity'];

function makeStyle(spec = {}) {
  const fields = {};
  for (const prop of LENGTH_PROPS) if (spec[prop] !== undefined) fields[prop] = len(spec[prop]);
  for (const prop of ENUM_PROPS) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  for (const prop of SCALAR_PROPS) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  if (spec.gapX !== undefined) fields.columnGap = len(spec.gapX);
  if (spec.gapY !== undefined) fields.rowGap = len(spec.gapY);
  return encodeStyleRecordV2(fields);
}

function el(styleSpec, children = [], extra = {}) {
  const record = makeStyle(styleSpec || {});
  return Object.assign({ tag: 'DIV', nodeType: 1, children, childNodes: children, record }, extra);
}

function text(value, styleSpec = {}) {
  const record = makeStyle(styleSpec);
  return { type: 'text', text: value, record, styleRecordV2: record };
}

function charMeasurer(charWidth = 10, lineHeight = 20) {
  return (input) => ({ width: input.text.length * charWidth, height: lineHeight });
}

function freshExports() {
  return new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES)).exports;
}

function funcsOnly(exportsObj) {
  const out = {};
  for (const key of Object.keys(exportsObj)) {
    if (key === 'memory' || key === 'air_core_abi_version' || key === 'air_core_capabilities') continue;
    out[key] = exportsObj[key];
  }
  return out;
}

function buildFixture() {
  const label = text('score 10');
  const child = el({ display: 'block', width: 80, height: 40, marginLeft: 4 }, [label]);
  const right = el({ display: 'block', width: 120, height: 40 });
  const root = el({ display: 'flex', flexDirection: 'row', width: 360, height: 120, gapX: 6 }, [child, right]);
  const opts = {
    viewport: { width: 400, height: 300 },
    getStyleRecord: (n) => n.record || null,
    measureTextRun: charMeasurer(10, 20),
  };
  return { root, opts };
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
      lines: box.lines,
    });
  }
  return out;
}

function layoutWith(engine) {
  const { root, opts } = buildFixture();
  try {
    return boxSnapshot(engine.layoutTree(root, opts));
  } finally {
    if (typeof engine.dispose === 'function') engine.dispose();
  }
}

function expectLayoutError(engine, code, check) {
  const { root, opts } = buildFixture();
  let thrown = null;
  try {
    engine.layoutTree(root, opts);
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown, `expected layoutTree to throw ${code}`);
  assert.ok(thrown instanceof RustLayoutError, `expected RustLayoutError, got ${thrown.name}: ${thrown.message}`);
  assert.equal(thrown.code, code, `expected ${code}, got ${thrown.code}: ${thrown.message}`);
  if (check) check(thrown);
  return thrown;
}

function withCore(funcs, abi, caps) {
  const out = { ...funcs };
  if (abi !== undefined) out.air_core_abi_version = abi;
  if (caps !== undefined) out.air_core_capabilities = caps;
  return out;
}

test('M113 default standalone path is unchanged and reports injected:false', () => {
  const engine = createRustLayout();
  const caps = engine.getCapabilities();
  assert.equal(caps.wasm.available, true);
  assert.equal(caps.wasm.injected, false);
  assert.deepEqual(caps.wasm.missingExports, []);
  const expected = layoutWith(engine);
  assert.equal(expected.length, 4);
  assert.equal(expected[0].w, 360);
});

test('M113 injected real exports + shared memory via { exports, memory } wrapper', () => {
  const real = freshExports();
  const engine = createRustLayout({ layoutExports: { exports: funcsOnly(real), memory: real.memory } });
  const caps = engine.getCapabilities();
  assert.equal(caps.wasm.injected, true);
  assert.equal(caps.wasm.available, true);
  assert.deepEqual(caps.wasm.missingExports, []);
  assert.ok(caps.wasm.exports.includes('memory'));
  const expected = layoutWith(createRustLayout());
  assert.deepEqual(layoutWith(engine), expected);
});

test('M113 injected binding supports repeated layout passes on one session', () => {
  const real = freshExports();
  const engine = createRustLayout({ layoutExports: { exports: funcsOnly(real), memory: real.memory } });
  const { root, opts } = buildFixture();
  const first = boxSnapshot(engine.layoutTree(root, opts));
  const second = boxSnapshot(engine.layoutTree(root, opts));
  assert.deepEqual(second, first);
  assert.equal(engine.getStats().layoutPasses, 2);
  engine.dispose();
});

test('M113 injection aliases (exports/instance/layoutCore/memory options) and engine.mjs forwarding', () => {
  const expected = layoutWith(createRustLayout());
  const engines = [];
  {
    const real = freshExports();
    engines.push(createRustLayout({ layoutExports: real }));
  }
  {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES));
    engines.push(createRustLayout({ layoutExports: instance }));
  }
  {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES));
    engines.push(createRustLayout({ layoutInstance: instance }));
  }
  {
    const real = freshExports();
    engines.push(createRustLayout({ exports: funcsOnly(real), memory: real.memory }));
  }
  {
    const real = freshExports();
    engines.push(createRustLayout({ layoutExports: funcsOnly(real), sharedMemory: real.memory }));
  }
  {
    const real = freshExports();
    engines.push(createRustLayout({ wasmExports: funcsOnly(real), wasmMemory: real.memory }));
  }
  {
    const real = freshExports();
    engines.push(createRustLayout({ layoutCore: { exports: funcsOnly(real), memory: real.memory } }));
  }
  {
    const real = freshExports();
    engines.push(createRustLayout({ core: { exports: funcsOnly(real), memory: real.memory } }));
  }
  {
    const real = freshExports();
    engines.push(createRustLayout({ unifiedCore: { exports: funcsOnly(real), memory: real.memory } }));
  }
  {
    const real = freshExports();
    engines.push(createRustLayout({ coreExports: funcsOnly(real), coreMemory: real.memory }));
  }
  {
    const real = freshExports();
    engines.push(createLayoutEngine({ layoutExports: { exports: funcsOnly(real), memory: real.memory } }));
  }
  {
    const real = freshExports();
    engines.push(createLayoutEngine({ exports: funcsOnly(real), memory: real.memory }));
  }
  {
    const real = freshExports();
    engines.push(createLayoutEngine({ core: { exports: funcsOnly(real), memory: real.memory } }));
  }
  {
    const real = freshExports();
    engines.push(createWasmLayoutAdapter({ layoutCore: { exports: funcsOnly(real), memory: real.memory } }));
  }
  for (const engine of engines) {
    assert.deepEqual(layoutWith(engine), expected);
  }
});

test('M113 unified core mock: air_core_abi_version 5 + layout capability bit + shared memory', () => {
  const expected = layoutWith(createRustLayout());
  const engines = [];
  {
    const real = freshExports();
    const core = withCore(funcsOnly(real), () => 5, () => 0x22);
    engines.push(createRustLayout({ layoutExports: { exports: core, memory: real.memory } }));
    engines.push(createRustLayout({ layoutCore: { exports: core, memory: real.memory, capabilities: 0x22 } }));
    engines.push(createRustLayout({ layoutCore: { exports: core, memory: real.memory, capabilities: { mask: 0x22 } } }));
  }
  {
    const real = freshExports();
    engines.push(createRustLayout({ layoutCore: { exports: funcsOnly(real), memory: real.memory, capabilities: 0x7e } }));
  }
  {
    const real = freshExports();
    engines.push(createRustLayout({ layoutCore: { exports: funcsOnly(real), memory: real.memory, capabilities: 0x02 } }));
  }
  {
    const real = freshExports();
    engines.push(createRustLayout({ layoutCore: { exports: funcsOnly(real), memory: real.memory, airCoreCapabilities: 0x02 } }));
  }
  for (const engine of engines) {
    assert.deepEqual(layoutWith(engine), expected);
  }
});

test('M113 injected bindings fail closed on missing/non-callable exports or missing memory', () => {
  {
    const real = freshExports();
    const funcs = funcsOnly(real);
    delete funcs.air_layout_stage_text_run;
    const engine = createRustLayout({ layoutExports: { exports: funcs, memory: real.memory } });
    expectLayoutError(engine, 'AIR_LAYOUT_WASM_INCOMPLETE', (err) => {
      assert.deepEqual(err.details.missing, ['air_layout_stage_text_run']);
    });
    const caps = engine.getCapabilities();
    assert.equal(caps.wasm.available, false);
    assert.equal(caps.wasm.error.code, 'AIR_LAYOUT_WASM_INCOMPLETE');
    assert.deepEqual(caps.wasm.missingExports, ['air_layout_stage_text_run']);
  }
  {
    const real = freshExports();
    const funcs = funcsOnly(real);
    funcs.air_layout_session_new = 12345;
    const engine = createRustLayout({ layoutExports: { exports: funcs, memory: real.memory } });
    expectLayoutError(engine, 'AIR_LAYOUT_WASM_INCOMPLETE', (err) => {
      assert.deepEqual(err.details.missing, ['air_layout_session_new']);
    });
  }
  {
    const real = freshExports();
    const engine = createRustLayout({ layoutExports: funcsOnly(real) });
    expectLayoutError(engine, 'AIR_LAYOUT_WASM_INCOMPLETE', (err) => {
      assert.deepEqual(err.details.missing, ['memory']);
    });
    const caps = engine.getCapabilities();
    assert.equal(caps.wasm.available, false);
    assert.deepEqual(caps.wasm.missingExports, ['memory']);
  }
  {
    const engine = createRustLayout({ layoutExports: 42 });
    expectLayoutError(engine, 'AIR_LAYOUT_WASM_INCOMPLETE');
  }
  {
    const real = freshExports();
    const engine = createRustLayout({ memory: real.memory });
    expectLayoutError(engine, 'AIR_LAYOUT_WASM_INCOMPLETE', (err) => {
      assert.ok(err.details.missing.includes('air_layout_session_new'));
      assert.equal(err.details.missing.includes('memory'), false);
    });
  }
});

test('M113 injected memory fails closed when invalid or conflicting', () => {
  {
    const real = freshExports();
    const funcs = funcsOnly(real);
    expectLayoutError(
      createRustLayout({ layoutExports: funcs, memory: {} }),
      'AIR_LAYOUT_MEMORY_INVALID',
      (err) => assert.equal(err.details.source, 'options.memory'),
    );
    expectLayoutError(
      createRustLayout({ layoutExports: funcs, sharedMemory: 'nope' }),
      'AIR_LAYOUT_MEMORY_INVALID',
      (err) => assert.equal(err.details.source, 'options.sharedMemory'),
    );
    expectLayoutError(
      createRustLayout({ layoutExports: { exports: funcs, memory: {} } }),
      'AIR_LAYOUT_MEMORY_INVALID',
      (err) => assert.equal(err.details.source, 'injected.memory'),
    );
    expectLayoutError(
      createRustLayout({ layoutExports: funcs, memory: null }),
      'AIR_LAYOUT_WASM_INCOMPLETE',
      (err) => assert.deepEqual(err.details.missing, ['memory']),
    );
  }
  {
    const real = freshExports();
    const other = freshExports();
    const funcs = funcsOnly(real);
    expectLayoutError(
      createRustLayout({ layoutExports: { exports: funcs, memory: real.memory }, memory: other.memory }),
      'AIR_LAYOUT_MEMORY_CONFLICT',
      (err) => assert.deepEqual(err.details.sources, ['injected.memory', 'options.memory']),
    );
    expectLayoutError(
      createRustLayout({ layoutExports: { exports: { ...funcs, memory: real.memory }, memory: other.memory } }),
      'AIR_LAYOUT_MEMORY_CONFLICT',
      (err) => assert.deepEqual(err.details.sources, ['exports.memory', 'injected.memory']),
    );
    expectLayoutError(
      createRustLayout({ memory: {} }),
      'AIR_LAYOUT_MEMORY_INVALID',
      (err) => assert.equal(err.details.source, 'options.memory'),
    );
  }
});

test('M113 layout and unified-core ABI/capability checks fail closed', () => {
  {
    const real = freshExports();
    const funcs = funcsOnly(real);
    const bad = { ...funcs, air_layout_abi_version: () => 3 };
    expectLayoutError(
      createRustLayout({ layoutExports: { exports: bad, memory: real.memory } }),
      'AIR_LAYOUT_ABI_VERSION',
      (err) => {
        assert.equal(err.details.expected, 2);
        assert.equal(err.details.actual, 3);
      },
    );
    const throwing = { ...funcs, air_layout_abi_version: () => { throw new Error('boom'); } };
    expectLayoutError(
      createRustLayout({ layoutExports: { exports: throwing, memory: real.memory } }),
      'AIR_LAYOUT_ABI_VERSION',
    );
    const fractional = { ...funcs, air_layout_abi_version: () => 2.5 };
    expectLayoutError(
      createRustLayout({ layoutExports: { exports: fractional, memory: real.memory } }),
      'AIR_LAYOUT_ABI_VERSION',
    );
  }
  {
    const real = freshExports();
    const funcs = funcsOnly(real);
    expectLayoutError(
      createRustLayout({ layoutExports: { exports: withCore(funcs, () => 6, () => 0x02), memory: real.memory } }),
      'AIR_LAYOUT_CORE_ABI_VERSION',
      (err) => {
        assert.equal(err.details.expected, 5);
        assert.equal(err.details.actual, 6);
      },
    );
    expectLayoutError(
      createRustLayout({ layoutExports: { exports: withCore(funcs, () => 5, undefined), memory: real.memory } }),
      'AIR_LAYOUT_CORE_EXPORTS_INCOMPLETE',
      (err) => assert.equal(err.details.missing, 'air_core_capabilities'),
    );
    expectLayoutError(
      createRustLayout({ layoutExports: { exports: withCore(funcs, undefined, () => 0x02), memory: real.memory } }),
      'AIR_LAYOUT_CORE_EXPORTS_INCOMPLETE',
      (err) => assert.equal(err.details.missing, 'air_core_abi_version'),
    );
    expectLayoutError(
      createRustLayout({
        layoutExports: { exports: withCore(funcs, () => 5, () => (1 << 2) | (1 << 3)), memory: real.memory },
      }),
      'AIR_LAYOUT_CAPABILITY_MISSING',
      (err) => assert.equal(err.details.mask, 0x0c),
    );
    for (const capsFn of [
      () => 0x03,
      () => 0x80000002,
      () => -1,
      () => '2',
      () => 1.5,
      () => { throw new Error('caps boom'); },
    ]) {
      expectLayoutError(
        createRustLayout({ layoutExports: { exports: withCore(funcs, () => 5, capsFn), memory: real.memory } }),
        'AIR_LAYOUT_CAPABILITY_INVALID',
      );
    }
    expectLayoutError(
      createRustLayout({ layoutExports: { exports: withCore(funcs, () => 5, 0x02), memory: real.memory } }),
      'AIR_LAYOUT_CAPABILITY_INVALID',
    );
  }
  {
    const real = freshExports();
    const funcs = funcsOnly(real);
    expectLayoutError(
      createRustLayout({ layoutCore: { exports: funcs, memory: real.memory, capabilities: 0x0c } }),
      'AIR_LAYOUT_CAPABILITY_MISSING',
    );
    expectLayoutError(
      createRustLayout({ layoutCore: { exports: funcs, memory: real.memory, capabilities: 0x03 } }),
      'AIR_LAYOUT_CAPABILITY_INVALID',
    );
    expectLayoutError(
      createRustLayout({ layoutCore: { exports: funcs, memory: real.memory, capabilities: '0x02' } }),
      'AIR_LAYOUT_CAPABILITY_INVALID',
    );
    expectLayoutError(
      createRustLayout({
        layoutCore: {
          exports: withCore(funcs, () => 5, () => 0x06),
          memory: real.memory,
          capabilities: 0x02,
        },
      }),
      'AIR_LAYOUT_CAPABILITY_INVALID',
      (err) => {
        assert.equal(err.details.expected, 0x06);
        assert.equal(err.details.actual, 0x02);
      },
    );
  }
});

test('M113 conflicting injection options fail closed instead of picking one silently', () => {
  const real = freshExports();
  const funcs = funcsOnly(real);
  const otherReal = freshExports();
  expectLayoutError(
    createRustLayout({
      layoutExports: { exports: funcs, memory: real.memory },
      core: { exports: funcsOnly(otherReal), memory: otherReal.memory },
    }),
    'AIR_LAYOUT_INJECTION_CONFLICT',
    (err) => assert.deepEqual(err.details.conflict, ['core', 'layoutExports']),
  );
  const otherInstance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES));
  expectLayoutError(
    createRustLayout({ layoutExports: funcs, layoutInstance: otherInstance }),
    'AIR_LAYOUT_INJECTION_CONFLICT',
    (err) => assert.deepEqual(err.details.conflict, ['layoutExports', 'layoutInstance']),
  );
  expectLayoutError(
    createRustLayout({ layoutExports: funcs, exports: funcsOnly(otherReal), memory: real.memory }),
    'AIR_LAYOUT_INJECTION_CONFLICT',
    (err) => assert.deepEqual(err.details.conflict, ['layoutExports', 'exports']),
  );
  expectLayoutError(
    createRustLayout({ layoutExports: funcs, memory: real.memory, coreMemory: otherReal.memory }),
    'AIR_LAYOUT_MEMORY_CONFLICT',
    (err) => assert.deepEqual(err.details.sources, ['options.memory', 'options.coreMemory']),
  );
  // Same value repeated under two aliases of the same source group is allowed.
  const engine = createRustLayout({ layoutExports: funcs, wasmExports: funcs, memory: real.memory });
  assert.deepEqual(layoutWith(engine), layoutWith(createRustLayout()));
  // Same normalized exports + memory across aliases/groups is one binding.
  const sameEngine = createRustLayout({
    layoutExports: { exports: funcs, memory: real.memory },
    core: { exports: funcs, memory: real.memory },
  });
  assert.deepEqual(layoutWith(sameEngine), layoutWith(createRustLayout()));
  // Same normalized exports but differing wrapper memories still fail closed.
  expectLayoutError(
    createRustLayout({
      layoutCore: { exports: funcs, memory: otherReal.memory },
      layoutExports: { exports: funcs, memory: real.memory },
    }),
    'AIR_LAYOUT_MEMORY_CONFLICT',
    (err) => assert.deepEqual(err.details.sources, ['injected.memory', 'injected.layoutExports.memory']),
  );
  // Same normalized exports but disagreeing wrapper capability masks fail closed.
  expectLayoutError(
    createRustLayout({
      layoutCore: { exports: funcs, memory: real.memory, capabilities: 0x02 },
      layoutExports: { exports: funcs, memory: real.memory, capabilities: 0x06 },
    }),
    'AIR_LAYOUT_CAPABILITY_INVALID',
    (err) => {
      assert.equal(err.details.expected, 0x02);
      assert.equal(err.details.actual, 0x06);
    },
  );
});

test('M113 instance forwarded alongside its exports normalizes to one binding (wx-air-boot wiring)', () => {
  const expected = layoutWith(createRustLayout());
  {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES));
    const engine = createRustLayout({ layoutExports: instance.exports, layoutWasmInstance: instance });
    const caps = engine.getCapabilities();
    assert.equal(caps.wasm.available, true);
    assert.equal(caps.wasm.injected, true);
    assert.deepEqual(layoutWith(engine), expected);
  }
  {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES));
    const engine = createRustLayout({ layoutExports: instance.exports, layoutInstance: instance });
    assert.deepEqual(layoutWith(engine), expected);
  }
  {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES));
    const engine = createRustLayout({
      layoutExports: instance.exports,
      layoutInstance: instance,
      layoutWasmInstance: instance,
    });
    assert.deepEqual(layoutWith(engine), expected);
  }
  {
    // createWxAirBoot derives layoutExports from layoutInstance/layoutWasmInstance
    // and forwards both into the assembly's layout engine options.
    const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES));
    const engine = createLayoutEngine({
      layoutExports: instance.exports,
      layoutInstance: instance,
      layoutWasmInstance: instance,
    });
    assert.deepEqual(layoutWith(engine), expected);
  }
  {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES));
    const engine = createRustLayout({
      layoutExports: instance.exports,
      layoutInstance: { exports: instance.exports, memory: instance.exports.memory },
      layoutWasmInstance: instance,
      memory: instance.exports.memory,
    });
    assert.deepEqual(layoutWith(engine), expected);
  }
});

test('M113 createLayoutEngine fails closed for invalid injected binding instead of using default wasm', () => {
  const real = freshExports();
  const bad = funcsOnly(real);
  delete bad.air_layout_set_tree;
  const engine = createLayoutEngine({ layoutCore: { exports: bad, memory: real.memory } });
  const { root, opts } = buildFixture();
  for (let pass = 0; pass < 2; pass += 1) {
    assert.throws(
      () => engine.layoutTree(root, opts),
      (err) => err instanceof RustLayoutError && err.code === 'AIR_LAYOUT_WASM_INCOMPLETE',
    );
  }
  engine.dispose();
});

test('M113 getCapabilities surfaces cached ABI/capability validation failures', () => {
  {
    const real = freshExports();
    const engine = createRustLayout({
      layoutExports: { exports: { ...funcsOnly(real), air_layout_abi_version: () => 3 }, memory: real.memory },
    });
    const before = engine.getCapabilities();
    assert.equal(before.wasm.available, false);
    assert.equal(before.wasm.injected, true);
    assert.equal(before.wasm.error.code, 'AIR_LAYOUT_ABI_VERSION');
    assert.deepEqual(before.wasm.missingExports, []);
    expectLayoutError(engine, 'AIR_LAYOUT_ABI_VERSION');
    const after = engine.getCapabilities();
    assert.equal(after.wasm.available, false);
    assert.equal(after.wasm.error.code, 'AIR_LAYOUT_ABI_VERSION');
  }
  {
    const real = freshExports();
    const engine = createRustLayout({
      layoutExports: { exports: withCore(funcsOnly(real), () => 6, () => 0x02), memory: real.memory },
    });
    expectLayoutError(engine, 'AIR_LAYOUT_CORE_ABI_VERSION');
    const caps = engine.getCapabilities();
    assert.equal(caps.wasm.available, false);
    assert.equal(caps.wasm.error.code, 'AIR_LAYOUT_CORE_ABI_VERSION');
    assert.deepEqual(caps.wasm.missingExports, []);
  }
  {
    const real = freshExports();
    const engine = createRustLayout({
      layoutExports: { exports: withCore(funcsOnly(real), () => 5, undefined), memory: real.memory },
    });
    expectLayoutError(engine, 'AIR_LAYOUT_CORE_EXPORTS_INCOMPLETE');
    const caps = engine.getCapabilities();
    assert.equal(caps.wasm.available, false);
    assert.equal(caps.wasm.error.code, 'AIR_LAYOUT_CORE_EXPORTS_INCOMPLETE');
  }
  {
    const real = freshExports();
    const engine = createRustLayout({
      layoutExports: { exports: withCore(funcsOnly(real), () => 5, () => 0x0c), memory: real.memory },
    });
    expectLayoutError(engine, 'AIR_LAYOUT_CAPABILITY_MISSING');
    const caps = engine.getCapabilities();
    assert.equal(caps.wasm.available, false);
    assert.equal(caps.wasm.error.code, 'AIR_LAYOUT_CAPABILITY_MISSING');
  }
  {
    const real = freshExports();
    const engine = createRustLayout({
      layoutExports: {
        exports: withCore(funcsOnly(real), () => 5, () => 0x02),
        memory: real.memory,
        capabilities: 0x06,
      },
    });
    expectLayoutError(engine, 'AIR_LAYOUT_CAPABILITY_INVALID');
    const caps = engine.getCapabilities();
    assert.equal(caps.wasm.available, false);
    assert.equal(caps.wasm.error.code, 'AIR_LAYOUT_CAPABILITY_INVALID');
  }
});

test('M376/M606 layout accepts core ABI v5 (caps 0x7ffffffe) and rejects retired ABI 1-4 and unknown bits', () => {
  const real = freshExports();
  const funcs = funcsOnly(real);
  const v5 = createRustLayout({
    layoutExports: { exports: withCore(funcs, () => 5, () => 0x7ffffffe), memory: real.memory },
  });
  const caps = v5.getCapabilities();
  assert.equal(caps.wasm.available, true);
  v5.dispose();
  // S6-5d: ABI 1..4 acceptance branches are retired; every legacy version fails closed.
  for (const legacy of [1, 2, 3, 4]) {
    expectLayoutError(
      createRustLayout({ layoutExports: { exports: withCore(funcs, () => legacy, () => 0x7ffffffe), memory: real.memory } }),
      'AIR_LAYOUT_CORE_ABI_VERSION',
      (err) => err.details.actual === legacy,
    );
  }
  // v5 rejects any bit outside the known mask 0x7ffffffe (bit 0 and bit 31).
  expectLayoutError(
    createRustLayout({ layoutExports: { exports: withCore(funcs, () => 5, () => 0x80000002), memory: real.memory } }),
    'AIR_LAYOUT_CAPABILITY_INVALID',
    (err) => err.details.unknownBits === 0x80000000,
  );
  expectLayoutError(
    createRustLayout({ layoutExports: { exports: withCore(funcs, () => 5, () => 0x7fffffff), memory: real.memory } }),
    'AIR_LAYOUT_CAPABILITY_INVALID',
    (err) => err.details.mask === 0x7fffffff,
  );
});
