import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createAir1RuntimeAssembly } from './helpers.mjs';
import { createAir1RuntimeAssembly as createRealAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { STYLE_KERNEL_RESOLVER_ERROR, StyleKernelResolverError } from '../../src/air-style/kernel-common.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import {
  assertClose,
  colorMatches,
  createFakePlatform,
  createMockGL2,
  decodeDrawInstances,
  decodeNewInstances,
  emitResize,
  readFontShaperWasm,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const CORE_WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
let unifiedCoreCache = null;
function unifiedCore() {
  if (unifiedCoreCache === null) unifiedCoreCache = loadCoreWasm({ wasmBytes: CORE_WASM_BYTES, abi: 5 });
  return unifiedCoreCache;
}

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.viewport || { width: 300, height: 200, dpr: 1 },
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: options.html === undefined ? '' : options.html,
    cssTexts: options.cssTexts,
    layoutOptions: options.layoutOptions,
    composite: options.composite,
  });
  return { gl, platform, handle };
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // Ignore cleanup errors in tests that already asserted.
  }
}

function boxByColor(instances, rgb) {
  return instances.find((instance) => instance.params[0] === RENDER_KIND.BOX && colorMatches(instance.color, rgb, 0.02));
}

test('block margin: 0 auto centers a fixed-width child through the real resolver and layout', async () => {
  const { gl, handle } = build({
    html: '<div class="c"></div>',
    cssTexts: ['.c { width: 80px; height: 20px; margin: 0 auto; background: #ff0000; }'],
  });
  try {
    await handle.ready;
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const box = boxByColor(decodeDrawInstances(gl), [1, 0, 0, 1]);
    assert.ok(box);
    assertClose(assert, box.posSize[0], 110, 1e-4, 'centered x inside 300px viewport');
    assertClose(assert, box.posSize[1], 0);
    assertClose(assert, box.posSize[2], 80);
    assertClose(assert, box.posSize[3], 20);
  } finally {
    closeHandle(handle);
  }
});

test('single-sided block auto margins and width:auto follow CSS resolution', async () => {
  const cases = [
    ['.c { width: 80px; height: 20px; margin-left: auto; background: #ff0000; }', 220, 80],
    ['.c { width: 80px; height: 20px; margin-right: auto; background: #ff0000; }', 0, 80],
    ['.c { height: 20px; margin: 0 auto; background: #ff0000; }', 0, 300],
  ];
  for (const [css, expectedX, expectedW] of cases) {
    const { gl, handle } = build({ html: '<div class="c"></div>', cssTexts: [css] });
    try {
      await handle.ready;
      assert.equal(handle.renderFrame(10).rendered, true);
      const box = boxByColor(decodeDrawInstances(gl), [1, 0, 0, 1]);
      assert.ok(box, css);
      assertClose(assert, box.posSize[0], expectedX, 1e-4, `${css} x`);
      assertClose(assert, box.posSize[2], expectedW, 1e-4, `${css} width`);
    } finally {
      closeHandle(handle);
    }
  }
});

test('flex row and column auto margins absorb free space on the main axis', async () => {
  {
    const { gl, handle } = build({
      html: '<div class="f"><div class="a"></div><div class="b"></div></div>',
      cssTexts: [
        '.f { display: flex; width: 300px; }',
        '.a { width: 50px; height: 10px; background: #ff0000; }',
        '.b { width: 50px; height: 10px; margin-left: auto; background: #00ff00; }',
      ],
    });
    try {
      await handle.ready;
      assert.equal(handle.renderFrame(10).rendered, true);
      const instances = decodeDrawInstances(gl);
      const a = boxByColor(instances, [1, 0, 0, 1]);
      const b = boxByColor(instances, [0, 1, 0, 1]);
      assertClose(assert, a.posSize[0], 0);
      assertClose(assert, b.posSize[0], 250, 1e-4, 'margin-left:auto pushes b to the end');
    } finally {
      closeHandle(handle);
    }
  }
  {
    const { gl, handle } = build({
      html: '<div class="f"><div class="a"></div><div class="b"></div></div>',
      cssTexts: [
        '.f { display: flex; width: 300px; }',
        '.a { width: 50px; height: 10px; margin-left: auto; background: #ff0000; }',
        '.b { width: 50px; height: 10px; margin-right: auto; background: #00ff00; }',
      ],
    });
    try {
      await handle.ready;
      assert.equal(handle.renderFrame(10).rendered, true);
      const instances = decodeDrawInstances(gl);
      const a = boxByColor(instances, [1, 0, 0, 1]);
      const b = boxByColor(instances, [0, 1, 0, 1]);
      assertClose(assert, a.posSize[0], 100, 1e-4, 'two auto margins split free space evenly');
      assertClose(assert, b.posSize[0], 150, 1e-4);
    } finally {
      closeHandle(handle);
    }
  }
  {
    const { gl, handle } = build({
      viewport: { width: 200, height: 300, dpr: 1 },
      html: '<div class="f"><div class="a"></div><div class="b"></div></div>',
      cssTexts: [
        '.f { display: flex; flex-direction: column; width: 100px; height: 200px; }',
        '.a { height: 30px; background: #ff0000; }',
        '.b { height: 30px; margin-top: auto; background: #00ff00; }',
      ],
    });
    try {
      await handle.ready;
      assert.equal(handle.renderFrame(10).rendered, true);
      const instances = decodeDrawInstances(gl);
      const a = boxByColor(instances, [1, 0, 0, 1]);
      const b = boxByColor(instances, [0, 1, 0, 1]);
      assertClose(assert, a.posSize[1], 0);
      assertClose(assert, b.posSize[1], 170, 1e-4, 'margin-top:auto pushes b to the bottom');
    } finally {
      closeHandle(handle);
    }
  }
});

test('grid item auto margins center inside its grid area', async () => {
  const { gl, handle } = build({
    html: '<div class="g"><div class="item"></div></div>',
    cssTexts: [
      '.g { display: grid; width: 300px; grid-template-columns: 1fr; }',
      '.item { width: 80px; height: 20px; margin: 0 auto; background: #ff0000; }',
    ],
  });
  try {
    await handle.ready;
    assert.equal(handle.renderFrame(10).rendered, true);
    const item = boxByColor(decodeDrawInstances(gl), [1, 0, 0, 1]);
    assert.ok(item);
    assertClose(assert, item.posSize[0], 110, 1e-4, 'grid auto margins center the 80px item in a 1fr 300px cell');
    assertClose(assert, item.posSize[2], 80);
  } finally {
    closeHandle(handle);
  }
});

test('absolute box auto margins center on both axes inside the containing block', async () => {
  const { gl, handle } = build({
    html: '<div class="p"><div class="a"></div></div>',
    cssTexts: [
      '.p { position: relative; width: 200px; height: 100px; }',
      '.a { position: absolute; left: 0; right: 0; top: 0; bottom: 0; width: 80px; height: 40px; margin: auto; background: #0000ff; }',
    ],
  });
  try {
    await handle.ready;
    assert.equal(handle.renderFrame(10).rendered, true);
    const box = boxByColor(decodeDrawInstances(gl), [0, 0, 1, 1]);
    assert.ok(box);
    assertClose(assert, box.posSize[0], 60, 1e-4);
    assertClose(assert, box.posSize[1], 30, 1e-4);
    assertClose(assert, box.posSize[2], 80);
    assertClose(assert, box.posSize[3], 40);
  } finally {
    closeHandle(handle);
  }
});

test('inline style and var() auto margins resolve through the real resolver', async () => {
  {
    const { gl, handle } = build({
      html: '<div class="c" style="margin: 0 auto; background: #ff0000"></div>',
      cssTexts: ['.c { width: 80px; height: 20px; }'],
    });
    try {
      await handle.ready;
      assert.equal(handle.renderFrame(10).rendered, true);
      const box = boxByColor(decodeDrawInstances(gl), [1, 0, 0, 1]);
      assertClose(assert, box.posSize[0], 110, 1e-4, 'inline margin centers');
    } finally {
      closeHandle(handle);
    }
  }
  {
    const { gl, handle } = build({
      html: '<div class="c"></div>',
      cssTexts: [
        '.c { width: 80px; height: 20px; --m: 0 auto; margin: var(--m); background: #ff0000; }',
      ],
    });
    try {
      await handle.ready;
      assert.equal(handle.renderFrame(10).rendered, true);
      const box = boxByColor(decodeDrawInstances(gl), [1, 0, 0, 1]);
      assertClose(assert, box.posSize[0], 110, 1e-4, 'var() margin shorthand centers');
    } finally {
      closeHandle(handle);
    }
  }
});

test('explicit layoutOptions.getMarginAuto wins over the resolver adapter', async () => {
  const seen = [];
  const layoutOptions = {
    getMarginAuto(node) {
      seen.push(node);
      return { left: true };
    },
  };
  const { gl, handle } = build({
    html: '<div class="c"></div>',
    cssTexts: ['.c { width: 80px; height: 20px; margin: 0 auto; background: #ff0000; }'],
    layoutOptions,
  });
  try {
    await handle.ready;
    assert.equal(handle.renderFrame(10).rendered, true);
    const box = boxByColor(decodeDrawInstances(gl), [1, 0, 0, 1]);
    assertClose(assert, box.posSize[0], 220, 1e-4, 'explicit left-only marker overrides resolver centering');
    assert.ok(seen.length >= 1, 'explicit hook consulted');
  } finally {
    closeHandle(handle);
  }
  {
    const { gl, handle } = build({
      html: '<div class="c"></div>',
      cssTexts: ['.c { width: 80px; height: 20px; margin: 0 auto; background: #ff0000; }'],
      layoutOptions: { getMarginAuto: () => 'right' },
    });
    try {
      await handle.ready;
      assert.equal(handle.renderFrame(10).rendered, true);
      const box = boxByColor(decodeDrawInstances(gl), [1, 0, 0, 1]);
      assertClose(assert, box.posSize[0], 0, 1e-4, 'explicit right-only marker wins');
    } finally {
      closeHandle(handle);
    }
  }
});

test('per-call getMarginAuto on direct layoutTree wins over resolver-backed hooks', async () => {
  const { handle } = build({
    html: '<div class="c"></div>',
    cssTexts: ['.c { width: 80px; height: 20px; margin: 0 auto; background: #ff0000; }'],
  });
  try {
    await handle.ready;
    const viewport = { width: 300, height: 200 };
    const getStyleRecord = (node) => handle.styleResolver.resolveNode(node, { viewport });
    const c = handle.doc.querySelector('.c');
    const resolverBox = handle.layoutEngine.layoutTree(handle.root, { viewport, getStyleRecord }).nodes.get(c);
    assert.equal(resolverBox.x, 110, 'resolver hook centers by default');
    const overridden = handle.layoutEngine.layoutTree(handle.root, {
      viewport,
      getStyleRecord,
      getMarginAuto: () => null,
    }).nodes.get(c);
    assert.equal(overridden.x, 0, 'per-call null marker disables auto margins');
    const leftOnly = handle.layoutEngine.layoutTree(handle.root, {
      viewport,
      getStyleRecord,
      getMarginAuto: () => ({ left: true }),
    }).nodes.get(c);
    assert.equal(leftOnly.x, 220, 'per-call marker wins over resolver hook');
  } finally {
    closeHandle(handle);
  }
});

test('resolver lacking getMarginAuto keeps zero-margin placement and throwing accessor fails closed', async () => {
  // The assembly's handle.styleResolver is a frozen kernel resolver view, so
  // the stub resolver cannot be injected onto it. The same layout contract is
  // exercised through layoutTree with the stub resolver-backed hooks:
  // createResolverLayoutHooks omits getMarginAuto when the resolver lacks the
  // accessor and propagates a typed AirAssemblyError when it throws.
  const { gl, handle } = build({
    html: '<div class="c"></div>',
    cssTexts: ['.c { width: 80px; height: 20px; margin: 0 auto; background: #ff0000; }'],
  });
  try {
    await handle.ready;
    const viewport = { width: 300, height: 200 };
    const getStyleRecord = (node) => handle.styleResolver.resolveNode(node, { viewport });
    const c = handle.doc.querySelector('.c');
    for (const accessor of [undefined, () => { throw new Error('margin boom'); }]) {
      let calls = 0;
      const stub = accessor === undefined ? {} : {
        getMarginAuto(node, options) {
          calls += 1;
          return accessor(node, options);
        },
      };
      const hooks = createResolverLayoutHooks(stub, { viewport });
      const forwardMarginAuto = (node) => (typeof hooks.getMarginAuto === 'function' ? hooks.getMarginAuto(node, viewport) : undefined);
      if (accessor === undefined) {
        assert.equal(hooks.getMarginAuto, undefined, 'missing accessor omits the margin-auto hook');
        const result = handle.layoutEngine.layoutTree(handle.root, { viewport, getStyleRecord, getMarginAuto: forwardMarginAuto });
        assert.equal(result.nodes.get(c).x, 0, 'missing accessor keeps zero-margin placement');
      } else {
        const checkError = (err) => {
          assert.equal(err.name, 'AirAssemblyError');
          assert.equal(err.code, AIR_ASSEMBLY_ERROR.LAYOUT_WASM_FAILED);
          assert.equal(err.details?.operation, 'getMarginAuto');
          assert.ok(err.cause instanceof Error);
          assert.equal(err.cause.message, 'margin boom');
          return true;
        };
        assert.throws(() => hooks.getMarginAuto(c, viewport), checkError);
        assert.throws(() => handle.layoutEngine.layoutTree(handle.root, { viewport, getStyleRecord, getMarginAuto: forwardMarginAuto }), checkError);
        assert.ok(calls >= 2, 'margin hook was invoked rather than skipped');
      }
    }
    // The assembly's own resolver-backed path still centers the box.
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const box = boxByColor(decodeDrawInstances(gl), [1, 0, 0, 1]);
    assertClose(assert, box.posSize[0], 110, 1e-4);
  } finally {
    closeHandle(handle);
  }
});

test('viewport resize re-resolves margin auto with the new viewport width', async () => {
  const { gl, platform, handle } = build({
    viewport: { width: 300, height: 400, dpr: 1 },
    html: '<div class="c"></div>',
    cssTexts: ['.c { width: 80px; height: 20px; margin: 0 auto; background: #ff0000; }'],
  });
  try {
    await handle.ready;
    // Spy on the resolver accessor through a delegating resolver wrapper:
    // the kernel resolver view is frozen, so a proxy object forwards to it and
    // records the viewport widths the layout hooks request.
    const resolver = handle.styleResolver;
    const seenWidths = [];
    const spyResolver = {
      getMarginAuto(node, options) {
        if (options && options.viewport) seenWidths.push(options.viewport.width);
        return resolver.getMarginAuto(node, options);
      },
    };
    const hooks = createResolverLayoutHooks(spyResolver, { viewport: { width: 300, height: 400 } });
    const viewport = { width: 300, height: 400 };
    const getStyleRecord = (node) => handle.styleResolver.resolveNode(node, { viewport });
    const c = handle.doc.querySelector('.c');
    const first = handle.layoutEngine.layoutTree(handle.root, {
      viewport,
      getStyleRecord,
      getMarginAuto: (node) => hooks.getMarginAuto(node, viewport),
    });
    assert.equal(first.nodes.get(c).x, 110, 'centered inside the 300px viewport');
    assert.ok(seenWidths.includes(300), 'initial viewport width passed to resolver hook');

    assert.equal(handle.renderFrame(10).rendered, true);
    let box = boxByColor(decodeDrawInstances(gl), [1, 0, 0, 1]);
    assertClose(assert, box.posSize[0], 110, 1e-4);
    const drawCursor = gl.state.draws.length;
    emitResize(platform, { width: 500, height: 400, dpr: 1 });
    assert.equal(handle.renderFrame(20).rendered, true);
    box = boxByColor(decodeNewInstances(gl, drawCursor), [1, 0, 0, 1]);
    assertClose(assert, box.posSize[0], 210, 1e-4, 'centered x after viewport widens to 500');

    const widened = { width: 500, height: 400 };
    const second = handle.layoutEngine.layoutTree(handle.root, {
      viewport: widened,
      getStyleRecord: (node) => handle.styleResolver.resolveNode(node, { viewport: widened }),
      getMarginAuto: (node) => hooks.getMarginAuto(node, widened),
    });
    assert.equal(second.nodes.get(c).x, 210, 'resized layout re-resolves margin auto against 500px');
    assert.ok(seenWidths.includes(500), 'resized viewport width passed to resolver hook');
  } finally {
    closeHandle(handle);
  }
});

test('createResolverLayoutHooks exposes new hooks only for supported resolver accessors and forwards viewport', () => {
  const legacy = createResolverLayoutHooks({}, {});
  assert.equal(legacy.getMarginAuto, undefined);
  assert.equal(legacy.getPseudoStyle, undefined);
  assert.equal(legacy.getPseudoContent, undefined);
  assert.equal(legacy.getGridStyle({ nodeType: 1 }), null);

  const calls = [];
  const resolver = {
    getMarginAuto(node, options) {
      calls.push(['margin', node.id, options && options.viewport ? options.viewport.width : null]);
      return node.id === 'center' ? { left: true, right: true } : null;
    },
    resolvePseudo(node, pseudo, options) {
      calls.push(['pseudo', node.id, pseudo, options && options.viewport ? options.viewport.width : null]);
      return node.id === 'card' ? { pseudoOf: node.id, pseudo } : null;
    },
    getPseudoContent(node, pseudo, options) {
      calls.push(['content', node.id, pseudo, options && options.viewport ? options.viewport.width : null]);
      return { kind: 'string', raw: '"A"', text: 'A', unsupported: [] };
    },
  };
  const hooks = createResolverLayoutHooks(resolver, { viewport: { width: 100, height: 80 } });
  assert.equal(typeof hooks.getMarginAuto, 'function');
  assert.equal(typeof hooks.getPseudoStyle, 'function');
  assert.equal(typeof hooks.getPseudoContent, 'function');
  assert.deepEqual(hooks.getMarginAuto({ id: 'center' }, { width: 640, height: 480 }), { left: true, right: true });
  assert.equal(hooks.getMarginAuto({ id: 'none' }, { width: 640, height: 480 }), null);
  assert.equal(hooks.getMarginAuto(null, { width: 640, height: 480 }), undefined);
  assert.deepEqual(hooks.getPseudoStyle({ id: 'card' }, '::before', { width: 640, height: 480 }), {
    pseudoOf: 'card',
    pseudo: '::before',
  });
  assert.equal(hooks.getPseudoStyle({ id: 'plain' }, '::before', { width: 640, height: 480 }), null);
  assert.equal(hooks.getPseudoStyle({ id: 'card' }, '::marker', { width: 640, height: 480 }), null);
  assert.equal(hooks.getPseudoContent({ id: 'card' }, '::before', { width: 640, height: 480 }), '"A"');
  assert.deepEqual(calls, [
    ['margin', 'center', 640],
    ['margin', 'none', 640],
    ['pseudo', 'card', '::before', 640],
    ['pseudo', 'plain', '::before', 640],
    ['content', 'card', '::before', 640],
  ]);

  let marginCalls = 0;
  let pseudoStyleCalls = 0;
  let pseudoContentCalls = 0;
  const throwing = createResolverLayoutHooks({
    getMarginAuto() { marginCalls += 1; throw new Error('boom'); },
    resolvePseudo() { pseudoStyleCalls += 1; throw new Error('boom'); },
    getPseudoContent() { pseudoContentCalls += 1; throw new Error('boom'); },
  });
  const expectBoom = (operation) => (err) => {
    assert.equal(err.name, 'AirAssemblyError');
    assert.equal(err.code, AIR_ASSEMBLY_ERROR.LAYOUT_WASM_FAILED);
    assert.equal(err.details?.operation, operation);
    assert.ok(err.cause instanceof Error);
    assert.equal(err.cause.message, 'boom');
    return true;
  };
  assert.throws(() => throwing.getMarginAuto({ id: 'x' }, { width: 10, height: 10 }), expectBoom('getMarginAuto'));
  assert.throws(() => throwing.getPseudoStyle({ id: 'x' }, '::before', { width: 10, height: 10 }), expectBoom('getPseudoStyle'));
  assert.throws(() => throwing.getPseudoContent({ id: 'x' }, '::before', { width: 10, height: 10 }), expectBoom('getPseudoContent'));
  assert.equal(marginCalls, 1, 'throwing margin accessor is not retried or swallowed');
  assert.equal(pseudoStyleCalls, 1, 'throwing pseudo style accessor is not retried or swallowed');
  assert.equal(pseudoContentCalls, 1, 'throwing pseudo content accessor is not retried or swallowed');
});

test('getMarginAuto hook routes synthetic pseudo nodes to the origin pseudo side record', () => {
  const origin = { id: 'card', nodeType: 1 };
  const pseudoNode = { nodeType: 1, tag: '::before', pseudo: '::before', pseudoOf: origin };
  const calls = [];
  let resolved = false;
  const resolver = {
    getMarginAuto(node, pseudoOrOptions) {
      calls.push([node.id, pseudoOrOptions]);
      if (typeof pseudoOrOptions === 'string') return resolved ? { left: true, right: true } : null;
      return null;
    },
    resolvePseudo(node, pseudo) {
      calls.push(['resolve', node.id, pseudo]);
      resolved = true;
      return { node };
    },
  };
  const hooks = createResolverLayoutHooks(resolver, { viewport: { width: 200, height: 100 } });
  const value = hooks.getMarginAuto(pseudoNode, { width: 300, height: 200 });
  assert.deepEqual(value, { left: true, right: true });
  assert.deepEqual(calls, [
    ['card', '::before'],
    ['resolve', 'card', '::before'],
    ['card', '::before'],
  ]);
  const resolvedAgain = hooks.getMarginAuto(pseudoNode, { width: 300, height: 200 });
  assert.deepEqual(resolvedAgain, { left: true, right: true });
  assert.equal(calls.length, 4, 'cached pseudo side record avoids repeated resolve');
});

test('buildLayoutCallContext injects margin/pseudo hooks with explicit-hook precedence', () => {
  const hooks = {
    getGridStyle: () => null,
    getFlexBasis: () => undefined,
    getRootFontSize: () => 16,
    getMarginAuto: (node, viewport) => ({ left: node.id === 'x' && viewport.width === 320, right: false, top: false, bottom: false }),
    getPseudoStyle: (node, pseudo, viewport) => ({ node: node.id, pseudo, width: viewport.width }),
    getPseudoContent: () => '"A"',
  };
  const injected = buildLayoutCallContext({ viewport: { width: 320, height: 200 } }, hooks, {});
  assert.equal(typeof injected.getMarginAuto, 'function');
  assert.equal(typeof injected.getPseudoStyle, 'function');
  assert.equal(typeof injected.getPseudoContent, 'function');
  assert.equal(injected.getMarginAuto({ id: 'x' }).left, true);
  assert.deepEqual(injected.getPseudoStyle({ id: 'card' }, '::before'), { node: 'card', pseudo: '::before', width: 320 });
  assert.equal(injected.getPseudoContent({ id: 'card' }, '::before'), '"A"');

  const userMargin = () => 'left';
  const userBox = () => null;
  const withUser = buildLayoutCallContext({ viewport: { width: 320, height: 200 } }, hooks, {
    getMarginAuto: userMargin,
    getPseudoBox: userBox,
  });
  assert.equal(withUser.getMarginAuto, undefined, 'user layoutOptions getMarginAuto wins');
  assert.equal(withUser.getPseudoStyle, undefined, 'user getPseudoBox suppresses resolver pseudo style');
  assert.equal(withUser.getPseudoContent, undefined, 'explicit caller pseudo style suppresses resolver content too');

  const callPseudoStyle = () => null;
  const withCall = buildLayoutCallContext({
    viewport: { width: 320, height: 200 },
    getMarginAuto: () => null,
    getPseudoStyle: callPseudoStyle,
  }, hooks, {});
  assert.equal(withCall.getMarginAuto(), null, 'call getMarginAuto kept');
  assert.equal(withCall.getPseudoStyle, callPseudoStyle, 'call getPseudoStyle kept');
  assert.equal(withCall.getPseudoContent, undefined, 'call pseudo style suppresses resolver content');

  const callContent = () => '"CUSTOM"';
  const withContent = buildLayoutCallContext({
    viewport: { width: 320, height: 200 },
    getPseudoContent: callContent,
  }, hooks, {});
  assert.equal(typeof withContent.getPseudoStyle, 'function', 'resolver style injected alongside caller content');
  assert.equal(withContent.getPseudoContent, callContent, 'caller content kept');

  const disabled = buildLayoutCallContext(
    { viewport: { width: 320, height: 200 } },
    hooks,
    {},
    null,
    { pseudoEnabled: false },
  );
  assert.equal(typeof disabled.getMarginAuto, 'function', 'margin auto stays active without pseudo rules');
  assert.equal(disabled.getPseudoStyle, undefined, 'pseudo style omitted when pseudoEnabled false');
  assert.equal(disabled.getPseudoContent, undefined, 'pseudo content omitted when pseudoEnabled false');

  const legacy = buildLayoutCallContext({ viewport: { width: 320, height: 200 } }, {
    getGridStyle: () => null,
    getFlexBasis: () => undefined,
    getRootFontSize: () => 16,
  }, {});
  assert.equal(legacy.getMarginAuto, undefined);
  assert.equal(legacy.getPseudoStyle, undefined);
  assert.equal(legacy.getPseudoContent, undefined);
});

test('CSB2: StyleKernelResolverError from a layout env hook propagates through the assembly layout engine instead of degrading to zero margins', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 300, height: 200, dpr: 1 } });
  const baked = bakeCssTextsToPrecompiledTable(['.c { width: 80px; height: 20px; margin: 0 auto; background: #ff0000; }']);
  const handle = createRealAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div class="c"></div>',
    precompiledRules: baked.bytes,
    unifiedCore: unifiedCore(),
  });
  try {
    await handle.ready;
    const viewport = { width: 300, height: 200 };
    const getStyleRecord = (node) => handle.styleResolver.resolveNode(node, { viewport });
    const kernelError = new StyleKernelResolverError(
      'kernel row unsupported',
      STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED,
      {},
    );
    assert.throws(
      () => handle.layoutEngine.layoutTree(handle.root, {
        viewport,
        getStyleRecord,
        getMarginAuto: () => { throw kernelError; },
      }),
      (err) => err instanceof StyleKernelResolverError
        && err.code === STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED,
      'kernel resolver error must not be swallowed into a zero-margin layout',
    );

    // The normal resolver-driven auto margin path still centers the box.
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const box = boxByColor(decodeDrawInstances(gl), [1, 0, 0, 1]);
    assertClose(assert, box.posSize[0], 110, 1e-4, 'resolver-driven auto margin still centers');
  } finally {
    closeHandle(handle);
  }
});
