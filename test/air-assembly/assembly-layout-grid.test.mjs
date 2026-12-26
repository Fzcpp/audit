import test from 'node:test';
import assert from 'node:assert/strict';

import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import {
  adaptGridStyleRecord,
  buildLayoutCallContext,
  createResolverLayoutHooks,
  serializeGridTrack,
  serializeGridTrackList,
} from '../../src/air-assembly/layout-options.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import {
  DISPLAY,
  STYLE_U32,
  UNIT,
  createStyleRecord,
  writeStyleF32,
  writeStyleU32,
} from '../../src/air-contracts/style-contract.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  buildTestTtf,
  decodeDrawInstances,
  decodeNewInstances,
  emitResize,
  colorMatches,
  assertClose,
} from './helpers.mjs';

const WASM = readFontShaperWasm();

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.platformViewport || { width: 800, height: 600, dpr: 1 },
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: options.html === undefined ? '' : options.html,
    cssTexts: options.cssTexts,
    layoutOptions: options.layoutOptions,
    viewport: options.viewport,
  });
  return { gl, platform, handle };
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

function px(value) {
  return { type: 'length', unit: 'px', value };
}

function boxByColor(instances, rgb) {
  return instances.find((instance) => instance.params[0] === 1 && colorMatches(instance.color, rgb, 0.02));
}

test('serializeGridTrack maps structured track shapes to air-layout CSS syntax', () => {
  assert.equal(serializeGridTrack(px(120)), '120px');
  assert.equal(serializeGridTrack({ type: 'length', unit: '%', value: 20 }), '20%');
  assert.equal(serializeGridTrack({ type: 'fr', value: 1.5 }), '1.5fr');
  assert.equal(serializeGridTrack({ type: 'auto' }), 'auto');
  assert.equal(serializeGridTrack({ type: 'min-content' }), 'min-content');
  assert.equal(serializeGridTrack({ type: 'max-content' }), 'max-content');
  assert.equal(
    serializeGridTrack({ type: 'minmax', min: px(120), max: { type: 'fr', value: 1 } }),
    'minmax(120px, 1fr)',
  );
  assert.equal(serializeGridTrack({ type: 'fit-content', value: px(80) }), 'fit-content(80px)');
  assert.equal(
    serializeGridTrack({ type: 'repeat', count: 3, tracks: [{ type: 'fr', value: 1 }, px(20)] }),
    'repeat(3, 1fr 20px)',
  );
  assert.equal(serializeGridTrack({ type: 'line-names', names: ['a', 'b'] }), '[a b]');
  assert.equal(serializeGridTrack({ type: 'unknown-track' }), 'auto');
  assert.equal(serializeGridTrack(null), 'auto');
  assert.equal(serializeGridTrack({ type: 'fr', value: -1 }), 'auto');
});

test('serializeGridTrackList joins tracks, keeps auto-repeat bodies and tolerates invalid input', () => {
  assert.equal(
    serializeGridTrackList([
      { type: 'repeat', count: 'auto-fill', tracks: [{ type: 'minmax', min: px(140), max: { type: 'fr', value: 1 } }] },
      { type: 'line-names', names: ['tail'] },
    ]),
    'repeat(auto-fill, minmax(140px, 1fr)) [tail]',
  );
  assert.equal(serializeGridTrackList([]), '');
  assert.equal(serializeGridTrackList(null), '');
  assert.equal(
    serializeGridTrack({ type: 'repeat', count: 'auto-fit', tracks: [px(10), { type: 'line-names', names: ['x'] }] }),
    'repeat(auto-fit, 10px [x])',
  );
  assert.equal(serializeGridTrack({ type: 'repeat', count: 0, tracks: [px(10)] }), 'auto');
  assert.equal(serializeGridTrack({ type: 'line-names', names: [] }), '');
});

test('serializeGridTrack evaluates calc() tracks without percent and degrades percent calc to auto', () => {
  const context = {
    getCalcContext: () => ({ parentFontSize: 16, rootFontSize: 20, viewport: { width: 400, height: 300 } }),
  };
  const calcTrack = (expression) => ({ type: 'length', unit: 'calc', value: 0, expression });
  assert.equal(serializeGridTrack(calcTrack('calc(50px + 50px)'), context), '100px');
  assert.equal(serializeGridTrack(calcTrack('calc(2rem + 10px)'), context), '50px');
  assert.equal(serializeGridTrack(calcTrack('calc(2em + 10px)'), context), '42px');
  assert.equal(serializeGridTrack(calcTrack('calc(100% - 20px)'), context), 'auto');
  assert.equal(serializeGridTrack(calcTrack('calc(50px + 50px)'), null), 'auto');
  assert.equal(serializeGridTrack(calcTrack('calc(bad + 1px)'), context), 'auto');
  let calls = 0;
  const memoContext = { getCalcContext: () => { calls += 1; return { parentFontSize: 16, rootFontSize: 16, viewport: { width: 100, height: 100 } }; } };
  serializeGridTrackList([calcTrack('calc(10px + 10px)'), calcTrack('calc(5px + 5px)')], memoContext);
  assert.equal(calls, 1, 'calc context is resolved once per serialization context');
});

test('adaptGridStyleRecord maps the full structured resolver side table to raw declarations', () => {
  const structured = {
    templateColumns: [px(100), { type: 'fr', value: 1 }],
    templateRows: [{ type: 'auto' }],
    autoRows: [px(40)],
    autoColumns: [px(60)],
    autoFlow: 'column dense',
    columnGap: 16,
    rowGap: 12,
    justifyItems: 'center',
    alignItems: 'end',
    alignSelf: 'start',
    justifySelf: 'right',
    columnStart: '2',
    columnEnd: 'span 2',
    rowStart: 'auto',
    rowEnd: '-1',
  };
  assert.deepEqual(adaptGridStyleRecord(structured), {
    gridTemplateColumns: '100px 1fr',
    gridTemplateRows: 'auto',
    gridAutoColumns: '60px',
    gridAutoRows: '40px',
    gridAutoFlow: 'column dense',
    columnGap: 16,
    rowGap: 12,
    justifyItems: 'center',
    alignItems: 'end',
    alignSelf: 'start',
    justifySelf: 'right',
    gridColumnStart: '2',
    gridColumnEnd: 'span 2',
    gridRowStart: 'auto',
    gridRowEnd: '-1',
  });
  assert.equal(adaptGridStyleRecord(null), null);
  assert.equal(adaptGridStyleRecord([]), null);
  assert.equal(adaptGridStyleRecord('grid'), null);
  const minimal = adaptGridStyleRecord({ templateColumns: [], templateRows: [] });
  assert.deepEqual(minimal, { gridTemplateColumns: '', gridTemplateRows: '' });
});

test('createResolverLayoutHooks lazily resolves unresolved nodes and caches adapted records', () => {
  const node = { nodeType: 1, tagName: 'DIV' };
  const structured = { ...adaptDefaults(), templateColumns: [px(100), { type: 'fr', value: 1 }] };
  let resolved = false;
  let resolveCalls = 0;
  const resolver = {
    getGridStyle(target) {
      return target === node && resolved ? structured : null;
    },
    resolveNode(target, options) {
      resolveCalls += 1;
      assert.equal(target, node);
      assert.equal(options.viewport.width, 320);
      resolved = true;
      return null;
    },
    getRootFontSize(target, options) {
      assert.equal(target, node);
      assert.equal(options.viewport.width, 320);
      return 24;
    },
  };
  const hooks = createResolverLayoutHooks(resolver, { viewport: { width: 320, height: 200 } });
  const first = hooks.getGridStyle(node, { width: 320, height: 200 });
  assert.equal(resolveCalls, 1, 'unresolved node resolved lazily once');
  assert.equal(first.gridTemplateColumns, '100px 1fr');
  const second = hooks.getGridStyle(node, { width: 320, height: 200 });
  assert.equal(second, first, 'adapted record cached by structured record identity');
  assert.equal(hooks.getRootFontSize(node, { width: 320, height: 200 }), 24);
  assert.equal(hooks.getFlexBasis(node, { width: 320, height: 200 }), undefined);
});

test('createResolverLayoutHooks handles missing resolver accessors and throwing accessors safely', () => {
  const emptyHooks = createResolverLayoutHooks({}, {});
  assert.equal(emptyHooks.getGridStyle({ nodeType: 1 }), null);
  assert.equal(emptyHooks.getRootFontSize({ nodeType: 1 }), undefined);
  assert.equal(emptyHooks.getFlexBasis({ nodeType: 1 }), undefined);
  const throwing = {
    getGridStyle() { throw new Error('boom'); },
    resolveNode() { throw new Error('boom'); },
    getRootFontSize() { throw new Error('boom'); },
    getFlexBasis() { throw new Error('boom'); },
  };
  const hooks = createResolverLayoutHooks(throwing, {});
  assert.equal(hooks.getGridStyle({ nodeType: 1 }, { width: 10, height: 10 }), null);
  assert.equal(hooks.getRootFontSize({ nodeType: 1 }), undefined);
  assert.equal(hooks.getFlexBasis({ nodeType: 1 }), undefined);
});

function adaptDefaults(overrides = {}) {
  return {
    templateColumns: [],
    templateRows: [],
    autoRows: [{ type: 'auto' }],
    autoColumns: [{ type: 'auto' }],
    autoFlow: 'row',
    columnGap: 0,
    rowGap: 0,
    justifyItems: 'normal',
    alignItems: 'normal',
    alignSelf: 'auto',
    justifySelf: 'auto',
    columnStart: 'auto',
    columnEnd: 'auto',
    rowStart: 'auto',
    rowEnd: 'auto',
    ...overrides,
  };
}

test('createResolverLayoutHooks forwards flex-basis and root font-size to the resolver', () => {
  const seen = [];
  const resolver = {
    getFlexBasis(node, options) {
      seen.push(['flex', node.id, options.viewport.width]);
      return node.id === 'a' ? 90 : 'auto';
    },
    getRootFontSize(node, options) {
      seen.push(['root', node.id, options.viewport.width]);
      return 18;
    },
  };
  const hooks = createResolverLayoutHooks(resolver, { viewport: { width: 100, height: 100 } });
  const viewport = { width: 640, height: 480 };
  assert.equal(hooks.getFlexBasis({ id: 'a' }, viewport), 90);
  assert.equal(hooks.getFlexBasis({ id: 'b' }, viewport), 'auto');
  assert.equal(hooks.getRootFontSize({ id: 'root' }, viewport), 18);
  assert.deepEqual(seen, [
    ['flex', 'a', 640],
    ['flex', 'b', 640],
    ['root', 'root', 640],
  ]);
});

test('buildLayoutCallContext injects resolver hooks only when caller and layoutOptions omit them', () => {
  const calls = [];
  const hooks = {
    getGridStyle: (node, viewport) => { calls.push(['grid', node.id, viewport.width]); return { gridTemplateColumns: '1fr' }; },
    getFlexBasis: (node, viewport) => { calls.push(['flex', node.id, viewport.width]); return 12; },
    getRootFontSize: (node, viewport) => { calls.push(['root', node.id, viewport.width]); return 22; },
  };
  const injected = buildLayoutCallContext({ viewport: { width: 300, height: 200 } }, hooks, {}, { width: 800, height: 600 });
  assert.equal(typeof injected.getGridStyle, 'function');
  assert.equal(typeof injected.getFlexBasis, 'function');
  assert.equal(typeof injected.getRootFontSize, 'function');
  assert.deepEqual(injected.getGridStyle({ id: 'g' }), { gridTemplateColumns: '1fr' });
  assert.equal(injected.getFlexBasis({ id: 'f' }), 12);
  assert.equal(injected.getRootFontSize({ id: 'r' }), 22);
  assert.deepEqual(calls.map((entry) => entry[2]), [300, 300, 300]);

  const userGrid = () => ({ gridTemplateColumns: '10px' });
  const userRoot = () => 30;
  const withUser = buildLayoutCallContext({ viewport: { width: 300, height: 200 } }, hooks, {
    getGridStyle: userGrid,
    getRootFontSize: userRoot,
  });
  assert.equal(withUser.getGridStyle, undefined, 'user layoutOptions hook left to engine default');
  assert.equal(withUser.getRootFontSize, undefined, 'user layoutOptions getRootFontSize wins');
  assert.equal(typeof withUser.getFlexBasis, 'function');

  const withRootSize = buildLayoutCallContext({ viewport: { width: 300, height: 200 } }, hooks, { rootFontSize: 10 });
  assert.equal(withRootSize.getRootFontSize, undefined, 'explicit rootFontSize suppresses resolver hook');

  const callGrid = () => ({ gridTemplateColumns: '5px' });
  const callRoot = () => 40;
  const withCall = buildLayoutCallContext(
    { viewport: { width: 300, height: 200 }, getGridStyle: callGrid, getRootFontSize: callRoot },
    hooks,
    {},
  );
  assert.equal(withCall.getGridStyle, callGrid);
  assert.equal(withCall.getRootFontSize, callRoot);

  const fallback = buildLayoutCallContext({}, hooks, {}, { width: 1024, height: 768 });
  fallback.getRootFontSize({ id: 'x' });
  assert.equal(calls[calls.length - 1][2], 1024, 'fallback viewport used when call context omits viewport');
});

function makeLen(slotBase, spec) {
  const unit = spec && typeof spec === 'object' && spec.unit === 'rem' ? UNIT.REM : UNIT.PX;
  const value = spec && typeof spec === 'object' ? spec.value : spec;
  return { unit, value };
}

function makeStyleRecord(spec = {}) {
  const record = createStyleRecord();
  writeStyleU32(record, STYLE_U32.DISPLAY, spec.display === 'flex' ? DISPLAY.FLEX : DISPLAY.BLOCK);
  for (const key of ['WIDTH', 'HEIGHT']) {
    const value = key === 'WIDTH' ? spec.width : spec.height;
    if (value === undefined) continue;
    const len = makeLen(STYLE_U32[`${key}_U`], value);
    writeStyleU32(record, STYLE_U32[`${key}_U`], len.unit);
    writeStyleF32(record, STYLE_U32[`${key}_U`] + 1, len.value);
  }
  return record;
}

function el(spec, children = []) {
  return { tag: 'DIV', children, record: makeStyleRecord(spec) };
}

function getStyleRecord(node) {
  return node && node.record ? node.record : null;
}

test('resolver-backed root font size hook and flex-basis hook drive air-layout', () => {
  const child = el({ width: { unit: 'rem', value: 2 }, height: 10 });
  const flexChild = el({ width: 10, height: 10 });
  const root = el({ width: 400, height: 100, display: 'flex' }, [child, flexChild]);
  const hooks = createResolverLayoutHooks({
    getRootFontSize: () => 24,
    getFlexBasis: (node) => (node === flexChild ? 80 : undefined),
  });
  const engine = createLayoutEngine({});
  const callContext = buildLayoutCallContext({ viewport: { width: 400, height: 200 }, getStyleRecord }, hooks, {});
  const result = engine.layoutTree(root, callContext);
  assert.equal(result.nodes.get(child).w, 48, '2rem resolves against resolver root font size 24');
  assert.equal(result.nodes.get(flexChild).w, 80, 'flex-basis hook overrides width');
});

test('assembly renders CSS grid columns, gaps and auto rows through the resolver adapter', () => {
  const { gl, handle } = build({
    html: '<div class="g"><div class="a"></div><div class="b"></div><div class="c"></div></div>',
    cssTexts: [
      '.g { display: grid; width: 300px; grid-template-columns: 100px 1fr; column-gap: 10px; row-gap: 4px; }',
      '.a { height: 20px; background: #ff0000; }',
      '.b { height: 20px; background: #00ff00; }',
      '.c { height: 20px; background: #0000ff; }',
    ],
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const instances = decodeDrawInstances(gl);
    const a = boxByColor(instances, [1, 0, 0, 1]);
    const b = boxByColor(instances, [0, 1, 0, 1]);
    const c = boxByColor(instances, [0, 0, 1, 1]);
    assert.ok(a && b && c, 'all three grid items emitted');
    assertClose(assert, a.posSize[0], 0);
    assertClose(assert, a.posSize[1], 0);
    assertClose(assert, a.posSize[2], 100);
    assertClose(assert, a.posSize[3], 20);
    assertClose(assert, b.posSize[0], 110);
    assertClose(assert, b.posSize[1], 0);
    assertClose(assert, b.posSize[2], 190);
    assertClose(assert, c.posSize[0], 0);
    assertClose(assert, c.posSize[1], 24, 1e-4, 'second auto row starts after row height + row-gap');
    assertClose(assert, c.posSize[2], 100);
  } finally {
    closeHandle(handle);
  }
});

test('assembly places grid items from resolver line side records and auto-flow order', () => {
  const { gl, handle } = build({
    html: '<div class="g"><div class="pin"></div><div class="flow1"></div><div class="flow2"></div></div>',
    cssTexts: [
      '.g { display: grid; width: 300px; grid-template-columns: 50px 100px 150px; grid-template-rows: 20px 30px; grid-auto-flow: column; grid-auto-columns: 40px; }',
      '.pin { grid-column: 2 / span 2; grid-row: 1; height: 10px; background: #ff0000; }',
      '.flow1 { height: 10px; background: #00ff00; }',
      '.flow2 { height: 10px; background: #0000ff; }',
    ],
  });
  try {
    handle.renderFrame(10);
    const instances = decodeDrawInstances(gl);
    const pin = boxByColor(instances, [1, 0, 0, 1]);
    const flow1 = boxByColor(instances, [0, 1, 0, 1]);
    const flow2 = boxByColor(instances, [0, 0, 1, 1]);
    assert.ok(pin && flow1 && flow2);
    assertClose(assert, pin.posSize[0], 50, 1e-4, 'grid-column start 2 → x = 50px');
    assertClose(assert, pin.posSize[2], 250, 1e-4, 'span 2 columns 100 + 150');
    assertClose(assert, flow1.posSize[0], 0);
    assertClose(assert, flow1.posSize[1], 0, 1e-4, 'first auto item row 1 col 1');
    assertClose(assert, flow2.posSize[0], 0);
    assertClose(assert, flow2.posSize[1], 20, 1e-4, 'column flow puts second item in row 2');
  } finally {
    closeHandle(handle);
  }
});

test('assembly resolves calc() grid tracks using node and root font context', () => {
  const { gl, handle } = build({
    html: '<style>html { font-size: 20px; }</style><div class="g"><div class="a"></div><div class="b"></div></div>',
    cssTexts: [
      '.g { display: grid; width: 300px; font-size: 10px; grid-template-columns: calc(2em + 2rem) 1fr; }',
      '.a { height: 20px; background: #ff0000; }',
      '.b { height: 20px; background: #00ff00; }',
    ],
  });
  try {
    handle.renderFrame(10);
    const instances = decodeDrawInstances(gl);
    const a = boxByColor(instances, [1, 0, 0, 1]);
    const b = boxByColor(instances, [0, 1, 0, 1]);
    assert.ok(a && b);
    assertClose(assert, a.posSize[2], 60, 1e-4, '2em (10px) + 2rem (20px) = 60px');
    assertClose(assert, b.posSize[0], 60);
    assertClose(assert, b.posSize[2], 240);
  } finally {
    closeHandle(handle);
  }
});

test('assembly re-resolves grid layout after viewport resize', () => {
  const { gl, platform, handle } = build({
    platformViewport: { width: 300, height: 400, dpr: 1 },
    html: '<div class="g"><div class="a"></div><div class="b"></div></div>',
    cssTexts: [
      '.g { display: grid; width: 100%; grid-template-columns: 100px 1fr; }',
      '.a { height: 20px; background: #ff0000; }',
      '.b { height: 20px; background: #00ff00; }',
    ],
  });
  try {
    handle.renderFrame(10);
    let instances = decodeDrawInstances(gl);
    let b = boxByColor(instances, [0, 1, 0, 1]);
    assertClose(assert, b.posSize[2], 200);
    const drawCursor = gl.state.draws.length;
    emitResize(platform, { width: 500, height: 400, dpr: 1 });
    const res = handle.renderFrame(20);
    assert.equal(res.rendered, true);
    const fresh = decodeNewInstances(gl, drawCursor);
    b = boxByColor(fresh, [0, 1, 0, 1]);
    assert.ok(b, 'grid repainted after resize');
    assertClose(assert, b.posSize[0], 100);
    assertClose(assert, b.posSize[2], 400, 1e-4, 'fr column tracks new 500px viewport');
  } finally {
    closeHandle(handle);
  }
});

test('explicit layoutOptions.getGridStyle and rootFontSize win over resolver-backed defaults', () => {
  const override = build({
    html: '<div class="g"><div class="a"></div><div class="b"></div></div>',
    cssTexts: [
      '.g { display: grid; width: 300px; grid-template-columns: 100px 100px; }',
      '.a, .b { height: 10px; background: #ff0000; }',
    ],
    layoutOptions: {
      getGridStyle: () => ({ gridTemplateColumns: '40px 40px', gridTemplateRows: '20px' }),
    },
  });
  try {
    override.handle.renderFrame(10);
    const boxes = decodeDrawInstances(override.gl).map((instance) => instance.posSize.map((v) => Math.round(v * 100) / 100));
    assert.deepEqual(boxes, [[0, 0, 40, 10], [40, 0, 40, 10]]);
  } finally {
    closeHandle(override.handle);
  }

  // layoutOptions.rootFontSize suppresses the resolver getRootFontSize injection (verified on the
  // call-context builder); the resolver's computed px widths stay authoritative for CSS rules.
  const hooks = {
    getGridStyle: () => null,
    getFlexBasis: () => undefined,
    getRootFontSize: () => 99,
  };
  const ctx = buildLayoutCallContext({ viewport: { width: 100, height: 100 } }, hooks, { rootFontSize: 10 });
  assert.equal(ctx.getRootFontSize, undefined);
  assert.equal(typeof ctx.getFlexBasis, 'function');
});

test('resolver getFlexBasis accessor is used through the runtime layout path', () => {
  const { gl, handle } = build({
    html: '<div class="f"><div class="a"></div><div class="b"></div></div>',
    cssTexts: [
      '.f { display: flex; width: 300px; }',
      '.a { width: 10px; height: 20px; background: #ff0000; }',
      '.b { width: 30px; height: 20px; background: #00ff00; }',
    ],
  });
  try {
    handle.renderFrame(10);
    let instances = decodeDrawInstances(gl);
    let a = boxByColor(instances, [1, 0, 0, 1]);
    assertClose(assert, a.posSize[2], 10, 1e-4, 'without resolver accessor width slot applies');
    const target = handle.doc.querySelector('.a');
    handle.styleResolver.getFlexBasis = (node) => (node === target ? 100 : 'auto');
    handle.runtime.handleDirty([{ node: handle.root, mask: null }]);
    const drawCursor = gl.state.draws.length;
    assert.equal(handle.renderFrame(20).rendered, true);
    instances = decodeNewInstances(gl, drawCursor);
    a = boxByColor(instances, [1, 0, 0, 1]);
    const b = boxByColor(instances, [0, 1, 0, 1]);
    assertClose(assert, a.posSize[2], 100, 1e-4, 'resolver flex-basis 100px overrides 10px width');
    assertClose(assert, b.posSize[0], 100);
    assertClose(assert, b.posSize[2], 30);
  } finally {
    closeHandle(handle);
  }
});

test('grid side records on non-grid children do not disturb block flow', () => {
  const { gl, handle } = build({
    html: '<div class="wrap"><div class="item"></div></div>',
    cssTexts: [
      '.wrap { width: 200px; }',
      '.item { grid-column: 2; width: 60px; height: 20px; background: #ff0000; }',
    ],
  });
  try {
    handle.renderFrame(10);
    const [item] = decodeDrawInstances(gl);
    assertClose(assert, item.posSize[0], 0);
    assertClose(assert, item.posSize[1], 0);
    assertClose(assert, item.posSize[2], 60);
  } finally {
    closeHandle(handle);
  }
});

function expectAssemblyError(fn, code, pattern) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected AirAssemblyError ${code}`);
  assert.equal(caught.name, 'AirAssemblyError');
  assert.equal(caught.code, code);
  if (pattern) assert.match(caught.message, pattern);
  return caught;
}

function directLayoutContext(handle, viewport = { width: 400, height: 300 }) {
  return {
    viewport,
    getStyleRecord: (node) => handle.styleResolver.resolveNode(node, { viewport }),
  };
}

test('buildLayoutCallContext respects per-call rootFontSize over the resolver hook', () => {
  const hooks = {
    getGridStyle: () => null,
    getFlexBasis: () => undefined,
    getRootFontSize: () => 99,
  };
  const ctx = buildLayoutCallContext({ viewport: { width: 100, height: 100 }, rootFontSize: 30 }, hooks, {});
  assert.equal(ctx.getRootFontSize, undefined, 'per-call rootFontSize suppresses the resolver hook');
  const nullCtx = buildLayoutCallContext({ viewport: { width: 100, height: 100 }, rootFontSize: null }, hooks, {});
  assert.equal(typeof nullCtx.getRootFontSize, 'function', 'null rootFontSize counts as unset');

  const child = el({ width: { unit: 'rem', value: 1 }, height: 10 });
  const root = el({ width: 300, height: 100 }, [child]);
  const engine = createLayoutEngine({});
  const callContext = buildLayoutCallContext(
    { viewport: { width: 300, height: 200 }, getStyleRecord, rootFontSize: 30 },
    hooks,
    {},
  );
  const result = engine.layoutTree(root, callContext);
  assertClose(assert, result.nodes.get(child).w, 30, 1e-4, 'caller rootFontSize 30 wins over resolver hook 99');
});

test('handle.layoutEngine.layoutTree applies the resolver grid adapter directly and is shared with the runtime', () => {
  const { handle } = build({
    html: '<div class="g"><div class="a"></div><div class="b"></div></div>',
    cssTexts: [
      '.g { display: grid; width: 300px; grid-template-columns: 100px 1fr; }',
      '.a { height: 20px; }',
      '.b { height: 20px; }',
    ],
  });
  try {
    const viewport = { width: 800, height: 600 };
    const direct = handle.layoutEngine.layoutTree(handle.root, {
      viewport,
      getStyleRecord: (node) => handle.styleResolver.resolveNode(node, { viewport }),
    });
    const a = handle.doc.querySelector('.a');
    const b = handle.doc.querySelector('.b');
    const aBox = direct.nodes.get(a);
    const bBox = direct.nodes.get(b);
    assert.ok(aBox && bBox);
    assertClose(assert, aBox.x, 0);
    assertClose(assert, aBox.w, 100);
    assertClose(assert, bBox.x, 100, 1e-4, 'grid adapter applies to direct layoutEngine.layoutTree');
    assertClose(assert, bBox.w, 200);
    assertClose(assert, bBox.y, 0);

    const wrapped = handle.layoutEngine.layoutTree;
    let runtimeCalls = 0;
    handle.layoutEngine.layoutTree = function layoutSpy(rootNode, ctx) {
      runtimeCalls += 1;
      return wrapped.call(this, rootNode, ctx);
    };
    try {
      assert.equal(handle.renderFrame(10).rendered, true);
      assert.ok(runtimeCalls >= 1, 'runtime lays out through the same layoutEngine object');
    } finally {
      handle.layoutEngine.layoutTree = wrapped;
    }
  } finally {
    closeHandle(handle);
  }

  const second = build({ html: '<div style="width:20px;height:10px"></div>' });
  const wrappedBeforeDispose = second.handle.layoutEngine.layoutTree;
  second.handle.dispose();
  assert.notEqual(second.handle.layoutEngine.layoutTree, wrappedBeforeDispose, 'dispose restores the original layoutTree');
  assert.equal(typeof second.handle.layoutEngine.layoutTree, 'function');
  const restored = second.handle.layoutEngine.layoutTree(second.handle.root, {
    viewport: { width: 400, height: 300 },
    getStyleRecord: (node) => second.handle.styleResolver.resolveNode(node, { viewport: { width: 400, height: 300 } }),
  });
  assert.ok(restored.nodes.size >= 1, 'restored original layoutTree still lays out');
});

test('direct handle.layoutEngine.layoutTree fails closed while fonts or images are pending or failed', async () => {
  const TTF = buildTestTtf();

  const pendingGl = createMockGL2({});
  const pendingFontPlatform = createFakePlatform({ gl: pendingGl, viewport: { width: 400, height: 300, dpr: 1 } });
  const pendingFont = createAir1RuntimeAssembly({
    platform: pendingFontPlatform,
    shaperWasmBytes: WASM,
    fontBytes: TTF,
    html: '<div style="width:20px;height:10px"></div>',
  });
  try {
    assert.equal(pendingFont.fontState, 'pending');
    expectAssemblyError(
      () => pendingFont.layoutEngine.layoutTree(pendingFont.root, directLayoutContext(pendingFont)),
      AIR_ASSEMBLY_ERROR.FONT_NOT_READY,
      /pending/,
    );
    assert.equal((await pendingFont.ready).ok, true);
    const laidOut = pendingFont.layoutEngine.layoutTree(pendingFont.root, directLayoutContext(pendingFont));
    assert.ok(laidOut.nodes.size >= 1, 'direct layout succeeds once fonts are loaded');
  } finally {
    closeHandle(pendingFont);
  }

  const failedGl = createMockGL2({});
  const failedFontPlatform = createFakePlatform({
    gl: failedGl,
    viewport: { width: 400, height: 300, dpr: 1 },
    loadFont: () => Promise.reject(new Error('font unavailable')),
  });
  const failedFont = createAir1RuntimeAssembly({
    platform: failedFontPlatform,
    shaperWasmBytes: WASM,
    fontBytes: TTF,
    html: '<div style="width:20px;height:10px"></div>',
  });
  try {
    assert.equal((await failedFont.ready).ok, false);
    expectAssemblyError(
      () => failedFont.layoutEngine.layoutTree(failedFont.root, directLayoutContext(failedFont)),
      AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED,
      /font unavailable/,
    );
  } finally {
    closeHandle(failedFont);
  }

  let resolveDecode;
  const pendingImageGl = createMockGL2({});
  const pendingImagePlatform = createFakePlatform({
    gl: pendingImageGl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: () => new Promise((resolve) => { resolveDecode = resolve; }),
  });
  const pendingImage = createAir1RuntimeAssembly({
    platform: pendingImagePlatform,
    shaperWasmBytes: WASM,
    images: ['pending.png'],
    html: '<img src="pending.png" style="width:10px;height:10px">',
  });
  try {
    assert.equal(pendingImage.imageState, 'pending');
    expectAssemblyError(
      () => pendingImage.layoutEngine.layoutTree(pendingImage.root, directLayoutContext(pendingImage)),
      AIR_ASSEMBLY_ERROR.IMAGE_NOT_READY,
      /pending/,
    );
    resolveDecode({ image: { id: 'pending' }, width: 10, height: 10 });
    assert.equal((await pendingImage.ready).ok, true);
    const laidOut = pendingImage.layoutEngine.layoutTree(pendingImage.root, directLayoutContext(pendingImage));
    assert.ok(laidOut.nodes.size >= 1, 'direct layout succeeds once images are decoded');
  } finally {
    closeHandle(pendingImage);
  }

  const failedImageGl = createMockGL2({});
  const failedImagePlatform = createFakePlatform({
    gl: failedImageGl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: () => Promise.reject(new Error('bad png')),
  });
  const failedImage = createAir1RuntimeAssembly({
    platform: failedImagePlatform,
    shaperWasmBytes: WASM,
    images: ['bad.png'],
    html: '<img src="bad.png" style="width:10px;height:10px">',
  });
  try {
    assert.equal((await failedImage.ready).ok, false);
    expectAssemblyError(
      () => failedImage.layoutEngine.layoutTree(failedImage.root, directLayoutContext(failedImage)),
      AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED,
      /bad png/,
    );
  } finally {
    closeHandle(failedImage);
  }
});
