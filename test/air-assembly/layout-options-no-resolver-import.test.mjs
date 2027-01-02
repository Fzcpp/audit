import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

import * as layoutOptions from '../../src/air-assembly/layout-options.mjs';
import { createResolverLayoutHooks } from '../../src/air-assembly/layout-options.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const LAYOUT_OPTIONS_URL = new URL('../../src/air-assembly/layout-options.mjs', import.meta.url);
const MAIN_CHECKOUT_LAYOUT_OPTIONS_PATH = 'D:/Projects2027/lowpoly-game/src/air-assembly/layout-options.mjs';

const VALUE_WASM_BYTES = fs.readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const VALUE_WASM_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(VALUE_WASM_BYTES),
  {},
).exports;
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_WASM_EXPORTS,
  memory: VALUE_WASM_EXPORTS.memory,
});

function withValueCoreAdapter(run) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
  try {
    return run();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

const PX = (value) => Object.freeze({ type: 'length', unit: 'px', value });
const NO_MARGIN = Object.freeze({ top: false, right: false, bottom: false, left: false });
const LEFT_AUTO = Object.freeze({ top: false, right: false, bottom: false, left: true });

function elementNode(tagName = 'DIV', extra = {}) {
  return {
    nodeType: 1,
    tagName,
    className: '',
    id: '',
    parentNode: null,
    childNodes: [],
    attributes: {},
    style: '',
    ...extra,
  };
}

class CustomSideResolver {
  constructor(options = {}) {
    this.entries = new Map();
    this.rootFontSize = options.rootFontSize ?? 20;
    this.flexBasis = options.flexBasis !== undefined ? options.flexBasis : { unit: 'px', value: 12 };
    this.gridStructured = options.gridStructured ?? {
      templateColumns: [PX(40), PX(60)],
      templateRows: [PX(30)],
      autoFlow: 'row',
    };
    this.marginAuto = options.marginAuto ?? NO_MARGIN;
    this.textStyle = options.textStyle ?? { fontSize: 18, letterSpacing: '2px', fontStyle: 'italic' };
    this.calls = {
      _lookupSideEntry: 0,
      _prepareContext: 0,
      _depPseudoKey: 0,
      getMarginAuto: 0,
      getGridStyle: 0,
      getRootFontSize: 0,
      getFlexBasis: 0,
      getTextStyle: 0,
    };
  }

  seed(node, entry = {}) {
    this.entries.set(node, {
      marginAuto: this.marginAuto,
      gridStyle: this.gridStructured,
      rootFontSizeForChildren: this.rootFontSize,
      fontSize: 18,
      flexBasis: this.flexBasis,
      effective: new Map([['text-overflow', 'ellipsis']]),
      ...entry,
    });
  }

  _lookupSideEntry(node) {
    this.calls._lookupSideEntry += 1;
    return this.entries.get(node) ?? null;
  }

  getMarginAuto(node, options) {
    this.calls.getMarginAuto += 1;
    void options;
    const entry = this._lookupSideEntry(node);
    return entry && entry.marginAuto !== undefined ? entry.marginAuto : this.marginAuto;
  }

  getGridStyle(node) {
    this.calls.getGridStyle += 1;
    const entry = this._lookupSideEntry(node);
    return entry && entry.gridStyle !== undefined ? entry.gridStyle : null;
  }

  getRootFontSize(node) {
    this.calls.getRootFontSize += 1;
    void node;
    return this.rootFontSize;
  }

  getFlexBasis(node, options) {
    this.calls.getFlexBasis += 1;
    void options;
    const entry = this._lookupSideEntry(node);
    return entry && entry.flexBasis !== undefined ? entry.flexBasis : this.flexBasis;
  }

  _prepareContext() {
    this.calls._prepareContext += 1;
    throw new Error('_prepareContext must never be called by layout-options hooks');
  }

  _depPseudoKey() {
    this.calls._depPseudoKey += 1;
    throw new Error('_depPseudoKey must never be called by layout-options hooks');
  }

  getTextStyle() {
    this.calls.getTextStyle += 1;
    return this.textStyle;
  }
}

test('layout-options source has zero StyleResolver and resolver.mjs occurrences and zero node: imports', () => {
  const source = fs.readFileSync(LAYOUT_OPTIONS_URL, 'utf8');
  assert.equal(source.split('StyleResolver').length - 1, 0, '0 StyleResolver occurrences');
  assert.equal(source.split('resolver.mjs').length - 1, 0, '0 resolver.mjs occurrences');
  assert.doesNotMatch(source, /from\s*['"]node:/, '0 node: imports');
  assert.doesNotMatch(source, /import\s*\(\s*['"]node:/, '0 dynamic node: imports');
  assert.doesNotMatch(source, /import\s+['"]node:/, '0 bare node: imports');
  assert.equal(/\r/.test(source), false, 'source uses LF line endings');
});

test('layout-options named exports match the main checkout base module 100%', async () => {
  const current = await import(LAYOUT_OPTIONS_URL.href);
  if (fs.existsSync(MAIN_CHECKOUT_LAYOUT_OPTIONS_PATH)) {
    const baseModule = await import(pathToFileURL(MAIN_CHECKOUT_LAYOUT_OPTIONS_PATH).href);
    assert.deepEqual(Object.keys(current).sort(), Object.keys(baseModule).sort());
  }
  assert.deepEqual(Object.keys(layoutOptions).sort(), Object.keys(current).sort());
  assert.deepEqual(Object.keys(current).sort(), [
    'LAYOUT_CORE_ABI_VERSION_V5',
    'LAYOUT_CORE_BINDING_KEYS',
    'LAYOUT_CORE_CAP_ARENA_HANDOFF',
    'LAYOUT_CORE_CAP_FONT',
    'LAYOUT_CORE_CAP_LAYOUT',
    'LAYOUT_CORE_CAP_RENDER',
    'LAYOUT_CORE_CAP_RENDER_BG_GEOMETRY',
    'LAYOUT_CORE_CAP_RENDER_FILTERS_GROUPS',
    'LAYOUT_CORE_CAP_RENDER_FILTER_MATRIX',
    'LAYOUT_CORE_CAP_RENDER_RESOURCES',
    'LAYOUT_CORE_KNOWN_CAP_MASK',
    'LAYOUT_CORE_KNOWN_CAP_MASK_V5',
    'LAYOUT_EXPORTS_KEYS',
    'LAYOUT_EXTRAS_F32_UNSET',
    'LAYOUT_EXTRAS_FLAG',
    'LAYOUT_EXTRAS_FONT_STYLE_CODES',
    'LAYOUT_EXTRAS_HEADER_WORDS',
    'LAYOUT_EXTRAS_MAGIC',
    'LAYOUT_EXTRAS_MARGIN_BIT',
    'LAYOUT_EXTRAS_MATH_PROPS',
    'LAYOUT_EXTRAS_MATH_STRIDE_U32',
    'LAYOUT_EXTRAS_MATH_TYPES',
    'LAYOUT_EXTRAS_OVERFLOW_WRAP_CODES',
    'LAYOUT_EXTRAS_STRIDE_U32',
    'LAYOUT_EXTRAS_VERSION',
    'LAYOUT_EXTRAS_WORD_BREAK_CODES',
    'LAYOUT_FORWARD_KEYS',
    'LAYOUT_INJECTION_KEYS',
    'LAYOUT_INSTANCE_KEYS',
    'LAYOUT_MEMORY_KEYS',
    'LAYOUT_WASM_HOST_KEYS',
    'LAYOUT_WASM_SOURCE_KEYS',
    'adaptGridStyleRecord',
    'bindLayoutExportsMemory',
    'buildLayoutCallContext',
    'collectLayoutExtrasRow',
    'createResolverLayoutHooks',
    'encodeLayoutExtrasStream',
    'resolveAssemblyLayoutCoreOptions',
    'serializeGridTrack',
    'serializeGridTrackList',
  ]);
});

test('CustomSideResolver with the 7 prototype methods routes every hook through public accessors and reads side records', () => {
  withValueCoreAdapter(() => {
    const resolver = new CustomSideResolver({
      rootFontSize: 24,
      flexBasis: { unit: 'px', value: 18 },
      gridStructured: {
        templateColumns: [PX(50), PX(70)],
        templateRows: [PX(20)],
        autoFlow: 'row dense',
        columnGap: 6,
        rowGap: 4,
      },
      marginAuto: LEFT_AUTO,
    });
    const parent = elementNode('DIV');
    const node = elementNode('DIV', { parentNode: parent });
    parent.childNodes.push(node);
    resolver.seed(parent, { rootFontSizeForChildren: 24 });
    resolver.seed(node, { rootFontSizeForChildren: 24 });

    const hooks = createResolverLayoutHooks(resolver, { viewport: { width: 800, height: 600 } });

    assert.deepEqual(hooks.getMarginAuto(node, { width: 800, height: 600 }), LEFT_AUTO);
    assert.ok(resolver.calls.getMarginAuto > 0, 'margin-auto public accessor is called');

    const grid = hooks.getGridStyle(node, { width: 800, height: 600 });
    assert.ok(grid !== null, 'grid hook returns an adapted declaration object');
    assert.equal(grid.gridTemplateColumns, '50px 70px');
    assert.equal(grid.gridTemplateRows, '20px');
    assert.equal(grid.gridAutoFlow, 'row dense');
    assert.equal(grid.columnGap, 6);
    assert.equal(grid.rowGap, 4);
    assert.ok(resolver.calls.getGridStyle > 0, 'grid public accessor is called');

    assert.equal(hooks.getRootFontSize(node, { width: 800, height: 600 }), 24);
    assert.ok(resolver.calls.getRootFontSize > 0, 'root-font-size public accessor is called');

    assert.deepEqual(hooks.getFlexBasis(node, { width: 800, height: 600 }), { unit: 'px', value: 18 });
    assert.ok(resolver.calls.getFlexBasis > 0, 'flex-basis public accessor is called');

    assert.equal(hooks.getTextOverflow(node, { width: 800, height: 600 }), 'ellipsis');
    assert.ok(resolver.calls._lookupSideEntry > 0, 'side entry lookup used for side-record channels');

    const textStyle = hooks.getTextStyle(node, { width: 800, height: 600 });
    assert.ok(textStyle && typeof textStyle === 'object', 'getTextStyle returns a record through real value core');
    assert.equal(textStyle.fontStyle, 'italic');
    assert.equal(textStyle.letterSpacing, 2, '2px letter-spacing parsed through bound kernel');
    assert.equal(resolver.calls.getTextStyle > 0, true);

    assert.equal(resolver.calls._prepareContext, 0, 'private _prepareContext is never consulted');
    assert.equal(resolver.calls._depPseudoKey, 0, 'private _depPseudoKey is never consulted');
  });
});

test('subclass overriding getGridStyle and getMarginAuto on Sub.prototype always wins over side entries', () => {
  withValueCoreAdapter(() => {
    class Sub extends CustomSideResolver {
      constructor(options) {
        super(options);
        this.overrideGridCalls = 0;
        this.overrideMarginCalls = 0;
      }

      getGridStyle(node) {
        this.overrideGridCalls += 1;
        return {
          templateColumns: [PX(77)],
          templateRows: [],
          autoFlow: 'column',
        };
      }

      getMarginAuto(node, options) {
        this.overrideMarginCalls += 1;
        return { top: true, right: false, bottom: false, left: false };
      }
    }

    const sub = new Sub({
      marginAuto: NO_MARGIN,
      gridStructured: { templateColumns: [PX(10)], templateRows: [] },
    });
    const node = elementNode('DIV');
    sub.seed(node, {
      marginAuto: NO_MARGIN,
      gridStyle: { templateColumns: [PX(10)], templateRows: [] },
    });

    const hooks = createResolverLayoutHooks(sub, { viewport: { width: 500, height: 400 } });
    const margin = hooks.getMarginAuto(node, { width: 500, height: 400 });
    assert.deepEqual(margin, { top: true, right: false, bottom: false, left: false }, 'subclass margin-auto override wins');
    assert.ok(sub.overrideMarginCalls > 0, 'subclass getMarginAuto called (spy count > 0)');
    assert.equal(sub.calls.getMarginAuto, 0, 'base CustomSideResolver.getMarginAuto is never called');

    const grid = hooks.getGridStyle(node, { width: 500, height: 400 });
    assert.ok(grid !== null);
    assert.equal(grid.gridTemplateColumns, '77px', 'subclass getGridStyle override wins over cached gridStyle');
    assert.equal(grid.gridAutoFlow, 'column');
    assert.ok(sub.overrideGridCalls > 0, 'subclass getGridStyle called (spy count > 0)');
  });
});

test('own-property shadowing on a resolver instance always wins over prototype methods and side entries', () => {
  withValueCoreAdapter(() => {
    const resolver = new CustomSideResolver();
    const node = elementNode('DIV');
    resolver.seed(node, {
      marginAuto: NO_MARGIN,
      gridStyle: { templateColumns: [PX(10)], templateRows: [] },
      rootFontSizeForChildren: 20,
    });

    let ownMarginCalls = 0;
    let ownGridCalls = 0;
    let ownRootFontCalls = 0;
    let ownFlexCalls = 0;
    resolver.getMarginAuto = () => { ownMarginCalls += 1; return { top: false, right: true, bottom: false, left: false }; };
    resolver.getGridStyle = () => { ownGridCalls += 1; return { templateColumns: [PX(222)], templateRows: [] }; };
    resolver.getRootFontSize = () => { ownRootFontCalls += 1; return 33; };
    resolver.getFlexBasis = () => { ownFlexCalls += 1; return 'auto'; };

    const hooks = createResolverLayoutHooks(resolver, { viewport: { width: 400, height: 300 } });
    assert.deepEqual(hooks.getMarginAuto(node, { width: 400, height: 300 }), { top: false, right: true, bottom: false, left: false });
    assert.ok(ownMarginCalls > 0, 'own getMarginAuto shadow called');

    const grid = hooks.getGridStyle(node, { width: 400, height: 300 });
    assert.equal(grid.gridTemplateColumns, '222px');
    assert.ok(ownGridCalls > 0, 'own getGridStyle shadow called');

    assert.equal(hooks.getRootFontSize(node, { width: 400, height: 300 }), 33);
    assert.ok(ownRootFontCalls > 0, 'own getRootFontSize shadow called');

    assert.equal(hooks.getFlexBasis(node, { width: 400, height: 300 }), 'auto');
    assert.ok(ownFlexCalls > 0, 'own getFlexBasis shadow called');
  });
});

test('a custom _lookupSideEntry shadow on the instance is honored by side-record hooks', () => {
  withValueCoreAdapter(() => {
    const resolver = new CustomSideResolver();
    const node = elementNode('DIV');
    resolver.seed(node, { effective: new Map([['text-overflow', 'clip']]) });
    let ownLookupCalls = 0;
    resolver._lookupSideEntry = () => {
      ownLookupCalls += 1;
      return { effective: new Map([['text-overflow', 'ellipsis']]) };
    };
    const hooks = createResolverLayoutHooks(resolver, { viewport: { width: 400, height: 300 } });
    assert.equal(hooks.getTextOverflow(node, { width: 400, height: 300 }), 'ellipsis');
    assert.ok(ownLookupCalls > 0, 'own _lookupSideEntry shadow called');
  });
});

test('freshness: style mutations reflect through public accessors without serving stale cached side entries', () => {
  withValueCoreAdapter(() => {
    const resolver = new CustomSideResolver({
      marginAuto: NO_MARGIN,
      gridStructured: { templateColumns: [PX(100)], templateRows: [] },
      rootFontSize: 16,
      flexBasis: null,
    });
    const node = elementNode('DIV');
    resolver.seed(node);
    const hooks = createResolverLayoutHooks(resolver, { viewport: { width: 600, height: 400 } });

    assert.deepEqual(hooks.getMarginAuto(node, { width: 600, height: 400 }), NO_MARGIN);
    assert.equal(hooks.getFlexBasis(node, { width: 600, height: 400 }), null);

    resolver.seed(node, {
      marginAuto: LEFT_AUTO,
      flexBasis: { unit: 'px', value: 44 },
      gridStyle: { templateColumns: [PX(90), PX(110)], templateRows: [] },
    });

    assert.deepEqual(hooks.getMarginAuto(node, { width: 600, height: 400 }), LEFT_AUTO, 'updated marginAuto returned');
    assert.deepEqual(hooks.getFlexBasis(node, { width: 600, height: 400 }), { unit: 'px', value: 44 });
    assert.equal(hooks.getGridStyle(node, { width: 600, height: 400 }).gridTemplateColumns, '90px 110px');
    assert.equal(resolver.calls._prepareContext, 0);
    assert.equal(resolver.calls._depPseudoKey, 0);
  });
});

test('null-ish resolvers fail soft and hostile proxy hook faults throw typed errors', () => {
  const hooksNull = createResolverLayoutHooks(null, {});
  assert.equal(hooksNull.getGridStyle(elementNode('DIV')), null);
  assert.equal(hooksNull.getRootFontSize(elementNode('DIV')), undefined);
  assert.equal(hooksNull.getFlexBasis(elementNode('DIV')), undefined);

  const hostileCalls = new Map();
  const hostile = new Proxy({}, {
    get(target, prop) {
      if (prop === 'getGridStyle' || prop === 'getMarginAuto' || prop === 'getRootFontSize' || prop === 'getFlexBasis') {
        return () => {
          hostileCalls.set(prop, (hostileCalls.get(prop) || 0) + 1);
          throw new Error(`boom ${String(prop)}`);
        };
      }
      return undefined;
    },
  });
  const hooks = createResolverLayoutHooks(hostile, { viewport: { width: 100, height: 100 } });
  const node = elementNode('DIV');
  for (const [method, args] of [
    ['getGridStyle', [node, { width: 100, height: 100 }]],
    ['getMarginAuto', [node, { width: 100, height: 100 }]],
    ['getRootFontSize', [node, { width: 100, height: 100 }]],
    ['getFlexBasis', [node, { width: 100, height: 100 }]],
  ]) {
    assert.throws(
      () => hooks[method](...args),
      (err) => err.name === 'AirAssemblyError'
        && err.code === AIR_ASSEMBLY_ERROR.LAYOUT_WASM_FAILED
        && err.details?.operation === method
        && err.cause instanceof Error
        && err.cause.message === `boom ${method}`,
    );
    assert.equal(hostileCalls.get(method), 1, `${method} failure propagates without swallowing or retry`);
  }
});

test('resolver cache records (contextKey/dirty) are revalidated through public resolveNode before side-record reads', () => {
  withValueCoreAdapter(() => {
    class CacheRecordResolver {
      constructor() {
        this.entries = new Map();
        this.source = new Map();
        this.resolveNodeCalls = 0;
      }

      seed(node, source) {
        this.source.set(node, source);
        this.entries.set(node, {
          contextKey: 'ctx-1',
          dirty: false,
          gridStyle: source.gridStyle,
          effective: new Map(source.effective || []),
        });
      }

      mutate(node, source) {
        this.source.set(node, source);
      }

      _lookupSideEntry(node) {
        return this.entries.get(node) ?? null;
      }

      resolveNode(node) {
        this.resolveNodeCalls += 1;
        const source = this.source.get(node);
        if (!source) return null;
        this.entries.set(node, {
          contextKey: 'ctx-1',
          dirty: false,
          gridStyle: source.gridStyle,
          effective: new Map(source.effective || []),
        });
        return null;
      }

      getGridStyle(node) {
        const entry = this.entries.get(node);
        return entry && entry.gridStyle !== undefined ? entry.gridStyle : null;
      }
    }

    const resolver = new CacheRecordResolver();
    const node = elementNode('DIV');
    resolver.seed(node, {
      gridStyle: { templateColumns: [PX(100), PX(200)], templateRows: [] },
      effective: [['text-overflow', 'clip'], ['aspect-ratio', '2 / 1']],
    });
    const hooks = createResolverLayoutHooks(resolver, { viewport: { width: 300, height: 200 } });

    assert.equal(hooks.getTextOverflow(node, { width: 300, height: 200 }), 'clip');
    assert.equal(hooks.getAspectRatio(node, { width: 300, height: 200 }), '2 / 1');
    assert.equal(hooks.getGridStyle(node, { width: 300, height: 200 }).gridTemplateColumns, '100px 200px');
    const callsAfterBaseline = resolver.resolveNodeCalls;
    assert.ok(callsAfterBaseline >= 1, 'resolver cache record served only after public revalidation');

    resolver.mutate(node, {
      gridStyle: { templateColumns: [PX(50), PX(60)], templateRows: [] },
      effective: [['text-overflow', 'ellipsis'], ['aspect-ratio', '3 / 1']],
    });

    // Side-record channels called first (no accessor warm-up): the stale
    // cached record is revalidated through resolveNode before serving.
    assert.equal(hooks.getTextOverflow(node, { width: 300, height: 200 }), 'ellipsis', 'mutated text-overflow reflected');
    assert.equal(hooks.getAspectRatio(node, { width: 300, height: 200 }), '3 / 1', 'mutated aspect-ratio reflected');
    assert.equal(hooks.getGridStyle(node, { width: 300, height: 200 }).gridTemplateColumns, '50px 60px', 'mutated grid reflected');
    assert.ok(resolver.resolveNodeCalls > callsAfterBaseline, 'stale cache records revalidated via resolveNode');

    // Explicit dirty marking forces revalidation even when values are unchanged.
    resolver.entries.get(node).dirty = true;
    const beforeDirty = resolver.resolveNodeCalls;
    assert.equal(hooks.getTextOverflow(node, { width: 300, height: 200 }), 'ellipsis');
    assert.ok(resolver.resolveNodeCalls > beforeDirty, 'dirty cache record revalidated');
  });
});

test('fake side entries without resolver cache metadata keep the legacy no-resolve lookup contract', () => {
  withValueCoreAdapter(() => {
    let resolveCalls = 0;
    const resolver = {
      _lookupSideEntry: () => ({
        effective: new Map([['text-overflow', 'ellipsis']]),
      }),
      resolveNode: () => {
        resolveCalls += 1;
        return null;
      },
    };
    const hooks = createResolverLayoutHooks(resolver, { viewport: { width: 300, height: 200 } });
    const node = elementNode('DIV');
    assert.equal(hooks.getTextOverflow(node, { width: 300, height: 200 }), 'ellipsis');
    assert.equal(resolveCalls, 0, 'hand-built side entry is served without resolveNode');
  });
});
